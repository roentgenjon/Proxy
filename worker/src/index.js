import { CLIENT_SCRIPT } from './client.js';

const RATE_LIMIT = 240; // requests per window per IP
const RATE_WINDOW_MS = 60_000;
const MAX_JS_REWRITE = 20_000_000; // bytes; larger scripts are passed through untouched
const hits = new Map(); // ip -> { count, reset }

const STRIP_RESPONSE_HEADERS = [
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'strict-transport-security',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
  'link',
  'public-key-pins',
  'report-to',
  'nel',
];

const FORWARD_REQUEST_HEADERS = [
  'accept', 'accept-language', 'content-type', 'user-agent', 'range',
  'if-none-match', 'if-modified-since', 'cache-control', 'pragma',
  'x-requested-with', 'authorization',
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const allowed = env.ALLOWED_ORIGIN || '';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, allowed, true) });
    }

    if (url.pathname === '/' || url.pathname === '') {
      return withCors(new Response('proxy-browser worker. Use /p?url=<target>', {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }), request, allowed);
    }

    // Path style (/s/https://host/path?query) is used for Google module scripts that validate the URL *path*
    const pathStyle = url.pathname.startsWith('/s/')
      ? url.pathname.slice(3).replace(/^(https?):\/+/, '$1://') + url.search
      : null;

    // Anything that is not /p: try to recover via Referer (JS that escaped the client rewriting)
    if (url.pathname !== '/p' && !pathStyle) {
      const ref = targetFromReferer(request);
      if (ref) {
        const t = new URL(url.pathname + url.search, ref);
        return Response.redirect(proxyUrl(url.origin, t.href), 307);
      }
      return new Response('Not found', { status: 404 });
    }

    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    if (!checkRate(ip)) {
      return withCors(new Response('Too many requests', { status: 429, headers: { 'retry-after': '60' } }), request, allowed);
    }

    // Resolve target. GET forms arrive as /p?__purl=<action>&field=value...
    let target;
    try {
      const purl = url.searchParams.get('__purl');
      if (pathStyle) {
        target = new URL(pathStyle);
      } else if (purl !== null) {
        target = new URL(purl);
        const sp = new URLSearchParams();
        for (const [k, v] of url.searchParams) if (k !== '__purl') sp.append(k, v);
        target.search = sp.toString();
      } else {
        const raw = url.searchParams.get('url');
        if (!raw) return withCors(new Response('Missing url parameter', { status: 400 }), request, allowed);
        target = new URL(raw);
      }
    } catch {
      return withCors(new Response('Invalid url', { status: 400 }), request, allowed);
    }

    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      return withCors(new Response('Only http(s) targets are allowed', { status: 400 }), request, allowed);
    }
    if (isBlockedHost(target.hostname) || target.hostname === url.hostname) {
      return withCors(new Response('Target not allowed', { status: 403 }), request, allowed);
    }

    // Build upstream request
    const headers = new Headers();
    for (const h of FORWARD_REQUEST_HEADERS) {
      const v = request.headers.get(h);
      if (v) headers.set(h, v);
    }
    // App-specific headers (x-goog-*, x-youtube-*, ...) and compressed request bodies
    const ce = request.headers.get('content-encoding');
    if (ce) headers.set('content-encoding', ce);
    for (const [k, v] of request.headers) {
      if (k.startsWith('x-') && !k.startsWith('x-forwarded-') && k !== 'x-real-ip') headers.set(k, v);
    }
    const origin = request.headers.get('origin');
    if (origin) headers.set('origin', target.origin);
    const refTarget = targetFromReferer(request);
    headers.set('referer', refTarget ? refTarget.href : target.origin + '/');
    const cookie = filterCookies(request.headers.get('cookie'), target.hostname);
    if (cookie) headers.set('cookie', cookie);

    const hasBody = !['GET', 'HEAD'].includes(request.method);
    let upstream;
    try {
      upstream = await fetch(target.href, {
        method: request.method,
        headers,
        body: hasBody ? request.body : undefined,
        redirect: 'manual',
      });
    } catch (e) {
      return withCors(new Response('Upstream fetch failed: ' + (e && e.message), { status: 502 }), request, allowed);
    }

    const proxyOrigin = url.origin;
    const rh = new Headers(upstream.headers);
    for (const h of STRIP_RESPONSE_HEADERS) rh.delete(h);

    // Cookies
    rh.delete('set-cookie');
    const setCookies = typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
    for (const c of setCookies) rh.append('set-cookie', rewriteSetCookie(c, target.hostname));

    // Redirects
    if (upstream.status >= 300 && upstream.status < 400) {
      const loc = upstream.headers.get('location');
      if (loc) {
        try {
          rh.set('location', proxyUrl(proxyOrigin, new URL(loc, target).href));
        } catch { /* leave as is */ }
      }
      return withCors(new Response(null, { status: upstream.status, headers: rh }), request, allowed);
    }

    const ctype = (upstream.headers.get('content-type') || '').toLowerCase();
    let response;

    if (ctype.includes('text/html') || ctype.includes('application/xhtml+xml')) {
      rh.delete('content-length');
      rh.delete('content-encoding');
      rh.delete('etag');
      rh.delete('last-modified');
      const res = new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: rh });
      response = rewriteHtml(res, target, proxyOrigin);
    } else if (/javascript|ecmascript/.test(ctype)) {
      const len = parseInt(upstream.headers.get('content-length') || '0', 10);
      if (len > MAX_JS_REWRITE) {
        response = new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: rh });
      } else {
        const code = await upstream.text();
        rh.delete('content-length');
        rh.delete('content-encoding');
        rh.delete('etag');
        response = new Response(code.length > MAX_JS_REWRITE ? code : rewriteJs(code), {
          status: upstream.status, statusText: upstream.statusText, headers: rh,
        });
      }
    } else if (ctype.includes('text/css')) {
      const css = await upstream.text();
      rh.delete('content-length');
      rh.delete('content-encoding');
      rh.delete('etag');
      response = new Response(rewriteCss(css, target.href, proxyOrigin), {
        status: upstream.status, statusText: upstream.statusText, headers: rh,
      });
    } else {
      response = new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: rh });
    }
    return withCors(response, request, allowed);
  },
};

