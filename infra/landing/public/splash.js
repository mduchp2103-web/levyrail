/* global document, window, sessionStorage, location, performance */
// The home page opens with the dashboard's logo: the rails draw in the circle, the sleepers come one
// by one, then it fades (ops #4 8006021530). The drawing is the dashboard's (apps/web/index.html
// #splash, styles.css); its timing is the dashboard's, halved to fit 0.8 s in all.
// - Home page only, once per browser session; never on back or forward, never when a link leads to
//   a section (#connect), never with reduced motion, and never on a slow start: if the page has
//   already painted, or 1.2 s have passed, the page simply shows.
// - No JavaScript: nothing happens. The overlay is made here, so crawlers and link previews see the
//   page as it is. Loaded with defer from our own origin (CSP script-src 'self'), no inline style.
// - The page is drawn underneath and never waits: a tap, a key, a wheel or a scroll ends it at once.
(function () {
  var MAX_MS = 800; // all of it, fade included
  var FADE_MS = 150;
  var KEY = "lr-home-splash";
  var ENDERS = ["pointerdown", "keydown", "wheel", "touchstart", "scroll"];

  function skip() {
    // A page prerendered on hover (speculation.json) is shown at once, never behind the splash.
    if (document.prerendering) return true;
    if (location.pathname !== "/" && location.pathname !== "/index.html") return true;
    if (location.hash !== "") return true;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return true;
    var nav = performance.getEntriesByType("navigation")[0];
    if (nav && nav.type === "back_forward") return true;
    if (performance.now() > 1200) return true; // a slow start
    if (performance.getEntriesByName("first-contentful-paint").length > 0) return true;
    try {
      if (sessionStorage.getItem(KEY) === "1") return true;
      sessionStorage.setItem(KEY, "1");
    } catch {
      return true; // no storage: never a splash, rather than one on every visit
    }
    return false;
  }
  if (skip()) return;

  var NS = "http://www.w3.org/2000/svg";
  function el(name, attrs, parent) {
    var node = document.createElementNS(NS, name);
    for (var k in attrs) node.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(node);
    return node;
  }
  var layer = document.createElement("div");
  layer.className = "splash";
  layer.setAttribute("aria-hidden", "true");
  var svg = el("svg", { viewBox: "0 0 120 120", width: "96", height: "96", focusable: "false" });
  var clip = el("clipPath", { id: "splash-clip" }, el("defs", {}, svg));
  el("circle", { cx: "60", cy: "60", r: "52" }, clip);
  el("circle", { cx: "60", cy: "60", r: "52", fill: "#111" }, svg);
  var g = el(
    "g",
    { "clip-path": "url(#splash-clip)", stroke: "#fff", "stroke-linecap": "round", fill: "none" },
    svg,
  );
  var rails = el("g", { class: "splash-rails", "stroke-width": "5" }, g);
  el("path", { pathLength: "1", d: "M44.3 120.8A108.2 108.2 0 0 1 120.8 44.3" }, rails);
  el("path", { pathLength: "1", d: "M22.2 114.9A131 131 0 0 1 114.9 22.2" }, rails);
  var sleepers = el("g", { class: "splash-sleepers", "stroke-width": "4.4" }, g);
  [
    "M51.6 114.8 20.2 103.8",
    "M57.8 100.7 28.3 85.1",
    "M65.9 87.6 39.2 67.9",
    "M76 76 52.4 52.4",
    "M87.6 65.9 67.9 39.2",
    "M100.7 57.8 85.1 28.3",
    "M114.8 51.6 103.8 20.2",
  ].forEach(function (d) {
    el("path", { d: d }, sleepers);
  });
  layer.appendChild(svg);
  document.body.insertBefore(layer, document.body.firstChild);

  var done = false;
  function end() {
    if (done) return;
    done = true;
    ENDERS.forEach(function (e) {
      window.removeEventListener(e, end, true);
    });
    if (layer.parentNode) layer.parentNode.removeChild(layer);
  }
  ENDERS.forEach(function (e) {
    window.addEventListener(e, end, { capture: true, passive: true });
  });
  window.setTimeout(function () {
    layer.classList.add("splash-out");
  }, MAX_MS - FADE_MS);
  window.setTimeout(end, MAX_MS);
})();
