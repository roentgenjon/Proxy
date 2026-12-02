// Client-side script injected into every proxied HTML page.
// Exported as a string; the worker prepends `window.__PROXY_TARGET__ = "<url>"`.
export const CLIENT_SCRIPT = `(function () {
  if (window.__proxyInjected) return;
  window.__proxyInjected = true;
  var PREFIX = location.origin + '/p?url=';
  var target = window.__PROXY_TARGET__;
  var SPECIAL = /^(data:|blob:|javascript:|about:|mailto:|tel:|#)/i;

  function px(u, base) {
    try {
      if (u === null || u === undefined) return u;
      var s = String(u).trim();
      if (!s || SPECIAL.test(s)) return u;
      var abs = new URL(s, base || target);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return u;
      if (abs.origin === location.origin && abs.pathname === '/p') return abs.href;
      return PREFIX + encodeURIComponent(abs.href);
    } catch (e) { return u; }
  }
  window.__px = px;

  // fetch
  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string' || input instanceof URL) {
          input = px(input);
        } else if (input && input.url) {
          input = new Request(px(input.url), input);
        }
      } catch (e) {}
      return origFetch.call(this, input, init);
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
    var orig = history[name];
    history[name] = function (state, title, url) {
      if (url !== undefined && url !== null && url !== '') {
        var p = px(url);
        try {
          var abs = new URL(String(url), target);
          if (/^https?:$/.test(abs.protocol)) target = abs.href;
        } catch (e) {}
        return orig.call(history, state, title, p);
      }
      return orig.call(history, state, title, url);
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

  // Report current page to the parent browser UI
  function report() {
    try {
      if (window.parent !== window) {
        window.parent.postMessage({ __px: 1, url: target, title: document.title || '' }, '*');
      }
    } catch (e) {}
  }
  var origPush = history.pushState, origReplace = history.replaceState;
  history.pushState = function () { var r = origPush.apply(history, arguments); report(); return r; };
  history.replaceState = function () { var r = origReplace.apply(history, arguments); report(); return r; };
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
