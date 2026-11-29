import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import type { DecisionRequest } from "../src/levyrail-api.js";
import { ACTION_A1, ACTION_A2, ACTION_B1, HASH_A, HASH_B, ORG_A, SITE_A } from "./fixtures.js";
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
    expect([term("Site"), term("Post"), term("Draft version")]).toEqual([SITE_A, "42", "7"]);
    expect(shownHash()).toBe(HASH_A);
    expect(screen.getByText(/Open <b>daily<\/b>/).textContent).toBe(CONTENT.content);
    expect(document.querySelector("article script, article b")).toBeNull();
    expect([term("Authorization"), term("Execution"), term("Verification")]).toEqual([
      "PENDING",
      "NOT_STARTED",
      "NOT_CHECKED",
    ]);
  });

  it("approve sends exactly the hash on the screen, once, then shows the stored outcome", async () => {
    const { api, sent } = setup();
    render(<ActionDetail api={api} id={ACTION_A1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve this version" }));
    await screen.findByText("Approved.");
    expect(sent).toEqual([{ decision: "approve", snapshot_hash: HASH_A }]);
    expect(term("Authorization")).toBe("AUTHORIZED");
    expect(term("Decision")).toMatch(/^approve by Anna at /);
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
    await screen.findByText("Rejected.");
    expect(sent).toEqual([{ decision: "reject", snapshot_hash: HASH_A }]);
    expect(term("Authorization")).toBe("REJECTED");
  });

  it("a snapshot changed after the page opened: the approval is refused, INVALIDATED is shown, nothing is resent", async () => {
    const { api, fake, sent } = setup();
    render(<ActionDetail api={api} id={ACTION_A1} />);
    const approve = await screen.findByRole("button", { name: "Approve this version" });
    fake.invalidate(ACTION_A1);
    fireEvent.click(approve);
    await screen.findByText(/your decision was not recorded/);
    expect(term("Authorization")).toBe("INVALIDATED");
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
    expect(term("Authorization")).toBe("AUTHORIZED");
    expect(screen.queryByText("Approved.")).toBeNull();
  });

  it("an action that is not pending offers no decision", async () => {
    const { api } = setup();
    render(<ActionDetail api={api} id={ACTION_A2} />);
    await screen.findByText("AUTHORIZED");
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
});
