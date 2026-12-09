/**
 * Keyboard focus after a change of the page (WCAG 2.4.3): when the control that had the focus is
 * removed or disabled, the browser drops the focus to <body> and the next Tab starts from wherever
 * the control was. These helpers put it somewhere that says what happened. They only move the
 * focus: they never send anything.
 */

/** True when nothing useful has the focus: <body>, an element no longer on the page, a disabled one. */
export function focusLost(): boolean {
  const el = document.activeElement;
  return el === null || el === document.body || !el.isConnected || el.matches(":disabled");
}

/** Focuses `target` only if the focus was lost, so a person who moved on keeps their place. */
export function refocus(target: HTMLElement | null | undefined): void {
  if (target !== null && target !== undefined && focusLost()) target.focus();
}
