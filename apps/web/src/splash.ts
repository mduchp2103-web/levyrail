/**
 * The opening splash (index.html #splash, public/splash.js) ends once the first page has painted
 * what it shows (its skeletons or its data), not at a fixed time (mobile load; C12 7855572247):
 * - never before the logo has finished drawing (the last sleeper is in at 1.4 s), unless reduced
 *   motion is asked: there is no drawing then, so it ends as soon as the page has painted;
 * - never after 4 s: styles.css ends it there by itself, even if this never runs, and the page is
 *   then shown in its loading state;
 * - the exit is opacity only (150 ms) on a fixed layer, so nothing under it moves (CLS 0).
 */
export const DRAWN_MS = 1400;

let asked = false;

/** False where the browser cannot tell (no matchMedia): the 4 s cap still holds. */
function reducedMotion(): boolean {
  const media = (window as Partial<Window>).matchMedia;
  return media?.call(window, "(prefers-reduced-motion: reduce)").matches ?? false;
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
