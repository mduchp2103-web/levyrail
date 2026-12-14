// A connector's one read on the receipt (docs/debut/f1-connectors-spec.md §4a, §6; #278 7668765968,
// C2 7671032541): labelled lines instead of raw JSON, the stored evidence behind a disclosure. A
// mismatch or an unknown is never shown as a pass and nothing is green; a value the page does not
// know is `unrecognised`, never copied; the amount is the stored digit string (hard rule 1). Two
// tenants: org A's receipt in USD, org B's in EUR.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const READ_AT = "2026-12-13T10:00:05Z";
const base = {
  fetched_at: READ_AT,
  provider: "stripe",
  verdict: "pass",
  object_id: "re_3QabcDEF",
  object_status: "succeeded",
  amount_minor: "1500",
  currency: "USD",
  created_at: "2026-12-13T10:00:01Z",
  last_edited_time: null,
  posted_at: null,
  properties_checked: null,
  failed: null,
  matched_by: "reported",
  error: null,
};
type Evidence = Record<string, unknown>;
const RESULT = { pass: "pass", mismatch: "fail", unknown: "unknown" } as const;

describe.each([
  [ORG_A, ACTION_A1, "USD", "1500"],
  [ORG_B, ACTION_B1, "EUR", "999"],
])("org %s", (org, action, currency, amount) => {
  const show = (evidence: Evidence, rowResult?: "pass" | "fail" | "unknown") => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    const verdict = String(evidence["verdict"]);
    // A verdict the page does not know is stored as an unknown result.
    const result =
      rowResult ??
      (Object.hasOwn(RESULT, verdict) ? RESULT[verdict as keyof typeof RESULT] : "unknown");
    const api = {
      getActionReceipt: async (id: string): Promise<ActionReceipt> => {
        const r = await fake.getActionReceipt(id);
        return {
          ...r,
          type: "stripe.refund",
          verification: {
            planned_checks: ["connector_read"],
            status: verdict === "pass" ? "VERIFIED" : verdict === "mismatch" ? "FAILED" : "UNKNOWN",
            results: [
              {
                result_id: "r1",
                check: "connector_read",
                result,
                checked_at: READ_AT,
                evidence,
              },
            ],
          },
        } as ActionReceipt;
      },
    };
    render(<ReceiptPage api={api} id={action} />);
  };
  const read = async () => {
    const list = await screen.findByRole("group", { name: "What the read found" });
    const line = (term: string) => {
      const dt = within(list).queryByText(term, { selector: "dt" });
      return dt === null ? null : (dt.nextElementSibling?.textContent ?? "");
    };
    return { list, line };
  };
  const ev = (over: Evidence = {}): Evidence => ({
    ...base,
    currency,
    amount_minor: amount,
    ...over,
  });

  it("a pass shows labelled lines, the amount as stored, and no raw JSON in view", async () => {
    show(ev());
    const { list, line } = await read();
    expect(line("Read from")).toBe("Stripe");
    expect(line("Result")).toBe("Pass: what was read matches this action");
    expect(line("Object")).toBe("re_3QabcDEF");
    expect(line("Status")).toBe("succeeded");
    expect(line("Amount")).toBe(`${amount} ${currency}, in minor units as stored`);
    expect(line("Found by")).toBe("the id the agent reported");
    expect(line("Created")).toBe("2026-12-13T10:00:01Z");
    expect(line("Read at")).toBe(READ_AT);
    // Unused keys are not printed, and neither is "null".
    expect(line("Posted")).toBeNull();
    expect(list.textContent).not.toMatch(/null/);
    // The stored evidence is behind a closed disclosure.
    const details = screen.getByText("Show stored evidence").closest("details");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(details?.querySelector("pre")?.textContent).toBe(JSON.stringify(ev(), null, 2));
  });

  it("a mismatch says which check failed, and is never a pass", async () => {
    show(ev({ verdict: "mismatch", failed: "amount", object_status: "succeeded" }));
    const { line } = await read();
    expect(line("Result")).toBe(
      "Mismatch: the amount differs. A person settles it; nothing is resent.",
    );
    expect(line("Result")).not.toMatch(/pass/i);
  });

  it("an unknown says why, a pending read says pending, and neither is a pass", async () => {
    show(
      ev({
        verdict: "unknown",
        error: "pending",
        object_id: null,
        object_status: null,
        matched_by: null,
      }),
    );
    const { line } = await read();
    expect(line("Result")).toBe("Unknown: the provider still shows it as pending");
    expect(line("Object")).toBeNull();
  });

  it("a value the page does not know is 'unrecognised', never copied", async () => {
    show(
      ev({
        provider: "paypal",
        verdict: "maybe",
        object_status: "Has Spaces",
        amount_minor: "12.50",
        matched_by: "<script>",
      }),
    );
    const { line } = await read();
    expect(line("Read from")).toBe("unrecognised");
    expect(line("Result")).toBe("unrecognised");
    expect(line("Status")).toBe("unrecognised");
    expect(line("Amount")).toBe("unrecognised");
    expect(line("Found by")).toBe("unrecognised");
    const { list } = await read();
    expect(list.textContent).not.toMatch(/paypal|maybe|Has Spaces|12\.50|script/);
  });

  it("an unknown failed check or reason is 'unrecognised' too", async () => {
    show(ev({ verdict: "unknown", error: "brand_new_reason", object_id: null }));
    const { line } = await read();
    expect(line("Result")).toBe("Unknown: unrecognised");
  });

  // C7 at 14311b94: the row's result is what the receipt stands on; the evidence alone never
  // makes the page say more than it.
  it.each([
    ["pass", "unknown"],
    ["pass", "fail"],
    ["mismatch", "pass"],
    ["mismatch", "unknown"],
  ] as const)("a %s verdict beside a %s result is 'unrecognised'", async (verdict, rowResult) => {
    show(ev({ verdict, failed: verdict === "mismatch" ? "amount" : null }), rowResult);
    const { line } = await read();
    expect(line("Result")).toBe("unrecognised");
  });

  it("nothing in the read's lines is marked as good", async () => {
    show(ev());
    const { list } = await read();
    expect(list.querySelector('[data-tone="ok"], .ok, [class*="green"]')).toBeNull();
  });
});

describe("another check keeps its evidence as it was", () => {
  it("a wp_read result still shows its JSON in view", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_A);
    const evidence = { http_status: 200 };
    const api = {
      getActionReceipt: async (id: string): Promise<ActionReceipt> =>
        ({
          ...(await fake.getActionReceipt(id)),
          verification: {
            planned_checks: ["wp_read"],
            status: "VERIFIED",
            results: [
              { result_id: "r1", check: "wp_read", result: "pass", checked_at: READ_AT, evidence },
            ],
          },
        }) as ActionReceipt,
    };
    render(<ReceiptPage api={api} id={ACTION_A1} />);
    const pre = await screen.findByRole("region", { name: "Evidence" });
    expect(pre.textContent).toBe(JSON.stringify(evidence, null, 2));
    expect(screen.queryByRole("group", { name: "What the read found" })).toBeNull();
  });
});
