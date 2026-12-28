// F8-8 (C8, round 2): a managed action withdrawn while queued (0028: CANCELLED, INVALIDATED or
// EXPIRED with execution QUEUED) will never run. Its list result is the decision, not "Queued", and
// its receipt reads "Will not run" for execution and read-back, not "current · Queued" and "not
// yet"; the same for a decision that ended before it was queued. A queued action still authorized
// keeps "Queued", and an outcome left for a person stays unknown. Two workspaces.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt, ActionStatus } from "../src/levyrail-api.js";
import { resultOf } from "../src/OverviewActions.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const ORGS = [
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
] as const;
const ENDED = ["CANCELLED", "INVALIDATED", "EXPIRED"] as const;

const statusWith = (authorization: string, execution: string) =>
  ({
    status: { authorization, execution, verification: "NOT_CHECKED" },
  }) as unknown as ActionStatus;

describe("the list result of an action withdrawn while queued", () => {
  it.each(ENDED)("is %s, not Queued", (auth) => {
    expect(resultOf(statusWith(auth, "QUEUED"))).toBe(auth);
  });
  it("stays Queued while the action is authorized", () => {
    expect(resultOf(statusWith("AUTHORIZED", "QUEUED"))).toBe("QUEUED");
  });
});

async function steps(org: string, id: string, auth: string, execution: string, manual = false) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  const change = (r: ActionReceipt) =>
    ({
      ...r,
      authorization: { ...r.authorization, status: auth },
      execution: { ...r.execution, status: execution, manual_check_required: manual },
      verification: { ...r.verification, status: "NOT_CHECKED", results: [] },
    }) as ActionReceipt;
  render(
    <ReceiptPage
      api={{ getActionReceipt: async (x: string) => change(await fake.getActionReceipt(x)) }}
      id={id}
    />,
  );
  const list = await screen.findByRole("list", { name: "Steps of this action" });
  const step = (name: string) => {
    const el = list.querySelector(`[data-step="${name}"]`);
    if (!(el instanceof HTMLElement)) throw new Error(`no ${name} step`);
    return el;
  };
  return { execution: step("execution"), readBack: step("read-back") };
}

describe.each(ORGS)("the receipt steps (org %s)", (org, id) => {
  it.each(ENDED.flatMap((a) => [[a, "QUEUED"] as const, [a, "NOT_STARTED"] as const]))(
    "%s with execution %s: execution and read-back will not run",
    async (auth, execution) => {
      const s = await steps(org, id, auth, execution);
      for (const el of [s.execution, s.readBack]) {
        expect(el.getAttribute("data-state")).toBe("skipped");
        expect(el.textContent).toContain("Will not run");
      }
    },
  );

  it("an authorized queued action is still current", async () => {
    const s = await steps(org, id, "AUTHORIZED", "QUEUED");
    expect(s.execution.getAttribute("data-state")).toBe("current");
    expect(s.readBack.textContent).not.toContain("Will not run");
  });

  it("an outcome left for a person stays unknown", async () => {
    const s = await steps(org, id, "CANCELLED", "QUEUED", true);
    expect(s.execution.getAttribute("data-state")).toBe("unknown");
  });
});
