import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ORG_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

function fakeWith(change: (r: ActionReceipt) => ActionReceipt) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(ORG_A);
  return { getActionReceipt: async (id: string) => change(await fake.getActionReceipt(id)) };
}
const region = (name: string) => within(screen.getByRole("region", { name }));
const show = (api: Parameters<typeof ReceiptPage>[0]["api"]) =>
  render(<ReceiptPage api={api} id={ACTION_A1} />);

describe("receipt page: states and the parts that are easy to leave out", () => {
  it("a 404 says the receipt does not exist or is not visible, without telling which", async () => {
    show({
      getActionReceipt: () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Not found. The receipt does not exist or is not visible to you. Back to approvals",
    );
  });

  it.each([
    ["a network error", () => new TypeError("x")],
    ["a 500", () => new ApiProblem({ status: 500, code: "internal" })],
    ["a 503", () => new ApiProblem({ status: 503, code: "service_unavailable" })],
    ["a 403", () => new ApiProblem({ status: 403, code: "forbidden_scope" })],
  ])("%s is not 'not found': it offers a retry, and the retry asks again", async (_, failure) => {
    let calls = 0;
    const real = fakeWith((r) => r);
    show({
      getActionReceipt: (id) => {
        calls += 1;
        return calls === 1 ? Promise.reject(failure()) : real.getActionReceipt(id);
      },
    });
    await screen.findByText(/Could not load the receipt/);
    expect(screen.queryByText(/Not found/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("region", { name: "Execution" });
    expect(calls).toBe(2);
  });

  it("an outcome that is unknown says a manual check or a read-only check is needed, and nothing is verified", async () => {
    show(
      fakeWith((r) => ({
        ...r,
        evidence_level: null,
        execution: {
          ...r.execution,
          status: "UNKNOWN",
          manual_check_required: true,
          reconciliation_pending: true,
        },
      })),
    );
    await screen.findByRole("region", { name: "Execution" });
    expect(document.body.textContent).not.toMatch(/Verified/);
    const execution = region("Execution");
    execution.getByText("The outcome is unknown: a manual check is required.");
    execution.getByText("The outcome is unknown: a read-only check is pending.");
  });

  it("an attempt without an outcome is shown as having none, never as a success", async () => {
    show(
      fakeWith((r) => ({
        ...r,
        execution: {
          ...r.execution,
          attempts: [{ attempt_no: 1, started_at: "2026-12-01T00:00:00Z", outcome: null }],
        },
      })),
    );
    await screen.findByRole("region", { name: "Execution" });
    expect(region("Execution").getByText(/^Attempt 1 at 2026-12-01T00:00:00Z: /).textContent).toBe(
      "Attempt 1 at 2026-12-01T00:00:00Z: no outcome recorded",
    );
  });

  it("every event is listed in order with its reason when it has one", async () => {
    show(
      fakeWith((r) => ({
        ...r,
        events: [
          {
            seq: 1,
            occurred_at: "2026-12-01T00:00:00Z",
            axis: "authorization",
            from: "PENDING",
            to: "AUTHORIZED",
            actor: { kind: "user", id: null },
            source: "approval",
            reason: null,
          },
          {
            seq: 2,
            occurred_at: "2026-12-01T00:00:05Z",
            axis: "execution",
            from: "QUEUED",
            to: "UNKNOWN",
            actor: { kind: "system", id: null },
            source: "worker",
            reason: "token_revoked",
          },
        ],
      })),
    );
    await screen.findByRole("region", { name: "Execution" });
    const items = region("Events")
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    expect(items).toEqual([
      "2026-12-01T00:00:00Z · authorization: PENDING → AUTHORIZED · user · approval",
      "2026-12-01T00:00:05Z · execution: QUEUED → UNKNOWN · system · worker · token_revoked",
    ]);
  });
});
