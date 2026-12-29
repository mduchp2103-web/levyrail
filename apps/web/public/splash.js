/* global document, sessionStorage, location */
// The logo splash of index.html plays on the first open of the dashboard in a session only
// (#278 7627994504). Loaded before the page is drawn (no inline script: CSP script-src 'self'),
// so a later visit never sees it start. The public pages (/r and /r/…, /rv and /rv/…, /numbers,
// /reserve, /anchors and /confirm, as in Root.tsx) are for outside readers: none. Their pages never
// end the splash, and its fallback leaves it on top of them, so it must not start (C7 B1).
(function () {
  var seen;
  try {
    seen = sessionStorage.getItem("lr-splash") === "1";
    sessionStorage.setItem("lr-splash", "1");
  } catch {
    seen = true; // no storage (a locked-down browser): never a splash, rather than one on every page
  }
  var p = location.pathname;
  if (
    seen ||
    p === "/r" ||
    p.indexOf("/r/") === 0 ||
    p === "/rv" ||
    p.indexOf("/rv/") === 0 ||
    p === "/confirm" ||
    p === "/numbers" ||
    p === "/reserve" ||
    p === "/anchors"
  ) {
    document.documentElement.classList.add("no-splash");
  }
})();
