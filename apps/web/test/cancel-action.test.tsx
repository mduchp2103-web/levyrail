import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { ApiProblem } from "../src/api.js";
import { createFakeApi } from "../src/fake-api.js";
import type { FakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_A2, ACTION_B1, ORG_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** Org A signed in; every cancel the page sends is recorded before it reaches the fake. */
function setup(over: Partial<FakeApi> = {}) {
  const orgs = twoOrgs();
  // Content makes the pending action reviewable, so Approve and Reject are on the page.
  Object.assign(orgs[0]?.actions[0] ?? {}, { content: { title: "Winter opening hours" } });
  const fake = createFakeApi(orgs);
  fake.signInAs(ORG_A);
  const sent: string[] = [];
  const api: FakeApi = {
    ...fake,
    cancelAction: (id, reason) => {
      sent.push(id);
      return fake.cancelAction(id, reason);
    },
    ...over,
  };
  return { fake, sent, api };
}
/** The same action as the fake has it, with the execution axis forced in both answers. */
function withExecution(base: FakeApi, execution: "DISPATCHING" | "SUCCEEDED" | "QUEUED") {
  return {
    getAction: async (id: string) => {
      const s = await base.getAction(id);
      return { ...s, status: { ...s.status, execution } };
    },
    getActionReceipt: async (id: string) => {
      const r = await base.getActionReceipt(id);
      return { ...r, execution: { ...r.execution, status: execution } };
    },
  };
}
const cancelButton = () => screen.queryByRole("button", { name: "Cancel this action" });
const confirm = () => screen.queryByRole("button", { name: "Confirm: cancel" });
const term = (name: string) =>
  screen.getByText(name, { selector: "dt" }).nextElementSibling?.textContent;

describe("cancel from the action page (docs/lev-005/screen-cancel.md)", () => {
  it("is offered for a pending action and for an authorized one that is only queued", async () => {
    const { api } = setup();
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Pending");
    expect(cancelButton()).not.toBeNull();
    cleanup();
    // ACTION_A2 is AUTHORIZED and QUEUED in the fixtures.
    render(<ActionDetail api={api} id={ACTION_A2} />);
    await screen.findByText("Queued");
    expect(cancelButton()).not.toBeNull();
  });

  it("is not offered while loading, once dispatched or finished, or when the answers disagree", async () => {
    const { api, fake } = setup();
    const view = render(<ActionDetail api={api} id={ACTION_A2} />);
    expect(cancelButton()).toBeNull(); // loading
    await screen.findByText("Queued");
    view.unmount();
    for (const execution of ["DISPATCHING", "SUCCEEDED"] as const) {
      render(<ActionDetail api={{ ...api, ...withExecution(api, execution) }} id={ACTION_A2} />);
      await screen.findByText({ DISPATCHING: "Dispatching", SUCCEEDED: "Succeeded" }[execution]);
      expect(cancelButton()).toBeNull();
      cleanup();
    }
    // The status and the receipt name different executions: the page does not know which is true.
    const mixed = {
      ...api,
      getActionReceipt: async (id: string) => {
        const r = await fake.getActionReceipt(id);
        return { ...r, execution: { ...r.execution, status: "DISPATCHING" as const } };
      },
    };
    render(<ActionDetail api={mixed} id={ACTION_A2} />);
    await screen.findByText(/changed while it was loading/);
    expect(cancelButton()).toBeNull();
    cleanup();
    // A rejected action cannot be cancelled (api-spec §3.3).
    await fake.decideApproval(ACTION_A1, {
      decision: "reject",
      snapshot_hash: (await fake.getAction(ACTION_A1)).snapshot_hash,
    });
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Rejected");
    expect(cancelButton()).toBeNull();
  });

  it("the first click only asks; 'Keep the action' sends nothing; Approve and Reject wait", async () => {
    const { api, sent } = setup();
    render(<ActionDetail api={api} id={ACTION_A1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel this action" }));
    expect(sent).toEqual([]);
    expect(screen.getByRole("alertdialog", { name: "Confirm cancel" }).textContent).toContain(
      "Cancel this action? It will not run. This cannot be undone.",
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Approve this version" }).disabled,
    ).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Reject" }).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Keep the action" }));
    expect(confirm()).toBeNull();
    expect(sent).toEqual([]);
    expect(term("Authorization")).toBe("Pending");
  });

  it("a confirmed cancel sends one request for the action on screen, then reloads; a double click sends one", async () => {
    const { api, sent } = setup();
    render(<ActionDetail api={api} id={ACTION_A1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel this action" }));
    const yes = screen.getByRole("button", { name: "Confirm: cancel" });
    // Both clicks reach the handler before React re-renders: only the latch stops the second.
    act(() => {
      fireEvent.click(yes);
      fireEvent.click(yes);
    });
    await screen.findByText("Cancelled.");
    expect(sent).toEqual([ACTION_A1]);
    expect(term("Authorization")).toBe("Cancelled");
    expect(cancelButton()).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve this version" })).toBeNull();
  });

  it("too_late is said as such and the real state is shown", async () => {
    const { api, sent } = setup();
    // The action is dispatched between the page's read and the click.
    const racing = {
      ...api,
      cancelAction: (id: string) => {
        sent.push(id);
        return Promise.reject(new ApiProblem({ status: 409, code: "too_late" }));
      },
    };
    render(<ActionDetail api={racing} id={ACTION_A2} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel this action" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm: cancel" }));
    await screen.findByText(
      "Too late to cancel: the action already started or ended (too_late). Its current state is shown below.",
    );
    expect(sent).toEqual([ACTION_A2]);
    expect(term("Authorization")).toBe("Authorized");
  });

  it("a 404 for the cancel with the API's code: the reload is the API's 404 too, and says 'Not found'", async () => {
    const gone = () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" }));
    let loads = 0;
    const base = setup();
    const { api, sent } = setup({
      getAction: (id) => (sent.length > 0 ? gone() : base.api.getAction(id)),
      getActionReceipt: (id) => {
        loads += 1;
        return sent.length > 0 ? gone() : base.api.getActionReceipt(id);
      },
      cancelAction: (id) => {
        sent.push(id);
        return gone();
      },
    });
    render(<ActionDetail api={api} id={ACTION_A1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel this action" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm: cancel" }));
    await screen.findByText(/^Not found\./);
    expect(sent).toEqual([ACTION_A1]);
    expect(loads).toBe(2); // the page read again after the answer
    expect(cancelButton()).toBeNull();
  });

  it("an action that is already cancelled has no cancel", async () => {
    const { api, fake } = setup();
    await fake.cancelAction(ACTION_A1);
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Cancelled");
    expect(cancelButton()).toBeNull();
  });

  it.each([
    ["a 403 scope refusal", new ApiProblem({ status: 403, code: "forbidden_scope" })],
    ["a 409 not_pending", new ApiProblem({ status: 409, code: "not_pending" })],
  ])("%s: refused, and says it did not take effect", async (_, refusal) => {
    const { api } = setup({ cancelAction: () => Promise.reject(refusal) });
    render(<ActionDetail api={api} id={ACTION_A1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel this action" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm: cancel" }));
    await screen.findByText(
      `Cancel was refused (${refusal.problem.code}) and did not take effect.`,
    );
  });

  it.each([
    ["a network error", () => new TypeError("x")],
    ["a 500", () => new ApiProblem({ status: 500, code: "internal" })],
    ["a 503 proxy page", () => new ApiProblem({ status: 503, code: "unknown" })],
    ["a 4xx without a code", () => new ApiProblem({ status: 400, code: "unknown" })],
    ["a 200 that is not JSON", () => new ApiProblem({ status: 200, code: "invalid_response" })],
  ])("%s: not confirmed, never 'not cancelled', and nothing is sent twice", async (_, failure) => {
    const { api, sent } = setup({
      cancelAction: (id) => {
        sent.push(id);
        return Promise.reject(failure());
      },
    });
    render(<ActionDetail api={api} id={ACTION_A1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel this action" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm: cancel" }));
    await screen.findByText(
      "Your cancel could not be confirmed. The current state of the action is shown below.",
    );
    await waitFor(() => {
      expect(term("Authorization")).toBe("Pending");
    });
    expect(document.body.textContent).not.toMatch(
      /not cancelled|was not cancelled|did not take effect/i,
    );
    expect(sent).toHaveLength(1);
  });

  it("another org's action under this session is the API's 404: no cancel offered", async () => {
    const { api } = setup();
    render(<ActionDetail api={api} id={ACTION_B1} />);
    await screen.findByText(/^Not found\./);
    expect(cancelButton()).toBeNull();
  });
});
