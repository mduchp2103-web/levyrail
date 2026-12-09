// ADR-014 §2.1 and the C2 route of #1138: an agent key may be made a sandbox key, and the key
// list labels it in text. Two workspaces (A and B) on one fake; B's list must not change.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi, type FakeAccountApi } from "../src/fake-account.js";
import type { NewApiKey } from "../src/planned-account.js";
import { KEY_B, twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

function setup() {
  const fake = createFakeAccountApi(twoAccounts());
  fake.signInAs(ORG_A);
  const creates: unknown[] = [];
  const api: FakeAccountApi = {
    ...fake,
    createApiKey: (body) => {
      creates.push(body);
      return fake.createApiKey(body);
    },
  };
  return { fake, api, creates };
}
const rows = () => screen.getAllByRole("row").slice(1);
/** The Kind cell of a row, as a screen reader reads it. */
const kindOf = (row: HTMLElement) => within(row).getAllByRole("cell")[1]?.textContent;

async function createAgent(name: string, sandbox: boolean) {
  fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: name } });
  const box = screen.getByRole("checkbox", { name: "Sandbox key" });
  if ((box as HTMLInputElement).checked !== sandbox) fireEvent.click(box);
  fireEvent.click(screen.getByRole("button", { name: "Create key" }));
  return screen.findByTestId("new-key");
}

describe("sandbox keys in the web (ADR-014 §2.1)", () => {
  it("sends sandbox: true only when the box is ticked, and labels the sandbox key only", async () => {
    const { api, creates } = setup();
    render(<ApiKeys api={api} />);
    await screen.findByText("No keys yet.");
    expect(screen.getByRole("checkbox", { name: "Sandbox key" })).toHaveProperty("checked", false);

    await createAgent("trial", true);
    expect(screen.getByRole("status").textContent).toContain("This is a sandbox key.");
    fireEvent.click(screen.getByRole("button", { name: "I have copied it" }));
    await createAgent("real", false);
    expect(screen.getByRole("status").textContent).not.toContain("sandbox");

    expect(creates).toEqual([
      { kind: "agent", agent_name: "trial", sandbox: true },
      { kind: "agent", agent_name: "real" },
    ]);
    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
    const [trial, real] = rows();
    expect(trial?.textContent).toContain("trial");
    expect(kindOf(trial as HTMLElement)).toBe("agent · SANDBOX");
    expect(real?.textContent).toContain("real");
    expect(kindOf(real as HTMLElement)).toBe("agent");
  });

  it("the box is for agent keys only: a person's key is sent without it", async () => {
    const { api, creates } = setup();
    render(<ApiKeys api={api} />);
    await screen.findByText("No keys yet.");
    fireEvent.click(screen.getByRole("checkbox", { name: "Sandbox key" }));
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "human" } });
    expect(screen.queryByRole("checkbox", { name: "Sandbox key" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    await screen.findByTestId("new-key");
    expect(creates).toEqual([{ kind: "human" }]);
    expect(document.body.textContent).not.toContain("SANDBOX");
  });

  it("the other workspace's list is unaffected", async () => {
    const { api, fake } = setup();
    render(<ApiKeys api={api} />);
    await screen.findByText("No keys yet.");
    await createAgent("trial", true);
    cleanup();
    fake.signInAs(ORG_B);
    render(<ApiKeys api={api} />);
    await screen.findByText("lr_test_bbbbbbbb…");
    expect(rows()).toHaveLength(1);
    expect(kindOf(rows()[0] as HTMLElement)).toBe("agent");
    expect(document.body.textContent).not.toContain("SANDBOX");
    expect((await fake.listApiKeys()).data.map((k) => [k.id, k.sandbox === true])).toEqual([
      [KEY_B, false],
    ]);
    // And A's own list holds the sandbox key.
    fake.signInAs(ORG_A);
    expect((await fake.listApiKeys()).data.map((k) => [k.agent_name, k.sandbox])).toEqual([
      ["trial", true],
    ]);
  });

  it("the fake refuses the flag on a person's key, and anything but true, as the route does", async () => {
    const { fake } = setup();
    const refused = { problem: { status: 400, code: "validation_failed" } };
    for (const body of [
      { kind: "human", sandbox: true },
      { kind: "human", sandbox: false },
      { kind: "agent", agent_name: "x1", sandbox: false },
      { kind: "agent", agent_name: "x2", sandbox: "true" },
      { kind: "agent", agent_name: "x3", sandbox: null },
    ])
      await expect(fake.createApiKey(body as unknown as NewApiKey)).rejects.toMatchObject(refused);
    expect((await fake.listApiKeys()).data).toEqual([]);
    // A plain agent key is listed as a real key (sandbox false), like the server's list.
    const made = await fake.createApiKey({ kind: "agent", agent_name: "real" });
    expect(made.sandbox).toBe(false);
  });

  it("the box is unticked again after switching to a person's key and back", async () => {
    const { api } = setup();
    render(<ApiKeys api={api} />);
    await screen.findByText("No keys yet.");
    fireEvent.click(screen.getByRole("checkbox", { name: "Sandbox key" }));
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "human" } });
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "agent" } });
    expect(screen.getByRole("checkbox", { name: "Sandbox key" })).toHaveProperty("checked", false);
  });

  it("the box is unticked again after a sandbox key is made and its secret dismissed", async () => {
    const { api } = setup();
    render(<ApiKeys api={api} />);
    await screen.findByText("No keys yet.");
    await createAgent("trial", true);
    fireEvent.click(screen.getByRole("button", { name: "I have copied it" }));
    expect(screen.getByRole("checkbox", { name: "Sandbox key" })).toHaveProperty("checked", false);
  });

  it("the fake treats sandbox: undefined as absent, and lists seeded agent keys as real", async () => {
    const { fake } = setup();
    const made = await fake.createApiKey({
      kind: "agent",
      agent_name: "u",
      sandbox: undefined,
    } as unknown as NewApiKey);
    expect(made.sandbox).toBe(false);
    const person = await fake.createApiKey({
      kind: "human",
      sandbox: undefined,
    } as unknown as NewApiKey);
    expect(person.kind).toBe("human");
    fake.signInAs(ORG_B);
    expect((await fake.listApiKeys()).data.map((k) => [k.id, k.sandbox])).toEqual([[KEY_B, false]]);
  });
});