/* ---------------- helpers ---------------- */

// Only escape characters that would break the query string, keep / = ? : readable.
// (Some sites validate script URLs, e.g. YouTube requires "/_/js/" and "/k=" to appear unescaped.)
function encodeTarget(u) {
  return u.replace(/[%&#+]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

function proxyUrl(proxyOrigin, abs) {
  try {
    const p = new URL(abs).pathname;
    if (p.includes('/_/js/') || p.includes('/_/ss/')) return `${proxyOrigin}/s/${abs}`;
  } catch { /* fall through */ }
  return `${proxyOrigin}/p?url=${encodeTarget(abs)}`;
}

function targetFromReferer(request) {
  const ref = request.headers.get('referer');
  if (!ref) return null;
  try {
    const r = new URL(ref);
    if (r.pathname !== '/p') return null;
    const t = r.searchParams.get('url');
    return t ? new URL(t) : null;
  } catch { return null; }
}

function checkRate(ip) {
  const now = Date.now();
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
  }
  let e = hits.get(ip);
  if (!e || e.reset < now) {
    e = { count: 0, reset: now + RATE_WINDOW_MS };
    hits.set(ip, e);
  }
  e.count++;
  return e.count <= RATE_LIMIT;
}

function corsHeaders(request, allowed, preflight) {
  const h = new Headers();
  const origin = request.headers.get('origin');
  if (origin && allowed && origin === allowed) {
    h.set('access-control-allow-origin', allowed);
    h.set('access-control-allow-credentials', 'true');
    h.set('vary', 'Origin');
    if (preflight) {
      h.set('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS');
      h.set('access-control-allow-headers', request.headers.get('access-control-request-headers') || '*');
      h.set('access-control-max-age', '86400');
    }
  }
  return h;
}

function withCors(response, request, allowed) {
  const res = new Response(response.body, response);
  res.headers.delete('access-control-allow-origin');
  res.headers.delete('access-control-allow-credentials');
  res.headers.delete('access-control-allow-methods');
  res.headers.delete('access-control-allow-headers');
  res.headers.delete('access-control-expose-headers');
  for (const [k, v] of corsHeaders(request, allowed, false)) res.headers.set(k, v);
  return res;
}

/* ---- SSRF protection ---- */

function isBlockedHost(hostname) {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') ||
      h.endsWith('.internal') || h.endsWith('.localdomain') || h.endsWith('.home.arpa')) return true;
  if (h.startsWith('[') || h.includes(':')) return isBlockedIPv6(h.replace(/^\[|\]$/g, ''));
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) return isPrivateIPv4(m.slice(1).map(Number));
  // bare numeric hosts (URL parser normally converts them, be safe)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  return false;
}

function isPrivateIPv4([a, b]) {
  return a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224;
}

