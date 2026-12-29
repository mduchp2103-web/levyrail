/* global document, window, Element, Node, HTMLInputElement, HTMLButtonElement, IntersectionObserver */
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

// The home page pictures loop only while they are on screen (ops #5 8087060104 point 4; C9
// 8087185399). html.js tells the stylesheet a script runs; each .lp-fig gets .in-view while it is
// in view, and pictures that come into view together start one after another. Without this script
// nothing loops and every picture shows its last frame. 02's tabs move on by themselves while the
// picture is in view, unless it is paused, hovered or focused, someone chose a tab, or less motion
// is asked for.
(() => {
  document.documentElement.classList.add("js");
  const figs = [...document.querySelectorAll(".lp-fig")];
  if (figs.length === 0 || typeof IntersectionObserver !== "function") return;
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  const gap = 400; // ms between two loops that start together
  let free = 0;
  const seen = new Set();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const fig = entry.target;
        if (!entry.isIntersecting) {
          seen.delete(fig);
          fig.classList.remove("in-view");
          continue;
        }
        if (seen.has(fig)) continue;
        seen.add(fig);
        const now = Date.now();
        const at = Math.max(now, free);
        free = at + gap;
        window.setTimeout(() => {
          if (seen.has(fig)) fig.classList.add("in-view");
        }, at - now);
      }
    },
    { threshold: 0.25 },
  );
  for (const fig of figs) observer.observe(fig);

  const control = document.querySelector(".ctl-pic");
  const tabs = control ? [...control.querySelectorAll("input.ctl-in")] : [];
  const pause = document.getElementById("pause-control");
  if (!control || tabs.length === 0) return;
  let chosen = false;
  for (const tab of tabs) tab.addEventListener("change", () => (chosen = true));
  window.setInterval(() => {
    if (chosen || calm.matches || !control.classList.contains("in-view")) return;
    if (pause instanceof HTMLInputElement && pause.checked) return;
    if (control.matches(":hover, :focus-within")) return;
    const at = tabs.findIndex((t) => t instanceof HTMLInputElement && t.checked);
    const next = tabs[(at + 1) % tabs.length];
    if (next instanceof HTMLInputElement) next.checked = true;
  }, 6000);
})();

// "Play the clip" under the pictures of 01 to 04 (C12 8086192514). Without this script the button
// is hidden and the picture stays. A press lays a <video> over the picture's box and starts it,
// muted (the clips have no sound); it never starts by itself and loads nothing before the press.
// The button then reads "Show the picture", and a second press takes the video away again.
(() => {
  const clips = new Map([
    ["connect", "connecting an agent"],
    ["control", "the rules an agent works under"],
    ["verify", "checking an action at the source"],
    ["receipt", "an action's receipt"],
  ]);
  const phone = window.matchMedia("(max-width: 639px)");
  for (const button of document.querySelectorAll("button.clip-play")) {
    if (!(button instanceof HTMLButtonElement)) continue;
    const name = button.dataset.clip ?? "";
    const about = clips.get(name);
    const slot = document.querySelector(`[data-clip-slot="${name}"]`);
    if (!about || !slot) continue;
    const caption = button.parentElement?.querySelector(".clip-cap");
    let video = null;

    const show = (on) => {
      slot.classList.toggle("clip-on", on);
      button.classList.toggle("is-on", on);
      button.textContent = on ? "Show the picture" : "Play the clip";
      if (caption instanceof Element) caption.toggleAttribute("hidden", !on);
    };

    const close = () => {
      if (!video) return;
      video.pause();
      video.remove();
      video = null;
      show(false);
    };

    button.addEventListener("click", () => {
      if (video) {
        close();
        return;
      }
      video = document.createElement("video");
      video.className = "clip-video";
      video.controls = true;
      video.playsInline = true;
      video.muted = true;
      video.defaultMuted = true;
      video.preload = "none";
      video.poster = `/clip-${name}.jpg`;
      video.src = `/clip-${name}.mp4`;
      video.setAttribute("aria-label", `Clip: ${about}`);
      slot.append(video);
      show(true);
      video.play().catch(() => {
        // playback refused (a data saver, say): the poster and the controls stay for a press
      });
      // On a phone the 1280×720 frame is too small to read in the column, so the press opens the
      // clip full screen (C12 8089492753); when full screen ends, the picture comes back.
      if (phone.matches) {
        const v = video;
        v.addEventListener("webkitendfullscreen", close);
        if (typeof v.requestFullscreen === "function") {
          v.requestFullscreen()
            .then(() => {
              const back = () => {
                if (document.fullscreenElement) return;
                document.removeEventListener("fullscreenchange", back);
                if (video === v) close();
              };
              document.addEventListener("fullscreenchange", back);
            })
            .catch(() => {
              // full screen refused: the clip stays in the column, with its controls
            });
        } else if (typeof v.webkitEnterFullscreen === "function") {
          try {
            v.webkitEnterFullscreen();
          } catch {
            // not ready yet: the clip stays in the column, with its controls
          }
        }
      }
    });
  }
})();
