/* global document, window, Element, Node, HTMLInputElement */
// The phone menu of the home page header. Without this script the button stays hidden and the
// footer carries every link. Open: the five section links show under the header, focus moves to
// the first one and stays inside the menu (the button and the links). Escape, the button, a link
// or a tap outside closes it, and focus goes back to the button.
(() => {
  const button = document.querySelector(".menu-btn");
  const nav = document.getElementById("site-nav");
  const header = document.querySelector(".top");
  if (!button || !nav || !header) return;
  button.hidden = false;

  const links = () => [...nav.querySelectorAll("a")];
  const isOpen = () => button.getAttribute("aria-expanded") === "true";

  function close(returnFocus) {
    if (!isOpen()) return;
    button.setAttribute("aria-expanded", "false");
    header.classList.remove("menu-open");
    if (returnFocus) button.focus();
  }

  function open() {
    button.setAttribute("aria-expanded", "true");
    header.classList.add("menu-open");
    links()[0]?.focus();
  }

  button.addEventListener("click", () => (isOpen() ? close(true) : open()));

  document.addEventListener("keydown", (event) => {
    if (!isOpen()) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key !== "Tab") return;
    const ring = [button, ...links()];
    const at = ring.indexOf(document.activeElement);
    const next = event.shiftKey
      ? (at <= 0 ? ring.length : at) - 1
      : at === -1 || at === ring.length - 1
        ? 0
        : at + 1;
    event.preventDefault();
    ring[next].focus();
  });

  nav.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("a")) close(false);
  });

  document.addEventListener("pointerdown", (event) => {
    if (isOpen() && event.target instanceof Node && !header.contains(event.target)) close(false);
  });

  // The menu belongs to the phone layout: leaving it (a wider window) closes it.
  window.matchMedia("(min-width: 1001px)").addEventListener("change", (m) => {
    if (m.matches) close(false);
  });
})();

// The hero's pause stays set for this visit (C12 8086192514): the checkbox works without this
// script; the script only remembers it in session storage and sets it again on the next page load.
(() => {
  const pause = document.getElementById("pause-hero");
  if (!(pause instanceof HTMLInputElement)) return;
  const key = "levyrail-hero-paused";
  try {
    if (window.sessionStorage.getItem(key) === "1") pause.checked = true;
  } catch {
    // storage blocked: the box starts unchecked, as without the script
  }
  pause.addEventListener("change", () => {
    try {
      window.sessionStorage.setItem(key, pause.checked ? "1" : "0");
    } catch {
      // storage blocked: nothing to remember
    }
  });
})();