function isBlockedIPv6(addr) {
  const a = addr.toLowerCase();
  if (a === '::' || a === '::1') return true;
  if (a.startsWith('::ffff:') || a.startsWith('64:ff9b:')) return true; // mapped / NAT64
  if (/^f[cd]/.test(a)) return true; // fc00::/7 unique local
  if (/^fe[89ab]/.test(a)) return true; // fe80::/10 link local
  if (a.startsWith('ff')) return true; // multicast
  return false;
}

/* ---- cookies ---- */

function cookiePrefix(host) {
  return 'px_' + host.toLowerCase().replace(/[^a-z0-9]/g, '_') + '__';
}

function filterCookies(header, host) {
  if (!header) return '';
  const prefix = cookiePrefix(host);
  const out = [];
  for (const part of header.split(';')) {
    const p = part.trim();
    if (p.startsWith(prefix)) out.push(p.slice(prefix.length));
  }
  return out.join('; ');
}

function rewriteSetCookie(raw, host) {
  const parts = raw.split(';').map((s) => s.trim());
  const first = parts.shift();
  if (!first || !first.includes('=')) return raw;
  const out = [cookiePrefix(host) + first];
  for (const attr of parts) {
    const name = attr.split('=')[0].trim().toLowerCase();
    if (['domain', 'path', 'secure', 'samesite', 'partitioned'].includes(name)) continue;
    out.push(attr);
  }
  out.push('Path=/', 'Secure', 'SameSite=None', 'Partitioned');
  return out.join('; ');
}

/* ---- URL / CSS / HTML rewriting ---- */

