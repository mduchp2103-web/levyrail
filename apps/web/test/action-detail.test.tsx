import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import type { ActionStatus, DecisionRequest } from "../src/levyrail-api.js";
import { ApiProblem } from "../src/api.js";
import {
  ACTION_A1,
  ACTION_A2,
  ACTION_B1,
  HASH_A,
  HASH_B,
  ORG_A,
  ORG_B,
  SITE_A,
} from "./fixtures.js";
import { SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const CONTENT = {
  title: "Winter opening hours",
  content: "Open <b>daily</b>\n<script>x()</script>",
};

/** Org A signed in; every decision the page sends is recorded before it reaches the fake. */
function setup(change: (api: FakeApi) => Partial<FakeApi> = () => ({})) {
  const orgs = twoOrgs();
  Object.assign(orgs[0]?.actions[0] ?? {}, { content: CONTENT, draftVersion: "7" });
  const fake = createFakeApi(orgs);
  fake.signInAs(ORG_A);
  const sent: DecisionRequest[] = [];
  const api: FakeApi = {
    ...fake,
    decideApproval: (id, body) => {
      sent.push(body);
      return fake.decideApproval(id, body);
    },
  };
  return { fake, sent, api: { ...api, ...change(api) } };
}
const shownHash = () => screen.getByTestId("snapshot-hash").textContent;
const button = (name: string) => screen.queryByRole("button", { name });
const term = (name: string) =>
  screen.getByText(name, { selector: "dt" }).nextElementSibling?.textContent;

describe("action detail and review (spec LEV-005 §3.1, §3.4)", () => {
  it("shows the exact snapshot: target, draft version, hash, and the content as text", async () => {
    const { api } = setup();
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Winter opening hours");
    expect([term("Site id"), term("Post"), term("Draft version")]).toEqual([SITE_A, "42", "7"]);
    expect(shownHash()).toBe(HASH_A);
    expect(screen.getByText(/Open <b>daily<\/b>/).textContent).toBe(CONTENT.content);
    expect(document.querySelector("article script, article b")).toBeNull();
    expect([term("Authorization"), term("Execution"), term("Verification")]).toEqual([
      "Pending",
      "Not run yet",
      "Not checked",
    ]);
  });

  it("approve sends exactly the hash on the screen, once, then shows the stored outcome", async () => {
    const { api, sent } = setup();
    render(<ActionDetail api={api} id={ACTION_A1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve this version" }));
    await screen.findByText("Approved.");
    expect(sent).toEqual([{ decision: "approve", snapshot_hash: HASH_A }]);
    expect(term("Authorization")).toBe("Authorized");
    expect(term("Decision")).toMatch(/^Approved by Anna, /);
    expect(button("Approve this version")).toBeNull();
    expect(button("Reject")).toBeNull();
  });

  it("offers no decision when the status and the receipt disagree on the snapshot hash", async () => {
    // The receipt (content + hash) and the status disagree: the action changed between the reads.
    const { api, sent } = setup((real) => ({
      getAction: async (id) => ({ ...(await real.getAction(id)), snapshot_hash: HASH_B }),
    }));
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText(/changed while it was loading/);
    expect(button("Approve this version")).toBeNull();
    expect(button("Reject")).toBeNull();
    expect(sent).toEqual([]);
  });

  it("reject sends the displayed hash and closes the review", async () => {
    const { api, sent } = setup();
    render(<ActionDetail api={api} id={ACTION_A1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm: reject" }));
    await screen.findByText("Rejected.");
    expect(sent).toEqual([{ decision: "reject", snapshot_hash: HASH_A }]);
    expect(term("Authorization")).toBe("Rejected");
  });

  it("a snapshot changed after the page opened: the approval is refused, INVALIDATED is shown, nothing is resent", async () => {
    const { api, fake, sent } = setup();
    render(<ActionDetail api={api} id={ACTION_A1} />);
    const approve = await screen.findByRole("button", { name: "Approve this version" });
    fake.invalidate(ACTION_A1);
    fireEvent.click(approve);
    await screen.findByText(/your decision was not recorded/);
    expect(term("Authorization")).toBe("Invalidated");
    expect(button("Approve this version")).toBeNull();
    expect(sent).toHaveLength(1);
    expect(screen.queryByText("Approved.")).toBeNull();
  });

  it("a decision whose answer is lost is not resent; the page shows what the server stored", async () => {
    const { api, sent } = setup((real) => ({
      decideApproval: async (id, body) => {
        await real.decideApproval(id, body);
        throw new TypeError("network");
      },
    }));
    render(<ActionDetail api={api} id={ACTION_A1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve this version" }));
    await screen.findByText(/could not be confirmed/);
    expect(sent).toHaveLength(1);
    expect(term("Authorization")).toBe("Authorized");
    expect(screen.queryByText("Approved.")).toBeNull();
  });

  it("an action that is not pending offers no decision", async () => {
    const { api } = setup();
    render(<ActionDetail api={api} id={ACTION_A2} />);
    await screen.findByText("Authorized");
    expect(button("Approve this version")).toBeNull();
    expect(button("Reject")).toBeNull();
  });

  it("a direct link to another client's action shows the API's 404, like an unknown id", async () => {
    const texts: (string | null)[] = [];
    for (const id of [ACTION_B1, "00000000-0000-4000-8000-00000000dead"]) {
      const { api } = setup();
      render(<ActionDetail api={api} id={id} />);
      texts.push((await screen.findByRole("alert")).textContent);
      expect(document.body.innerHTML).not.toContain(SITE_B);
      expect(document.body.innerHTML).not.toContain(HASH_B);
      cleanup();
    }
    expect(texts[0]).toMatch(/^Not found\./);
    expect(texts[1]).toBe(texts[0]);
  });

  it("a failed load can be retried", async () => {
    let fail = true;
    const { api } = setup((real) => ({
      getAction: (id) => (fail ? Promise.reject(new TypeError("network")) : real.getAction(id)),
    }));
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText(/Could not load the action/);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Winter opening hours");
  });

  it("two clicks, or approve then reject at once, send one decision (independent review)", async () => {
    for (const second of ["Approve this version", "Reject"]) {
      const { api, sent } = setup();
      render(<ActionDetail api={api} id={ACTION_A1} />);
      const first = await screen.findByRole("button", { name: "Approve this version" });
      const other = screen.getByRole("button", { name: second });
      fireEvent.click(first);
      fireEvent.click(other);
      await screen.findByText("Approved.");
      expect(sent).toEqual([{ decision: "approve", snapshot_hash: HASH_A }]);
      cleanup();
    }
  });

  it("a refusal that is definite says refused, not 'could not be confirmed'", async () => {
    const { api } = setup(() => ({
      decideApproval: () =>
        Promise.reject(new ApiProblem({ status: 403, code: "forbidden_scope" })),
    }));
    render(<ActionDetail api={api} id={ACTION_A1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve this version" }));
    await screen.findByText("Your decision was refused (forbidden_scope) and was not recorded.");
    expect(term("Authorization")).toBe("Pending");
  });

  it("an answer to an earlier load that arrives late does not replace the newer one", async () => {
    const late: (() => void)[] = [];
    const held = <T,>(answer: Promise<T>) =>
      new Promise<T>((resolve) =>
        late.push(() => {
          resolve(answer);
        }),
      );
    const { api } = setup((real) => ({
      getAction: (id) => (id === ACTION_A1 ? held(real.getAction(id)) : real.getAction(id)),
      getActionReceipt: (id) =>
        id === ACTION_A1 ? held(real.getActionReceipt(id)) : real.getActionReceipt(id),
    }));
    const view = render(<ActionDetail api={api} id={ACTION_A1} />);
    view.rerender(<ActionDetail api={api} id={ACTION_A2} />);
    await screen.findByText("Authorized");
    for (const deliver of late) deliver();
    await new Promise((r) => setTimeout(r, 0));
    expect(term("Authorization")).toBe("Authorized");
    expect(screen.queryByText("Winter opening hours")).toBeNull();
  });

  it("a pending action without content offers no decision", async () => {
    const { api } = setup();
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Winter opening hours");
    cleanup();
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_B);
    render(<ActionDetail api={fake} id={ACTION_B1} />);
    await screen.findByText(/no content to review/);
    expect(button("Approve this version")).toBeNull();
    expect(button("Reject")).toBeNull();
  });

  it("execution mode and evidence level of the status are shown; absent ones read 'not reported'", async () => {
    const { api } = setup();
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Winter opening hours");
    expect([term("Execution mode"), term("Evidence level")]).toEqual([
      "not reported",
      "not reported",
    ]);
  });

  const passing = {
    result_id: "00000000-0000-4000-8000-0000000000e1",
    check: "rest_readback" as const,
    result: "pass" as const,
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
  };
  const failing = {
    ...passing,
    result_id: "00000000-0000-4000-8000-0000000000e2",
    result: "fail" as const,
  };
  const claimed = /^Claimed, but .* treat as unconfirmed$/;

  it.each([
    [
      "self_reported",
      "SUCCEEDED",
      "NOT_CHECKED",
      [],
      "Self-reported by the customer: not checked by Levyrail",
    ],
    ["verified", "SUCCEEDED", "VERIFIED", [passing], /^Verified: /],
    // The receipt of the same load carries no evidence: the receipt page would say UNKNOWN.
    ["verified", "SUCCEEDED", "VERIFIED", [], claimed],
    ["verified", "SUCCEEDED", "VERIFIED", [passing, failing], claimed],
    // A result that says "pass" but carries no evidence is not stored evidence (hard rule 6).
    [
      "verified",
      "SUCCEEDED",
      "VERIFIED",
      [{ ...passing, evidence: null as unknown as typeof passing.evidence }],
      claimed,
    ],
    ["verified", "UNKNOWN", "VERIFIED", [passing], claimed],
    ["verified", "SUCCEEDED", "NOT_CHECKED", [passing], claimed],
    [null, "NOT_STARTED", "NOT_CHECKED", [], "None yet"],
  ])(
    "evidence level %j with execution %s, verification %s and %j as evidence",
    async (level, execution, verification, results, text) => {
      const { api } = setup((real) => ({
        getAction: async (id) => {
          const s = await real.getAction(id);
          return {
            ...s,
            execution_mode: "delegated",
            evidence_level: level as ActionStatus["evidence_level"],
            status: {
              ...s.status,
              execution: execution as ActionStatus["status"]["execution"],
              verification: verification as ActionStatus["status"]["verification"],
            },
          };
        },
        getActionReceipt: async (id) => {
          const r = await real.getActionReceipt(id);
          return { ...r, verification: { ...r.verification, results } };
        },
      }));
      render(<ActionDetail api={api} id={ACTION_A1} />);
      await screen.findByText("Winter opening hours");
      expect(term("Execution mode")).toBe("delegated");
      const shown = term("Evidence level") ?? "";
      if (typeof text === "string") expect(shown).toBe(text);
      else expect(shown).toMatch(text);
    },
  );

  it("a delegated action shows its generic target instead of site and post, and can be approved", async () => {
    const orgs = twoOrgs();
    const delegated = orgs[0]?.actions[0];
    if (!delegated) throw new Error("fixture");
    Object.assign(delegated.status, {
      workflow_id: null,
      site_id: null,
      post_id: null,
      execution_mode: "delegated",
    });
    Object.assign(delegated, {
      content: { summary: "Create order 1234" },
      target: { host: "api.example.com" },
    });
    // Org B has a delegated action too; nothing of it may show on org A's page.
    const other = orgs[1]?.actions[0];
    if (!other) throw new Error("fixture");
    Object.assign(other.status, { workflow_id: null, site_id: null, post_id: null });
    Object.assign(other, { content: { summary: "B only" }, target: { host: "b.example.net" } });
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    render(<ActionDetail api={fake} id={ACTION_A1} />);
    await screen.findByText("Create order 1234");
    expect(document.body.textContent).not.toMatch(/b\.example\.net|B only/);
    expect(term("Target")).toBe("api.example.com");
    expect(screen.queryByText("Site", { selector: "dt" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Approve this version" }));
    await screen.findByText("Approved.");
    expect([term("Authorization"), term("Execution")]).toEqual(["Authorized", "Not run yet"]);
  });

  it("a pending action whose target kind this page does not know offers no decision", async () => {
    const { api, sent } = setup((real) => ({
      getActionReceipt: async (id) => ({
        ...(await real.getActionReceipt(id)),
        target: { kind: "http_request", host: "api.example.com" } as unknown as Awaited<
          ReturnType<FakeApi["getActionReceipt"]>
        >["target"],
      }),
    }));
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Winter opening hours");
    expect(term("Target")).toBe('unknown target kind "http_request": not shown');
    expect(screen.queryByText("Site", { selector: "dt" })).toBeNull();
    expect(button("Approve this version")).toBeNull();
    expect(button("Reject")).toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(/target .* cannot be shown/);
    expect(sent).toEqual([]);
  });

  // Hard rule 6: the Verification row says VERIFIED only when the receipt of the same load carries
  // passing evidence; otherwise it reads as the receipt page reads it (independent review).
  it.each([
    ["VERIFIED", [passing], "Verified"],
    ["VERIFIED", [], /^Outcome unknown \(.*does not carry passing evidence/],
    ["VERIFIED", [passing, failing], /^Outcome unknown \(.*does not carry passing evidence/],
    ["NOT_CHECKED", [], "Not checked"],
  ])("the Verification row with %s and %j as evidence", async (verification, results, text) => {
    const { api } = setup((real) => ({
      getAction: async (id) => {
        const s = await real.getAction(id);
        return {
          ...s,
          status: {
            ...s.status,
            execution: "SUCCEEDED",
            verification: verification as ActionStatus["status"]["verification"],
          },
        };
      },
      getActionReceipt: async (id) => {
        const r = await real.getActionReceipt(id);
        return { ...r, verification: { ...r.verification, results } };
      },
    }));
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Winter opening hours");
    const shown = term("Verification") ?? "";
    if (typeof text === "string") expect(shown).toBe(text);
    else expect(shown).toMatch(text);
    // Rule 6 by the tone, not the word: only evidence-backed VERIFIED is in the success tone.
    expect(
      screen
        .getByText("Verification", { selector: "dt" })
        .nextElementSibling?.querySelector(".lr-badge--success") !== null,
    ).toBe(text === "Verified");
  });
});
