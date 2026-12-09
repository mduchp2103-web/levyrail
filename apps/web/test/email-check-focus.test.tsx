import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ApiClient } from "../src/api.js";
import { EmailCheck, createEmailCheckApi, forgetEmailCheckToken } from "../src/EmailCheck.js";

afterEach(cleanup);
beforeEach(() => {
  forgetEmailCheckToken();
  window.history.replaceState(null, "", "/settings/notifications/email#token=tok-focus-0123456789");
});

// The answer must have the focus in the same commit that shows it: a check made as soon as the
// text is in the page (as a screen reader or a test sees it) never finds the focus elsewhere.
it("the answer has the focus as soon as it is on the page", async () => {
  let finish: (v: unknown) => void = () => undefined;
  const api: ApiClient = {
    resetScope() {},
    request: () =>
      new Promise<unknown>((resolve) => {
        finish = resolve;
      }) as Promise<never>,
  };
  render(<EmailCheck api={createEmailCheckApi(api)} />);
  fireEvent.click(await screen.findByRole("button", { name: "Confirm this address" }));
  await screen.findByText("Confirming…");
  const seen: boolean[] = [];
  const observer = new MutationObserver(() => {
    const done = screen.queryByText(/^The address is confirmed/);
    if (done !== null && seen.length === 0) seen.push(document.activeElement === done);
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  try {
    finish({ state: "verified" });
    await waitFor(() => {
      expect(seen).toHaveLength(1);
    });
  } finally {
    observer.disconnect();
  }
  expect(seen).toEqual([true]);
});
