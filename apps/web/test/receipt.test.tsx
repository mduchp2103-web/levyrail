import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import type { ReceiptAdditions } from "../src/planned.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, HASH_A, HASH_B, ORG_A, SITE_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

type Results = ActionReceipt["verification"]["results"];
const readback = (id: string, result: "pass" | "fail"): Results[number] => ({
  result_id: `00000000-0000-4000-8000-0000000000${id}`,
  check: "rest_readback",
  result,
  checked_at: "2026-12-01T00:00:01Z",
  evidence: {
    fetched_at: "2026-12-01T00:00:00Z",
    post_id: "42",
    status: "publish",
    modified_gmt: null,
    content_hash: null,
    expected_content_hash: null,
    checks: null,
    link: null,
    error: null,
  },
});

/** Org A's receipt of ACTION_A1 as the API would answer it, with the given axes and additions. */
async function receiptPage(
  o: { execution?: string; verification?: string; results?: Results } & ReceiptAdditions = {},
) {
  const { execution, verification, results, ...more } = o;
  const orgs = twoOrgs();
  Object.assign(orgs[0]?.actions[0] ?? {}, { results: results ?? [] });
  const fake = createFakeApi(orgs);
  fake.signInAs(ORG_A);
  const api = {
    getActionReceipt: async (id: string): Promise<ActionReceipt> => {
      const r = await fake.getActionReceipt(id);
      return {
        ...r,
        ...more,
        execution: {
          ...r.execution,
          status: execution ?? r.execution.status,
          manual_check_required: execution === "UNKNOWN",
        },
        verification: { ...r.verification, status: verification ?? r.verification.status },
      } as ActionReceipt;
    },
  };
  render(<ReceiptPage api={api} id={ACTION_A1} />);
  await screen.findByRole("region", { name: "Execution" });
}
const term = (name: string) =>
  screen.getByText(name, { selector: "dt" }).nextElementSibling?.textContent;
const axis = (name: string) =>
  within(screen.getByRole("region", { name })).getAllByRole("paragraph")[0]?.querySelector("code")
    ?.textContent;

