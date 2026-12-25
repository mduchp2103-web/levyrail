// An http.request that declares no check is never read back: its receipt says so instead of
// "not yet" (coordinator 8071371051, C6's walk 8070927616 item 4). Only on the approved snapshot's
// word: a declared check, an erased snapshot, another payload or another verification state keep
// today's words. Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { asksNoCheck, NO_CHECK_ASKED } from "../src/receipt-steps.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const httpSnapshot = (payload: Record<string, unknown>) => ({
  schema: "levyrail.action.v1",
  content: { payload_schema: "levyrail.http_request.v1", payload },
});
const plain = { method: "POST", url: "https://api.example.test/x", summary: "Ping the API" };
const check = { check: "http_check", url: "https://api.example.test/x", expect: { status: 200 } };

function http(payload: Record<string, unknown>, status = "NOT_CHECKED") {
  return (r: ActionReceipt) =>
    ({
      ...r,
      type: "http.request",
      snapshot: { ...r.snapshot, ...httpSnapshot(payload) },
      authorization: { ...r.authorization, status: "AUTHORIZED" },
      execution: { ...r.execution, status: "SUCCEEDED" },
      verification: { ...r.verification, status, results: [] },
    }) as ActionReceipt;
}

async function open(org: string, id: string, change: (r: ActionReceipt) => ActionReceipt) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  render(
    <ReceiptPage
      api={{ getActionReceipt: async (x: string) => change(await fake.getActionReceipt(x)) }}
      id={id}
    />,
  );
  const list = await screen.findByRole("list", { name: "Steps of this action" });
  const step = list.querySelector('[data-step="read-back"]');
  if (!(step instanceof HTMLElement)) throw new Error("no read-back step");
  return step;
}

describe("receipt: an action that asked for no check", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])(
    "org %s: the read-back step and the Verification card say no check was asked for",
    async (org, id) => {
      const step = await open(org, id, http(plain));
      expect(within(step).getByText(NO_CHECK_ASKED)).toBeTruthy();
      expect(step.getAttribute("data-state")).not.toBe("done");
      within(screen.getByRole("region", { name: "Verification" })).getByText(
        "This action did not ask for a check.",
      );
    },
  );

  it.each([
    ["a declared check", http({ ...plain, verification: check })],
    ["a check already run", http(plain, "VERIFIED")],
    ["a check that failed", http(plain, "FAILED")],
  ])("%s keeps today's words", async (_name, change) => {
    const step = await open(ORG_A, ACTION_A1, change);
    expect(within(step).queryByText(NO_CHECK_ASKED)).toBeNull();
    expect(screen.queryByText("This action did not ask for a check.")).toBeNull();
  });

  it("only the snapshot's own word counts", () => {
    expect(asksNoCheck(httpSnapshot(plain))).toBe(true);
    expect(asksNoCheck(httpSnapshot({ ...plain, verification: check }))).toBe(false);
    // erased, another payload, another schema, nothing readable
    expect(asksNoCheck({ schema: "levyrail.action.v1", content: null })).toBe(false);
    expect(
      asksNoCheck({
        schema: "levyrail.action.v1",
        content: { payload_schema: "levyrail.cms_post.v1", payload: {} },
      }),
    ).toBe(false);
    expect(asksNoCheck({ schema: "levyrail.other.v1", content: httpSnapshot(plain).content })).toBe(
      false,
    );
    expect(
      asksNoCheck({
        schema: "levyrail.action.v1",
        content: { payload_schema: "levyrail.http_request.v1" },
      }),
    ).toBe(false);
  });
});
