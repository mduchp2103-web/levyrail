/**
 * The opening splash (index.html #splash, public/splash.js) ends once the first page has painted
 * what it shows (its skeletons or its data, or the "Loading the page…" line of a split page still
 * on its way), not at a fixed time (mobile load; C12 7855572247):
 * - never before a short floor (300 ms), so it does not flash; it no longer waits for the logo to
 *   finish drawing (C12's slowness item 1: that cost 0.9 to 1.35 s on every first open), and with
 *   reduced motion it ends as soon as the page has painted;
 * - never after 4 s: styles.css ends it there by itself, even if this never runs, and the page is
 *   then shown in its loading state;
 * - the exit is opacity only (150 ms) on a fixed layer, so nothing under it moves (CLS 0).
 */
export const DRAWN_MS = 300;

let asked = false;

/**
 * Reduced motion as styles.css applies it: there the rails do not draw (animation none). Read from
 * the splash itself rather than matchMedia, so the CSS stays the one place that decides.
 */
function reducedMotion(): boolean {
  const rail = document.querySelector("#splash .rails path");
  return rail !== null && getComputedStyle(rail).animationName === "none";
}

/** Call once the first page (or the sign-in page) is committed; later calls do nothing. */
export function endSplashWhenPainted(
  now: () => number = () => performance.now(),
  reduced: boolean = reducedMotion(),
): void {
  if (asked) return;
  asked = true;
  const root = document.documentElement;
  if (root.classList.contains("no-splash")) return;
  // Two frames: the first runs before the commit is painted, the second after it.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const wait = reduced ? 0 : Math.max(0, DRAWN_MS - now());
      window.setTimeout(() => {
        root.classList.add("splash-end");
      }, wait);
    });
  });
}

/** Tests only: a new page load. */
export function resetSplashForTest(): void {
  asked = false;
}
