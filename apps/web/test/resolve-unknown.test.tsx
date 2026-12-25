import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { createFakeApi, type FakeApi, type FakeOrg } from "../src/fake-api.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import { checkNote, createResolutionApi, NOTE_MAX, type ResolutionApi } from "../src/resolution.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const NOTE = "Checked the other system: no record of the call.";

/** Both tenants hold an UNKNOWN delegated action; A also holds a managed UNKNOWN one. */
const MANAGED_A = "00000000-0000-4000-8000-000000000a09";
function unknownOrgs(): FakeOrg[] {
  const orgs = twoOrgs();
  const make = (id: string, over: Record<string, unknown>) => ({
    status: {
      action_id: id,
      workflow_id: null,
      type: "http.request",
      site_id: null,
      post_id: null,
      status: { authorization: "AUTHORIZED", execution: "UNKNOWN", verification: "NOT_CHECKED" },
      snapshot_hash: id.slice(-4).repeat(16),
      expires_at: "2026-12-24T00:00:00Z",
      closed_at: null,
      execution_mode: "delegated",
      evidence_level: null,
      ...over,
    } as ActionStatus,
    content: { note: "agent call" },
    target: { host: "api.example.test" },
  });
  const [a, b] = orgs;
  if (a === undefined || b === undefined) throw new Error("fixtures");
  a.actions.splice(
    0,
    a.actions.length,
    make(ACTION_A1, {}),
    make(MANAGED_A, { execution_mode: "managed" }),
  );
  b.actions.splice(0, b.actions.length, make(ACTION_B1, {}));
  return orgs;
}
function setup(over: Partial<ResolutionApi> = {}, as = ORG_A) {
  const fake = createFakeApi(unknownOrgs());
  fake.signInAs(as);
  const sent: { id: string; resolution: string; note: string }[] = [];
  const api: FakeApi = {
    ...fake,
    resolveAction: (id, body) => {
      sent.push({ id, ...body });
      return fake.resolveAction(id, body);
    },
    ...over,
  };
  return { fake, api, sent };
}
const open = (api: Parameters<typeof ActionDetail>[0]["api"], id = ACTION_A1) =>
  render(<ActionDetail api={api} id={id} />);
const fill = async (choice: RegExp, note = NOTE) => {
  fireEvent.click(await screen.findByLabelText(choice));
  fireEvent.change(screen.getByLabelText(/Note/), { target: { value: note } });
};

