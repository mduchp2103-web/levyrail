import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { Confirmations } from "../src/Confirmations.js";
import type { ConfirmationList, ConfirmationsApi } from "../src/confirmations.js";
import { ACTION_A1, ACTION_B1 } from "./fixtures.js";

/**
 * After a withdrawal the focus is on the row's heading in the very draw that shows the new state, as
 * on /confirm (`confirm-page-focus-same-draw.test.tsx`): the pressed button is gone, and a reader of
 * the focus at that moment never finds <body>. Two workspaces, each with its own receipt.
 */
afterEach(cleanup);

const AT = "2027-01-18T10:05:00Z";
type Listed = ConfirmationList["data"][number];
const row = (id: string, receipt: string, withdraws: string | null): Listed => ({
  id,
  receipt_kind: "action",
  receipt_id: receipt,
  receipt_version: 1,
  as: "agency",
  channel: "session",
  withdraws,
  confirmed_at: AT,
  signature_status: "signed",
  address_changed_since_confirmation: false,
  signatures: [],
  anchors: [],
});

function confirmed(receipt: string, id: string): ConfirmationsApi {
  const data = [row(id, receipt, null)];
  const never = () => Promise.reject(new Error("not called"));
  return {
    listConfirmations: () =>
      Promise.resolve({
        data: [...data],
        state: [
          { confirmation_id: id, as: "agency", status: data.length > 1 ? "withdrawn" : "active" },
        ],
      }),
    withdrawConfirmation: () => {
      const made = row(id.replace(/.$/, "f"), receipt, id);
      data.push(made);
      return Promise.resolve(made);
    },
    confirmAsAgency: never,
    requestConfirmationLink: never,
  };
}

it.each([
  ["workspace A", ACTION_A1, "00000000-0000-4000-8000-0000000000a1"],
  ["workspace B", ACTION_B1, "00000000-0000-4000-8000-0000000000b1"],
])("%s: the heading has the focus when the withdrawal is drawn", async (_, receipt, id) => {
  render(<Confirmations api={confirmed(receipt, id)} actionId={receipt} currentVersion={1} />);
  await screen.findByText("Confirmed by the agency");
  fireEvent.click(screen.getByRole("button", { name: "Withdraw" }));

  let at: string | undefined;
  const watch = new MutationObserver(() => {
    if (at === undefined && screen.queryByText("Not confirmed") !== null)
      at = `${document.activeElement?.tagName ?? ""} ${document.activeElement?.textContent ?? ""}`;
  });
  watch.observe(document.body, { childList: true, subtree: true, characterData: true });
  fireEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", { name: "Withdraw" }),
  );
  await waitFor(() => {
    expect(at).toBeDefined();
  });
  watch.disconnect();
  expect(at?.slice(0, 40)).toBe("H3 Agency");
});
