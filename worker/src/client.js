// Client-side script injected into every proxied HTML page.
// Exported as a string; the worker prepends `window.__PROXY_TARGET__ = "<url>"`.
export const CLIENT_SCRIPT = `(function () {
  if (window.__proxyInjected) return;
  window.__proxyInjected = true;
  var PREFIX = location.origin + '/p?url=';
  var injectedTarget = window.__PROXY_TARGET__;
  var realLoc = window.location;
  // Current real target URL: from the proxy URL if present (survives pushState), else injected value
  function curTarget() {
    try {
      var u = new URLSearchParams(realLoc.search).get('url');
      if (u) { var t = new URL(u); t.hash = realLoc.hash; return t.href; }
    } catch (e) {}
    try { var f = new URL(injectedTarget); f.hash = realLoc.hash; return f.href; } catch (e) {}
    return injectedTarget;
  }
  var SPECIAL = /^(data:|blob:|javascript:|about:|mailto:|tel:|#)/i;

  function px(u, base) {
    try {
      if (u === null || u === undefined) return u;
      var s = String(u).trim();
      if (!s || SPECIAL.test(s)) return u;
      var abs = new URL(s, base || curTarget());
      // Already resolved against the proxy origin (e.g. new Request('/x')): re-resolve against the real target
      if (abs.origin === location.origin && abs.pathname !== '/p' && abs.pathname.indexOf('/s/') !== 0) {
        abs = new URL(abs.pathname + abs.search + abs.hash, curTarget());
      }
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return u;
      if (abs.origin === location.origin && (abs.pathname === '/p' || abs.pathname.indexOf('/s/') === 0)) return abs.href;
      if (abs.pathname.indexOf('/_/js/') >= 0 || abs.pathname.indexOf('/_/ss/') >= 0) return location.origin + '/s/' + abs.href;
      return PREFIX + abs.href.split('%').join('%25').split('&').join('%26').split('#').join('%23').split('+').join('%2B');
    } catch (e) { return u; }
  }
  window.__px = px;

  // fetch
  var origFetch = window.fetch;
  if (origFetch) {
    var isStream = function (b) { return typeof ReadableStream !== 'undefined' && b instanceof ReadableStream; };
    window.fetch = function (input, init) {
      var self = this;
      try {
        if (typeof input === 'string' || input instanceof URL) {
          input = px(input);
        } else if (input && input.url) {
          var url = px(input.url);
          // Request objects with a (possibly streamed) body: buffer it, streaming uploads are not reliable
          if (input.body && !input.bodyUsed) {
            var req = input;
            return req.arrayBuffer().then(function (buf) {
              var i2 = { method: req.method, headers: req.headers, body: buf, credentials: req.credentials,
                         mode: req.mode === 'navigate' ? undefined : req.mode, cache: req.cache, redirect: req.redirect,
                         referrerPolicy: req.referrerPolicy, signal: req.signal };
              if (init) for (var k in init) if (k !== 'duplex') i2[k] = init[k];
              return origFetch.call(self, url, i2);
            });
          }
          input = new Request(url, input);
        }
      } catch (e) {}
      if (init && isStream(init.body)) {
        return new Response(init.body).arrayBuffer().then(function (buf) {
          var i3 = {};
          for (var k in init) if (k !== 'duplex') i3[k] = init[k];
          i3.body = buf;
          return origFetch.call(self, input, i3);
        });
      }
      return origFetch.call(self, input, init);
    };
  }

  // XMLHttpRequest
  var xhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = px(url);
    return xhrOpen.apply(this, args);
  };

  // sendBeacon / EventSource
  if (navigator.sendBeacon) {
    var sb = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (u, d) { return sb(px(u), d); };
  }
  if (window.EventSource) {
    var ES = window.EventSource;
    window.EventSource = function (u, o) { return new ES(px(u), o); };
    window.EventSource.prototype = ES.prototype;
  }

  // window.open
  var origOpen = window.open;
  window.open = function (u, n, f) {
    return origOpen.call(window, u ? px(u) : u, n, f);
  };

  // history
  ['pushState', 'replaceState'].forEach(function (name) {
    var orig = History.prototype[name];
    History.prototype[name] = function (state, title, url) {
      if (url !== undefined && url !== null && url !== '') {
        return orig.call(this, state, title, px(url));
      }
      return orig.call(this, state, title, url);
    };
  });

  // Property setters (script.src = ..., a.href = ..., etc.)
  function patchProp(proto, prop) {
    if (!proto) return;
    var d = Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.set || !d.configurable) return;
    Object.defineProperty(proto, prop, {
      configurable: true, enumerable: d.enumerable, get: d.get,
      set: function (v) { d.set.call(this, px(v)); }
    });
  }
  [['HTMLScriptElement', 'src'], ['HTMLImageElement', 'src'], ['HTMLIFrameElement', 'src'],
   ['HTMLLinkElement', 'href'], ['HTMLAnchorElement', 'href'], ['HTMLSourceElement', 'src'],
   ['HTMLMediaElement', 'src'], ['HTMLFormElement', 'action'], ['HTMLEmbedElement', 'src']
  ].forEach(function (p) { patchProp(window[p[0]] && window[p[0]].prototype, p[1]); });

  // Location shim: JS sources are rewritten so that location refers to window.__pxL
  var shim = {};
  function tu() { return new URL(curTarget()); }
  function nav(u, replace) {
    var p = px(u);
    if (replace) realLoc.replace(p); else realLoc.assign(p);
  }
  ['protocol', 'host', 'hostname', 'port', 'origin', 'pathname', 'search'].forEach(function (k) {
    Object.defineProperty(shim, k, {
      enumerable: true,
      get: function () { return tu()[k]; },
      set: function (v) { if (k === 'origin') return; var u = tu(); u[k] = v; nav(u.href); }
    });
  });
  Object.defineProperty(shim, 'href', {
    enumerable: true,
    get: function () { return curTarget(); },
    set: function (v) { nav(v); }
  });
  Object.defineProperty(shim, 'hash', {
    enumerable: true,
    get: function () { return realLoc.hash; },
    set: function (v) { realLoc.hash = v; }
  });
  shim.assign = function (u) { nav(u); };
  shim.replace = function (u) { nav(u, true); };
  shim.reload = function () { realLoc.reload(); };
  shim.toString = function () { return curTarget(); };
  shim.valueOf = shim.toString;
  Object.defineProperty(shim, 'ancestorOrigins', { get: function () { return realLoc.ancestorOrigins; } });
  Object.defineProperty(window, '__pxL', {
    configurable: true,
    get: function () { return shim; },
    set: function (v) { nav(v); }
  });

  // For code like w.location.href = x where w is an alias of window/document/top
  var holder = {};
  Object.defineProperty(holder, 'location', {
    get: function () { return shim; },
    set: function (v) { nav(v); }
  });
  window.__pxW = function (o) {
    try {
      if (o === window || o === document || o === window.top || o === window.parent || o === window.self) return holder;
    } catch (e) {}
    return o;
  };

  // Blank page detection: tell the parent UI if nothing visible rendered
  var failed = 0;
  window.addEventListener('error', function (e) {
    var t = e.target;
    if (t && (t.tagName === 'SCRIPT' || t.tagName === 'LINK' || t.tagName === 'IMG')) failed++;
  }, true);
  function checkBlank() {
    try {
      if (window.parent === window) return;
      var b = document.body;
      var empty = !b || (!b.innerText.trim() && !document.querySelector('img,video,canvas,svg,iframe,input,button'));
      if (empty) window.parent.postMessage({ __px: 1, blank: true, failed: failed, url: curTarget() }, '*');
    } catch (e) {}
  }
  setTimeout(checkBlank, 6000);
  setTimeout(checkBlank, 12000);

  // Fresh same-origin iframes (about:blank) get pristine natives; patch them when script reaches into them
  function patchRealm(w) {
    try {
      if (!w || w === window || w.__pxRealm) return;
      w.__pxRealm = 1;
      ['pushState', 'replaceState'].forEach(function (n) {
        var o = w.History.prototype[n];
        w.History.prototype[n] = function (st, t, u) {
          return o.call(this, st, t, (u === undefined || u === null || u === '') ? u : px(u));
        };
      });
      var of = w.fetch;
      w.fetch = function (input, init) {
        try {
          if (typeof input === 'string' || input instanceof URL) input = px(input);
          else if (input && input.url) input = new w.Request(px(input.url), input);
        } catch (e) {}
        return of.call(this, input, init);
      };
      var xo = w.XMLHttpRequest.prototype.open;
      w.XMLHttpRequest.prototype.open = function (m, u) {
        var a = Array.prototype.slice.call(arguments); a[1] = px(u); return xo.apply(this, a);
      };
    } catch (e) {}
  }
  var cwDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
  if (cwDesc && cwDesc.get) {
    Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
      configurable: true, enumerable: cwDesc.enumerable,
      get: function () { var w = cwDesc.get.call(this); try { patchRealm(w); } catch (e) {} return w; }
    });
  }

  // YouTube videos cannot be streamed through the proxy; ask the parent UI to open the official embed player
  function watchUrl(href) {
    try {
      var u = new URL(href, realLoc.href);
      if (u.origin === location.origin && u.pathname === '/p') u = new URL(u.searchParams.get('url'));
      var h = u.hostname;
      var yt = h === 'youtube.com' || h.slice(-12) === '.youtube.com';
      if (yt && ((u.pathname === '/watch' && u.searchParams.get('v')) || u.pathname.indexOf('/shorts/') === 0)) return u.href;
      if (h === 'youtu.be' && u.pathname.length > 1) return u.href;
    } catch (e) {}
    return null;
  }
  document.addEventListener('click', function (e) {
    try {
      if (e.defaultPrevented || e.button || window.parent === window) return;
      var a = e.target && e.target.closest && e.target.closest('a[href]');
      if (!a) return;
      var w = watchUrl(a.getAttribute('href'));
      if (!w) return;
      e.preventDefault(); e.stopPropagation();
      window.parent.postMessage({ __px: 1, nav: w }, '*');
    } catch (err) {}
  }, true);

  // Report current page to the parent browser UI
  function report() {
    try {
      if (window.parent !== window) {
        window.parent.postMessage({ __px: 1, url: curTarget(), title: document.title || '' }, '*');
      }
    } catch (e) {}
  }
  var origPush = History.prototype.pushState, origReplace = History.prototype.replaceState;
  History.prototype.pushState = function () { var r = origPush.apply(this, arguments); report(); return r; };
  History.prototype.replaceState = function () { var r = origReplace.apply(this, arguments); report(); return r; };
  window.addEventListener('popstate', report);
  document.addEventListener('DOMContentLoaded', report);
  window.addEventListener('load', report);
  report();

  var ATTRS = { src: 1, href: 1, action: 1, poster: 1 };
  var setAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (ATTRS[String(name).toLowerCase()] && this.tagName !== 'BASE') value = px(value);
    return setAttr.call(this, name, value);
  };
})();`;