describe("the settle form", () => {
  it("is offered for a delegated UNKNOWN only", async () => {
    const { api } = setup();
    open(api);
    await screen.findByRole("heading", { name: "Settle the unknown outcome" });
    cleanup();
    open(api, MANAGED_A); // managed: the form is not offered here
    await screen.findByText("Outcome unknown");
    expect(screen.queryByRole("form", { name: "Settle the unknown outcome" })).toBeNull();
    cleanup();
    const without = {
      getAction: (id: string) => api.getAction(id),
      getActionReceipt: (id: string) => api.getActionReceipt(id),
      decideApproval: (id: string, body: Parameters<FakeApi["decideApproval"]>[1]) =>
        api.decideApproval(id, body),
    };
    open(without); // a caller that cannot settle does not get the form
    await screen.findByText("Outcome unknown");
    expect(screen.queryByRole("form", { name: "Settle the unknown outcome" })).toBeNull();
  });

  it("needs a choice and a readable note before it lets the person review", async () => {
    const { api } = setup();
    open(api);
    const review = await screen.findByRole("button", { name: "Review" });
    expect(review).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByLabelText(/did NOT happen/));
    expect(review).toHaveProperty("disabled", true); // no note yet
    fireEvent.change(screen.getByLabelText(/Note/), { target: { value: "   ​  " } });
    expect(review).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toContain("note a person can read");
    fireEvent.change(screen.getByLabelText(/Note/), { target: { value: "x‮y" } });
    expect(review).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toContain("hide or reorder");
    fireEvent.change(screen.getByLabelText(/Note/), { target: { value: NOTE } });
    expect(review).toHaveProperty("disabled", false);
  });

  it("records the person's word: self-reported, never verified, cost left pending", async () => {
    const { api, sent } = setup();
    open(api);
    await fill(/did NOT happen/);
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Confirm resolution" });
    expect(dialog.textContent).toContain("self-reported, not verified");
    expect(sent).toHaveLength(0); // nothing leaves before the second step
    fireEvent.click(screen.getByRole("button", { name: "Confirm: record it" }));
    await screen.findByText(/Recorded: FAILED, self-reported/);
    expect(sent).toEqual([{ id: ACTION_A1, resolution: "confirmed_not_written", note: NOTE }]);
    expect(screen.getByText("Failed")).toBeTruthy(); // execution axis, from a fresh read
    expect(document.body.textContent).toMatch(/Evidence level.*self-reported/i);
    expect(document.body.textContent).not.toMatch(/\bverified\b/i);
    expect(screen.getByRole("status").textContent).toContain("cost stays pending");
    expect(screen.queryByRole("form", { name: "Settle the unknown outcome" })).toBeNull();
  });

  it("'it did happen' records SUCCEEDED, still self-reported", async () => {
    const { api, sent } = setup();
    open(api);
    await fill(/DID happen/);
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm: record it" }));
    await screen.findByText(/Recorded: SUCCEEDED, self-reported/);
    expect(sent[0]?.resolution).toBe("confirmed_executed");
    expect(document.body.textContent).not.toMatch(/\bverified\b/i);
  });

  it("going back from the confirmation sends nothing and keeps the text", async () => {
    const { api, sent } = setup();
    open(api);
    await fill(/did NOT happen/);
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    fireEvent.click(await screen.findByRole("button", { name: "Go back" }));
    expect((await screen.findByLabelText<HTMLTextAreaElement>(/Note/)).value).toBe(NOTE);
    expect(sent).toHaveLength(0);
  });

  it("sends one request however often Confirm is clicked", async () => {
    const { api, sent } = setup();
    open(api);
    await fill(/did NOT happen/);
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    const confirm = await screen.findByRole("button", { name: "Confirm: record it" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await screen.findByText(/Recorded/);
    expect(sent).toHaveLength(1);
  });

  it("a server refusal of the note keeps what the person typed", async () => {
    const { api } = setup({
      resolveAction: () =>
        Promise.reject(new ApiProblem({ status: 400, code: "validation_failed" })),
    });
    open(api);
    await fill(/did NOT happen/);
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm: record it" }));
    await screen.findByText(/nothing was recorded/);
    expect((await screen.findByLabelText<HTMLTextAreaElement>(/Note/)).value).toBe(NOTE);
  });

  it("a lost answer says it is unconfirmed and the same answer can be sent again", async () => {
    const real = setup();
    let lose = true;
    const api: FakeApi = {
      ...real.api,
      resolveAction: async (id, body) => {
        const answer = await real.fake.resolveAction(id, body); // it reached the server
        if (lose) {
          lose = false;
          throw new Error("network");
        }
        return answer;
      },
    };
    open(api);
    await fill(/did NOT happen/);
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm: record it" }));
    await screen.findByText(/could not be confirmed/);
    // The server already settled it, so the fresh read no longer offers the form.
    expect(screen.queryByRole("form", { name: "Settle the unknown outcome" })).toBeNull();
    expect(screen.getByText("Failed")).toBeTruthy();
  });

  it("settled the other way meanwhile: says so and shows the current state", async () => {
    const real = setup();
    const api: FakeApi = {
      ...real.api,
      resolveAction: async (id, body) => {
        await real.fake.resolveAction(id, { ...body, resolution: "confirmed_executed" });
        return real.fake.resolveAction(id, body); // the other answer: 409 not_unknown
      },
    };
    open(api);
    await fill(/did NOT happen/);
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm: record it" }));
    await screen.findByText(/settled the other way/);
    expect(screen.getByText("Succeeded")).toBeTruthy();
  });

  it("two tenants: B cannot see or settle A's action, and A's answer does not touch B's", async () => {
    const real = setup({}, ORG_B);
    open(real.api, ACTION_A1); // A's id under B's session: the generic 404
    await screen.findByText(/Not found/);
    expect(screen.queryByRole("form", { name: "Settle the unknown outcome" })).toBeNull();
    cleanup();
    real.fake.signInAs(ORG_A);
    open(real.api, ACTION_A1);
    await fill(/did NOT happen/);
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm: record it" }));
    await screen.findByText(/Recorded/);
    cleanup();
    real.fake.signInAs(ORG_B);
    open(real.api, ACTION_B1);
    await screen.findByRole("heading", { name: "Settle the unknown outcome" }); // B's still UNKNOWN
    await expect(
      real.fake.resolveAction(ACTION_A1, { resolution: "confirmed_not_written", note: NOTE }),
    ).rejects.toMatchObject({ problem: { status: 404 } });
  });
});

describe("checkNote (api-spec §4.7)", () => {
  it("normalises to NFC and LF, and accepts text with tab and line feed", () => {
    expect(checkNote("é\r\nok\tx")).toEqual({ ok: true, note: "é\nok\tx" });
  });
  it.each([
    ["nothing", ""],
    ["spaces and invisible characters", " ​⠀­ "],
    ["a combining mark alone", "́"],
    ["a control character", "ab\u0007c"],
    ["a bidi override", "ab‮c"],
    ["a bidi isolate", "ab⁦c"],
    ["a tag character", "ab\u{E0041}c"],
    ["an unpaired surrogate", "ab\ud800c"],
  ])("refuses %s", (_name, text) => {
    expect(checkNote(text).ok).toBe(false);
  });
  it("counts characters, not UTF-16 units, at the limit", () => {
    expect(checkNote("😀".repeat(NOTE_MAX)).ok).toBe(true);
    expect(checkNote("😀".repeat(NOTE_MAX + 1)).ok).toBe(false);
  });
  it("right-to-left text itself is fine", () => {
    expect(checkNote("שלום, בדקתי").ok).toBe(true);
  });
});

describe("createResolutionApi", () => {
  it("posts the body to the percent-encoded action path", async () => {
    const seen: unknown[][] = [];
    const client: ApiClient = {
      resetScope: () => undefined,
      request: (method, path, body) => {
        seen.push([method, path, body]);
        return Promise.resolve({
          action_id: "x",
          execution_status: "FAILED",
          evidence_level: "self_reported",
        } as never);
      },
    };
    await createResolutionApi(client).resolveAction("a/b", {
      resolution: "confirmed_not_written",
      note: NOTE,
    });
    expect(seen).toEqual([
      ["POST", "/v1/actions/a%2Fb/resolution", { resolution: "confirmed_not_written", note: NOTE }],
    ]);
  });
});
