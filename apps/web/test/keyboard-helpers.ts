import { fireEvent, screen } from "@testing-library/react";

/**
 * Keyboard helpers for the keyboard-flow tests. `press` is a keyboard press: the control has the
 * focus first (fireEvent.click alone moves none). A real browser drops the focus of a control that
 * becomes disabled; jsdom does not, so `drop` does what the browser does while a request is in
 * flight.
 */
export const press = (el: HTMLElement) => {
  el.focus();
  fireEvent.click(el);
};
export const button = (name: string | RegExp) => screen.getByRole("button", { name });
export const drop = () => {
  const el = document.activeElement;
  if (el instanceof HTMLElement && el.matches(":disabled")) el.blur();
};
export const focused = () => document.activeElement;
export const focusedText = () => document.activeElement?.textContent.trim() ?? "";
