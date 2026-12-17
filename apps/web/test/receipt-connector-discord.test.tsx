// ADR-029: the receipt of a Discord read says "Discord", and a read that was not made because the
// verifier bot can write is an unknown with its own words, never a pass and never `unrecognised`.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ORG_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const READ_AT = "2026-12-16T10:00:05Z";
const evidence = {
  fetched_at: READ_AT,
  provider: "discord",
  verdict: "unknown",
  object_id: null,
  object_status: null,
  amount_minor: null,
  currency: null,
  created_at: null,
  last_edited_time: null,
  posted_at: null,
  properties_checked: null,
  failed: null,
  matched_by: null,
  error: "credential_can_write",
};

describe("a Discord read on the receipt", () => {
  it("names Discord and says the read was not made, as an unknown", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_A);
    const api = {
      getActionReceipt: async (id: string): Promise<ActionReceipt> =>
        ({
          ...(await fake.getActionReceipt(id)),
          type: "discord.post_message",
          verification: {
            planned_checks: ["connector_read"],
            status: "UNKNOWN",
            results: [
              {
                result_id: "r1",
                check: "connector_read",
                result: "unknown",
                checked_at: READ_AT,
                evidence,
              },
            ],
          },
        }) as ActionReceipt,
    };
    render(<ReceiptPage api={api} id={ACTION_A1} />);
    const list = await screen.findByRole("group", { name: "What the read found" });
    const line = (term: string) =>
      within(list).queryByText(term, { selector: "dt" })?.nextElementSibling?.textContent ?? null;
    expect(line("Read from")).toBe("Discord");
    expect(line("Result")).toBe(
      "Unknown: the read was not made: the verifier bot holds a permission to write in this channel",
    );
    expect(line("Result")).not.toMatch(/pass|unrecognised/i);
  });
});