describe("private receipt (spec LEV-005 §3.1, §3.4)", () => {
  it("shows the action, its target and the four axes as separate sections", async () => {
    await receiptPage();
    expect(document.body.textContent).toContain(HASH_A);
    expect(term("Target")).toBe(`site id ${SITE_A}, post 42, draft version 1`);
    expect(term("Workflow")).toBe("00000000-0000-4000-8000-0000000000f1");
    expect([axis("Authorization"), axis("Execution"), axis("Verification")]).toEqual([
      "PENDING",
      "NOT_STARTED",
      "NOT_CHECKED",
    ]);
    expect(screen.getByTestId("cost-total").textContent).toBe("Total: 0.00 USD");
    expect(
      within(screen.getByRole("region", { name: "Cost" })).getAllByRole("cell")[6]?.textContent,
    ).toBe("n/a (no per-post fee)");
  });

  it("fields this API version does not send read 'not reported'", async () => {
    await receiptPage();
    expect([term("Execution mode"), term("Evidence level")]).toEqual([
      "not reported",
      "not reported",
    ]);
  });

  it("a self-reported success is never shown as verified", async () => {
    await receiptPage({
      execution_mode: "delegated",
      evidence_level: "self_reported",
      execution: "SUCCEEDED",
    });
    expect(term("Execution mode")).toBe("delegated");
    expect(term("Evidence level")).toBe("Self-reported by the customer: not checked by Levyrail");
    expect([axis("Execution"), axis("Verification")]).toEqual(["SUCCEEDED", "NOT_CHECKED"]);
    expect(document.body.textContent).not.toMatch(/verified/i);
  });

  it.each([
    [null, "None yet"],
    [
      "observed",
      "Observed: Levyrail saw a sign of the outcome (the answer to its own call, or a read of the target); not an independent check",
    ],
    ["certified", "certified (not a level this page knows; treat as unconfirmed)"],
  ])("evidence level %j reads %j", async (level, text) => {
    await receiptPage({ evidence_level: level });
    expect(term("Evidence level")).toBe(text);
  });

  it("'verified' is shown only with a succeeded execution and passing evidence in the receipt", async () => {
    await receiptPage({
      evidence_level: "verified",
      execution: "SUCCEEDED",
      verification: "VERIFIED",
      results: [readback("e1", "pass")],
    });
    expect(term("Evidence level")).toMatch(/^Verified: /);
    expect(axis("Verification")).toBe("VERIFIED");
    expect(screen.getByText(/rest_readback: pass at/)).toBeTruthy();
  });

  it.each([
    ["no evidence at all", "SUCCEEDED", [] as Results],
    ["an execution that did not succeed", "UNKNOWN", [readback("e1", "pass")]],
    [
      "a failing check next to a passing one",
      "SUCCEEDED",
      [readback("e1", "pass"), readback("e2", "fail")],
    ],
    ["only failing checks", "SUCCEEDED", [readback("e2", "fail")]],
    [
      "a passing result that carries no evidence",
      "SUCCEEDED",
      [{ ...readback("e1", "pass"), evidence: null }],
    ],
    [
      "a passing result next to one without evidence",
      "SUCCEEDED",
      [
        readback("e1", "pass"),
        { ...readback("e2", "pass"), evidence: "none" } as unknown as Results[number],
      ],
    ],
  ])(
    "a claimed 'verified' with %s is not shown as verified (hard rule 6)",
    async (_, execution, results) => {
      await receiptPage({
        evidence_level: "verified",
        execution,
        verification: "VERIFIED",
        results,
      });
      expect(term("Evidence level")).toMatch(/^Claimed, but .* treat as unconfirmed$/);
      expect(term("Evidence level")).not.toMatch(/^Verified/);
      if (execution === "SUCCEEDED")
        expect(
          within(screen.getByRole("region", { name: "Verification" })).getByText(
            "Outcome unknown",
            { selector: ".lr-badge" },
          ),
        ).toBeTruthy();
      if (execution === "SUCCEEDED") {
        const region = within(screen.getByRole("region", { name: "Verification" }));
        expect(region.getByText("UNKNOWN", { selector: "code" })).toBeTruthy();
        expect(region.queryByText("VERIFIED", { selector: "code" })).toBeNull();
      }
    },
  );

  it("an unknown execution says a manual check is required", async () => {
    await receiptPage({ execution: "UNKNOWN" });
    expect(screen.getByText("The outcome is unknown: a manual check is required.")).toBeTruthy();
  });

  it("another client's receipt shows the API's 404 and nothing of that client", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_A);
    render(<ReceiptPage api={fake} id={ACTION_B1} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Not found\./);
    expect(document.body.innerHTML).not.toContain(HASH_B);
  });

  it("a delegated action's receipt (no workflow, generic target) shows the host and the URL as text", async () => {
    const orgs = twoOrgs();
    const delegated = orgs[0]?.actions[0];
    if (!delegated) throw new Error("fixture");
    Object.assign(delegated.status, { workflow_id: null, site_id: null, post_id: null });
    Object.assign(delegated, {
      target: { host: "api.example.com", url: "https://api.example.com/v1/orders" },
    });
    // Org B has a delegated action too; nothing of it may show on org A's receipt.
    const other = orgs[1]?.actions[0];
    if (!other) throw new Error("fixture");
    Object.assign(other.status, { workflow_id: null, site_id: null, post_id: null });
    Object.assign(other, { target: { host: "b.example.net", url: "https://b.example.net/x" } });
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    render(<ReceiptPage api={fake} id={ACTION_A1} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(document.body.textContent).not.toContain("b.example.net");
    expect([term("Workflow"), term("Target"), term("URL")]).toEqual([
      "none",
      "api.example.com",
      "https://api.example.com/v1/orders",
    ]);
    expect(screen.queryByText("Site", { selector: "dt" })).toBeNull();
    expect(document.querySelector("a[href^='https://api.example.com']")).toBeNull();
  });

  it("a generic target that names nothing says so", async () => {
    const orgs = twoOrgs();
    Object.assign(orgs[0]?.actions[0]?.status ?? {}, { site_id: null, post_id: null });
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    render(<ReceiptPage api={fake} id={ACTION_A1} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(term("Target")).toBe("not reported");
    expect(screen.queryByText("URL", { selector: "dt" })).toBeNull();
  });

  it("a target kind this page does not know is not described as a site and a post", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_A);
    const api = {
      getActionReceipt: async (id: string) => ({
        ...(await fake.getActionReceipt(id)),
        target: {
          kind: "http_request",
          host: "api.example.com",
        } as unknown as ActionReceipt["target"],
      }),
    };
    render(<ReceiptPage api={api} id={ACTION_A1} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(term("Target")).toBe('unknown target kind "http_request": not shown');
    expect(screen.queryByText("Site", { selector: "dt" })).toBeNull();
    expect(screen.queryByText("Post", { selector: "dt" })).toBeNull();
  });
});
