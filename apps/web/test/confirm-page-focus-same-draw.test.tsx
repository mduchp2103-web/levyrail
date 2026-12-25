import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ConfirmLinkApi, ConfirmationView, LinkOutcome } from "../src/confirm-link.js";
import { ConfirmPage } from "../src/ConfirmPage.js";

/**
 * The result of a press takes the focus in the very draw that shows it (C14, ops #4 8060822184):
 * a reader of the focus right after the result appears never finds <body>. Two agencies, two
 * tokens, a confirm and a withdrawal.
 */
afterEach(cleanup);

const AGENCIES = [
  { token: "AAAAAAAAAAAAAAAAAAAAAA", name: "North Agency", confirmed: null },
  { token: "BBBBBBBBBBBBBBBBBBBBBw", name: "South Studio", confirmed: 2 },
] as const;

function api(name: string, confirmed: number | null, withdrawn: boolean): ConfirmLinkApi {
  const view: ConfirmationView = {
    type: "cms.publish_post",
    verdict: "VERIFIED",
    checks: [{ check: "title", result: "pass", checked_at: "2026-12-20T10:00:00.000Z" }],
    signature_status: "signed",
    agency_display_name: name,
    client_confirmed_version: confirmed,
  };
  return {
    view: () => Promise.resolve({ kind: "ok", value: view }),
    confirm: () =>
      new Promise((resolve) => {
        setTimeout(() => {
          resolve({
            kind: "ok",
            value: { as: "client", withdrawn, confirmed_at: "2026-12-25T10:00:00.000Z" },
          } as LinkOutcome<never>);
        }, 20);
      }),
  };
}

/** The class of the focused element in the first draw that shows `.confirm-done`. */
async function focusWhenDone(press: () => void): Promise<string> {
  let at: string | undefined;
  const watch = new MutationObserver(() => {
    if (at === undefined && document.querySelector(".confirm-done") !== null)
      at = document.activeElement?.className ?? "";
  });
  watch.observe(document.body, { childList: true, subtree: true });
  press();
  await waitFor(() => {
    expect(at).toBeDefined();
  });
  watch.disconnect();
  return at ?? "";
}

describe("/confirm: the focus moves in the draw that shows the result (C14)", () => {
  it.each(AGENCIES)("$name", async ({ token, name, confirmed }) => {
    render(<ConfirmPage api={api(name, confirmed, confirmed !== null)} token={token} />);
    if (confirmed === null) {
      await screen.findByText(`${name} asks you to confirm this receipt.`);
      const at = await focusWhenDone(() => {
        fireEvent.click(screen.getByRole("button", { name: /Confirm as the client/ }));
      });
      expect(at).toBe("confirm-slot");
    } else {
      fireEvent.click(await screen.findByRole("button", { name: /Withdraw the confirmation/ }));
      const at = await focusWhenDone(() => {
        fireEvent.click(screen.getByRole("button", { name: /^Withdraw$/ }));
      });
      expect(at).toBe("confirm-slot");
    }
  });
});
