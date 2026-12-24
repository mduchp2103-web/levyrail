// Third first-user walk (24/12, at 375): the Receipt's Execution card said "Closed at
// 2026-12-24T00:59:40.776Z", the API's raw text, where every other time on the receipt reads
// "18 Dec 2026, 01:00 UTC". It now goes through AbsoluteTime, like the decision time: the exact
// instant (a receipt is a record), in the dashboard's words, with the raw value as `dateTime`.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const CLOSED = "2026-12-18T01:00:00.776Z";

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
])("org %s", (org, id) => {
  it("says when the run closed in readable words, never the raw value", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(
      <ReceiptPage
        api={{
          getActionReceipt: async (x: string) => {
            const r = await fake.getActionReceipt(x);
            return { ...r, execution: { ...r.execution, closed_at: CLOSED } };
          },
        }}
        id={id}
      />,
    );
    const card = await screen.findByRole("region", { name: "Execution" });
    const time = within(card).getByText(/^18 Dec 2026, 01:00 UTC$/);
    expect(time.tagName).toBe("TIME");
    expect(time.getAttribute("dateTime")).toBe(CLOSED);
    expect(card.textContent).not.toContain(CLOSED);
  });
});
