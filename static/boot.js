// static/boot.js — first-party boot script, loaded render-blocking from <head>.
// It lives in a file (not inline in app.html) so that SvelteKit's hash-mode
// Content-Security-Policy can allow it via `script-src 'self'` instead of
// needing 'unsafe-inline'. See kit.csp in svelte.config.js.
(function () {
  // 1. Theme — applied before first paint to avoid a flash of the wrong theme.
  try {
    var t = localStorage.getItem('pulseodds-theme');
    if (!t) {
      t = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
    document.documentElement.setAttribute('data-theme', t);
  } catch (e) {
    /* storage blocked (private mode, etc.) — fall back to the CSS default. */
  }

  // 2. Error beacon → same-origin Pages Function → Convex ring-buffer errorLog
  //    (capped, never grows). 10% sampling + 5s throttle so an error storm
  //    cannot spam writes.
  var last = 0;
  function report(msg) {
    var now = Date.now();
    if (now - last < 5000) return;
    last = now;
    if (Math.random() > 0.1) return;
    try {
      fetch('/error-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'client',
          message: String(msg).slice(0, 500),
          href: location.href
        })
      }).catch(function () {});
    } catch (_) {
      /* reporting is best-effort */
    }
  }
  window.addEventListener('error', function (e) {
    report(e.message);
  });
  window.addEventListener('unhandledrejection', function (e) {
    report((e.reason && (e.reason.message || e.reason)) || 'unhandled rejection');
  });

  // 3. PWA service worker — registered after load so it never delays anything.
  if (
    'serviceWorker' in navigator &&
    (location.protocol === 'https:' || location.hostname === 'localhost')
  ) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function () {
        /* SW registration is best-effort — never block the app. */
      });
    });
  }
})();