const SPECIAL = /^(data:|blob:|javascript:|about:|mailto:|tel:|#)/i;

function rewriteUrl(value, base, proxyOrigin) {
  if (value == null) return value;
  const v = value.trim();
  if (!v || SPECIAL.test(v)) return value;
  try {
    const abs = new URL(v, base);
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return value;
    if (abs.origin === proxyOrigin && (abs.pathname === '/p' || abs.pathname.startsWith('/s/'))) return abs.href;
    return proxyUrl(proxyOrigin, abs.href);
  } catch {
    return value;
  }
}

function rewriteSrcset(value, base, proxyOrigin) {
  return value
    .split(/,\s+|(?<=\d[wx]),/)
    .map((part) => {
      const p = part.trim();
      if (!p) return p;
      const i = p.search(/\s/);
      const u = i === -1 ? p : p.slice(0, i);
      const desc = i === -1 ? '' : p.slice(i);
      return rewriteUrl(u, base, proxyOrigin) + desc;
    })
    .join(', ');
}

function rewriteCss(css, base, proxyOrigin) {
  const baseUrl = typeof base === 'string' ? base : base.href;
  return css
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]*))\s*\)/gi, (m, d, s, bare) => {
      const u = d ?? s ?? bare ?? '';
      const r = rewriteUrl(u, baseUrl, proxyOrigin);
      return `url("${r.replace(/"/g, '%22')}")`;
    })
    .replace(/@import\s+(["'])([^"']+)\1/gi, (m, q, u) => `@import ${q}${rewriteUrl(u, baseUrl, proxyOrigin)}${q}`);
}

// Point `location` accesses at the client-side shim (window.__pxL) so JS navigation stays inside the proxy.
const LOC_RE = /(^|[^\w$.'"`\\\/])((?:(?:window|self|document|top|parent|globalThis)\s*\.\s*)?location)(?![\w$]|\s*[:(]|\s*=>)/g;
const ALIAS_LOC_RE = /(?<![\w$.])((?:[\w$]+\.)*[\w$]+)\.location(?![\w$]|\s*[:(]|\s*=>)/g;
function rewriteJs(code) {
  if (!code.includes('location')) return code;
  return code
    .replace(LOC_RE, (m, pre, loc, offset, str) => {
      const before = str.slice(Math.max(0, offset - 9), offset + pre.length);
      if (/(?:var|let|const|function)\s$/.test(before)) return m;
      return pre + '__pxL';
    })
    // aliases of window/document: a.b.location -> __pxW(a.b).location
    .replace(ALIAS_LOC_RE, (m, chain) => `__pxW(${chain}).location`);
}

function rewriteMetaRefresh(content, base, proxyOrigin) {
  const m = content.match(/^(\s*[\d.]*\s*[;,]?\s*url\s*=\s*)(['"]?)(.*?)\2\s*$/i);
  if (!m) return content;
  return m[1] + rewriteUrl(m[3], base, proxyOrigin);
}

// HTMLRewriter returns attribute values with entities still encoded; decode them first.
function decodeEntities(s) {
  if (s == null || !s.includes('&')) return s;
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    const k = e.toLowerCase();
    return k in named ? named[k] : m;
  });
}

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function rewriteHtml(response, target, proxyOrigin) {
  const base = target.href;
  const attr = (name) => ({
    element(el) {
      const v = decodeEntities(el.getAttribute(name));
      if (v != null) el.setAttribute(name, rewriteUrl(v, base, proxyOrigin));
    },
  });
  const srcsetHandler = {
    element(el) {
      const v = decodeEntities(el.getAttribute('srcset'));
      if (v != null) el.setAttribute('srcset', rewriteSrcset(v, base, proxyOrigin));
    },
  };

  let injected = false;
  const scriptTag = () => {
    injected = true;
    const t = JSON.stringify(base).replace(/</g, '\\u003c');
    return `<script>window.__PROXY_TARGET__=${t};${CLIENT_SCRIPT}</script>`;
  };

  // Elements whose integrity/nonce would break once content is rewritten
  const noIntegrity = {
    element(el) {
      el.removeAttribute('integrity');
      el.removeAttribute('nonce');
    },
  };

  const styleBuf = { text: '' };
  const jsBuf = { text: '', on: false };

  return new HTMLRewriter()
    .on('head', { element(el) { if (!injected) el.prepend(scriptTag(), { html: true }); } })
    .on('body', { element(el) { if (!injected) el.prepend(scriptTag(), { html: true }); } })
    .on('base', { element(el) { el.remove(); } })
    .on('a[href], area[href]', attr('href'))
    .on('link[href]', attr('href'))
    .on('link[integrity], script[integrity]', noIntegrity)
    .on('img[src], source[src], video[src], audio[src], track[src], embed[src], input[src]', attr('src'))
    .on('img[srcset], source[srcset]', srcsetHandler)
    .on('video[poster]', attr('poster'))
    .on('script[src]', attr('src'))
    .on('iframe[src], frame[src]', attr('src'))
    .on('form', {
      element(el) {
        const action = decodeEntities(el.getAttribute('action'));
        const method = (el.getAttribute('method') || 'get').toLowerCase();
        const abs = new URL(action && action.trim() ? action : '', base);
        if (method === 'get' && (abs.protocol === 'http:' || abs.protocol === 'https:')) {
          // GET submit replaces the query string, so pass the real action as a hidden field.
          const clean = new URL(abs.href);
          clean.search = '';
          el.setAttribute('action', `${proxyOrigin}/p`);
          el.prepend(`<input type="hidden" name="__purl" value="${escapeAttr(clean.href)}">`, { html: true });
        } else if (action != null) {
          el.setAttribute('action', rewriteUrl(action, base, proxyOrigin));
        } else {
          el.setAttribute('action', rewriteUrl(abs.href, base, proxyOrigin));
        }
      },
    })
    .on('button[formaction], input[formaction]', attr('formaction'))
    .on('meta[http-equiv]', {
      element(el) {
        if ((el.getAttribute('http-equiv') || '').toLowerCase() === 'refresh') {
          const c = decodeEntities(el.getAttribute('content'));
          if (c) el.setAttribute('content', rewriteMetaRefresh(c, base, proxyOrigin));
        }
      },
    })
    .on('meta[http-equiv="content-security-policy"]', { element(el) { el.remove(); } })
    .on('[style]', {
      element(el) {
        const v = decodeEntities(el.getAttribute('style'));
        if (v && v.includes('url(') ) el.setAttribute('style', rewriteCss(v, base, proxyOrigin));
      },
    })
    .on('script:not([src])', {
      element(el) {
        const t = (el.getAttribute('type') || '').toLowerCase();
        jsBuf.on = t === '' || t === 'module' || /javascript|ecmascript/.test(t);
        jsBuf.text = '';
      },
      text(chunk) {
        if (!jsBuf.on) return;
        jsBuf.text += chunk.text;
        if (chunk.lastInTextNode) {
          chunk.replace(rewriteJs(jsBuf.text).replace(/<\/script/gi, '<\\/script'), { html: true });
          jsBuf.text = '';
        } else {
          chunk.remove();
        }
      },
    })
    .on('style', {
      text(chunk) {
        styleBuf.text += chunk.text;
        if (chunk.lastInTextNode) {
          chunk.replace(rewriteCss(styleBuf.text, base, proxyOrigin), { html: true });
          styleBuf.text = '';
        } else {
          chunk.remove();
        }
      },
    })
    .onDocument({
      end(end) { if (!injected) end.append(scriptTag(), { html: true }); },
    })
    .transform(response);
}
