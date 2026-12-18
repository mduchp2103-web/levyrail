// The receipt's steps (redesign spec v1, C12's ui/Timeline): proposed → approval → execution →
// read-back, from the API's receipt only. The read-back is "done" only with stored
// evidence that holds (hard rule 6). Two workspaces, each with its own action.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

type Change = (r: ActionReceipt) => ActionReceipt;

async function steps(
  org: string,
  id: string,
  change: Change = (r) => r,
): Promise<Record<string, string | null>> {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  render(
    <ReceiptPage
      api={{ getActionReceipt: async (x: string) => change(await fake.getActionReceipt(x)) }}
      id={id}
    />,
  );
  const list = await screen.findByRole("list", { name: "Steps of this action" });
  const items = within(list).getAllByRole("listitem");
  const byStep: Record<string, string | null> = {};
  for (const li of items)
    byStep[li.getAttribute("data-step") ?? ""] = li.getAttribute("data-state");
  return byStep;
}

const verifiedWith =
  (evidence: unknown): Change =>
  (r) => ({
    ...r,
    authorization: { ...r.authorization, status: "AUTHORIZED" },
    execution: {
      ...r.execution,
      status: "SUCCEEDED",
      manual_check_required: false,
      reconciliation_pending: false,
      closed_at: "2026-12-18T01:00:00Z",
    },
    verification: {
      ...r.verification,
      status: "VERIFIED",
      results: [
        {
          result_id: "res-1",
          check: "read_back",
          result: "pass",
          checked_at: "2026-12-18T01:00:05Z",
          evidence,
        },
      ] as unknown as ActionReceipt["verification"]["results"],
    },
  });

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
])("receipt steps (%s)", (org, id) => {
  it("lists the four steps in order, the first always proposed", async () => {
    const s = await steps(org, id);
    expect(Object.keys(s)).toEqual(["proposed", "approval", "execution", "read-back"]);
    expect(s.proposed).toBe("done");
  });

  it("a verified read-back with stored evidence is done", async () => {
    const s = await steps(org, id, verifiedWith({ title: "Hello" }));
    expect(s.execution).toBe("done");
    expect(s["read-back"]).toBe("done");
  });

  it("VERIFIED without stored evidence is not done: the read-back is unknown (hard rule 6)", async () => {
    const s = await steps(org, id, verifiedWith(null));
    expect(s.execution).toBe("done");
    expect(s["read-back"]).toBe("unknown");
  });

  it("an unknown outcome is unknown, never done, and nothing reads as verified", async () => {
    const s = await steps(org, id, (r) => ({
      ...r,
      execution: { ...r.execution, status: "UNKNOWN", manual_check_required: true },
    }));
    expect(s.execution).toBe("unknown");
    expect(s["read-back"]).not.toBe("done");
    expect(document.body.textContent).not.toMatch(/Verified/);
  });

  it("a request still waiting: approval in progress, execution not yet", async () => {
    const s = await steps(org, id, (r) => ({
      ...r,
      authorization: { ...r.authorization, status: "PENDING", approval: null },
      execution: {
        ...r.execution,
        status: "NOT_STARTED",
        manual_check_required: false,
        reconciliation_pending: false,
        closed_at: null,
      },
      verification: { ...r.verification, status: "NOT_CHECKED", results: [] },
    }));
    expect(s.approval).toBe("current");
    expect(s.execution).toBe("pending");
    expect(s["read-back"]).toBe("pending");
  });

  it("a refused request fails at the approval step", async () => {
    const s = await steps(org, id, (r) => ({
      ...r,
      authorization: { ...r.authorization, status: "REJECTED" },
    }));
    expect(s.approval).toBe("failed");
  });

  it("a state word the page does not know is unknown, never done", async () => {
    const s = await steps(org, id, (r) => ({
      ...r,
      authorization: { ...r.authorization, status: "SOMETHING_NEW" as never },
      execution: {
        ...r.execution,
        status: "SOMETHING_NEW" as never,
        manual_check_required: false,
        reconciliation_pending: false,
      },
    }));
    expect(s.approval).toBe("unknown");
    expect(s.execution).toBe("unknown");
  });

  it("the read-back's time is the latest check by the instant, not by the text (C9 nit)", async () => {
    const two = (r: ActionReceipt): ActionReceipt => {
      const v = verifiedWith({ title: "Hello" })(r);
      const [one] = v.verification.results;
      if (one === undefined) throw new Error("no result");
      // As text, "…T02:00:00+02:00" (00:00Z) sorts after "…T01:00:00Z"; as an instant it is earlier.
      return {
        ...v,
        verification: {
          ...v.verification,
          results: [
            { ...one, result_id: "res-1", checked_at: "2026-12-18T01:00:00Z" },
            { ...one, result_id: "res-2", checked_at: "2026-12-18T02:00:00+02:00" },
          ],
        },
      };
    };
    await steps(org, id, two);
    const step = document.querySelector('[data-step="read-back"]');
    expect(step?.querySelector("time")?.getAttribute("dateTime")).toBe("2026-12-18T01:00:00Z");
  });

  it("a signature's presence is no step: a signed sandbox receipt shows no signature done (C9 B1)", async () => {
    const s = await steps(org, id, (r) => ({
      ...r,
      sandbox: true,
      signatures: [
        { receipt_version: 1, kid: "k1", jws: "x.y.z", signed_at: "2026-12-18T01:00:06Z" },
      ],
    }));
    expect(s.signature).toBeUndefined();
    const list = screen.getByRole("list", { name: "Steps of this action" });
    expect(list.textContent).not.toMatch(/Sign/);
  });
});
