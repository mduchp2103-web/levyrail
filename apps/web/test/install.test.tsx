// Install spec §3.1, §5 items 2-4: the button creates a key once and puts the text on the clipboard,
// shows no secret on the page, keeps nothing in storage, counts every press, and without an MCP
// service address in the build offers no button at all.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { Install } from "../src/Install.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

const ENDPOINT = "https://mcp.example.com/mcp";
afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function setup(orgId = ORG_A, o: { copyFails?: boolean; maxKeys?: number } = {}) {
  const fake = createFakeAccountApi(twoAccounts(), { maxKeys: o.maxKeys ?? 5 });
  fake.signInAs(orgId);
  const creates: unknown[] = [];
  const copied: string[] = [];
  const api = {
    createApiKey: (body: Parameters<typeof fake.createApiKey>[0]) => {
      creates.push(body);
      return fake.createApiKey(body);
    },
  };
  const copy = (text: string) => {
    if (o.copyFails === true) return Promise.reject(new Error("denied"));
    copied.push(text);
    return Promise.resolve();
  };
  return { fake, creates, copied, api, copy };
}
const press = () => {
  fireEvent.click(screen.getByRole("button", { name: "Copy install prompt" }));
};
const KEY = /lr_(test|live)_[a-z0-9]{8}_[A-Za-z0-9_-]{20,}/;

describe("install page (docs/debut/install-spec.md §3.1)", () => {
  it("opens with the no-code path: the heading, then the button", () => {
    const { api, copy } = setup();
    render(<Install api={api} endpoint={ENDPOINT} copy={copy} />);
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading.textContent).toBe("Install in two minutes");
    const button = screen.getByRole("button", { name: "Copy install prompt" });
    expect(heading.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.body.textContent).toMatch(/revoke it on the API keys page/i);
    expect(document.body.textContent).toMatch(
      /only a prompt copied from your signed-in dashboard/i,
    );
    expect(document.body.textContent).toMatch(/counts toward the key limit/i);
  });

  it("one press: one agent key, the text on the clipboard, and the secret nowhere on the page or in storage", async () => {
    const { api, copy, creates, copied } = setup();
    render(<Install api={api} endpoint={ENDPOINT} copy={copy} />);
    press();
    await screen.findByText(/The install prompt is on your clipboard/);
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({ kind: "agent" });
    expect((creates[0] as { agent_name: string }).agent_name).toMatch(/^install-[0-9a-z-]+$/);
    expect(copied).toHaveLength(1);
    const text = copied[0] ?? "";
    expect(text).toContain(ENDPOINT);
    expect(text).toContain(`${window.location.origin}/`);
    const key = KEY.exec(text)?.[0] ?? "";
    expect(key).not.toBe("");
    expect(document.body.innerHTML).not.toContain(key);
    expect(JSON.stringify(Object.entries(window.localStorage))).not.toContain(key);
    expect(JSON.stringify(Object.entries(window.sessionStorage))).not.toContain(key);
    expect(window.location.href).not.toContain(key);
  });

  it("a second press makes a new key and says so; the first key is not reused", async () => {
    const { api, copy, creates, copied } = setup();
    render(<Install api={api} endpoint={ENDPOINT} copy={copy} />);
    press();
    await screen.findByText(/The install prompt is on your clipboard/);
    press();
    await waitFor(() => {
      expect(copied).toHaveLength(2);
    });
    expect(creates).toHaveLength(2);
    expect(KEY.exec(copied[0] ?? "")?.[0]).not.toBe(KEY.exec(copied[1] ?? "")?.[0]);
    expect(document.body.textContent).toMatch(/made a new key; the earlier one is still live/i);
  });

  it("the key limit is shown as such and nothing is copied", async () => {
    const { api, copy, copied } = setup(ORG_A, { maxKeys: 1 });
    render(<Install api={api} endpoint={ENDPOINT} copy={copy} />);
    press();
    await screen.findByText(/The install prompt is on your clipboard/);
    press();
    await screen.findByText(/maximum number of live keys/i);
    expect(copied).toHaveLength(1);
  });

  it("an answer that never came: the key may exist, and the page says to check the list", async () => {
    const { copy, copied } = setup();
    const api = { createApiKey: () => Promise.reject(new TypeError("network")) };
    render(<Install api={api} endpoint={ENDPOINT} copy={copy} />);
    press();
    await screen.findByText(/a key may have been created/i);
    expect(copied).toHaveLength(0);
  });

  it("another refusal is named by its code", async () => {
    const { copy } = setup();
    const api = {
      createApiKey: () =>
        Promise.reject(new ApiProblem({ title: "t", status: 403, code: "forbidden" })),
    };
    render(<Install api={api} endpoint={ENDPOINT} copy={copy} />);
    press();
    await screen.findByText(/not created \(forbidden\)/);
  });

  it("when the clipboard refuses, the text is shown once to copy by hand, in a read-only box", async () => {
    const { api, copy } = setup(ORG_A, { copyFails: true });
    render(<Install api={api} endpoint={ENDPOINT} copy={copy} />);
    press();
    const box = await screen.findByRole("textbox", { name: "Install prompt" });
    expect((box as HTMLTextAreaElement).readOnly).toBe(true);
    expect((box as HTMLTextAreaElement).value).toMatch(KEY);
    expect((box as HTMLTextAreaElement).value).toContain(ENDPOINT);
  });

  it("without an MCP service address there is no button, and the page says what is left", () => {
    const { api, copy } = setup();
    render(<Install api={api} endpoint={null} copy={copy} />);
    expect(screen.queryByRole("button", { name: "Copy install prompt" })).toBeNull();
    expect(document.body.textContent).toMatch(/not available yet/i);
    expect(screen.getByRole("link", { name: /get started/i }).getAttribute("href")).toBe("/start");
  });

  it("two tenants: org B's page never carries the key org A just made", async () => {
    const a = setup(ORG_A);
    render(<Install api={a.api} endpoint={ENDPOINT} copy={a.copy} />);
    press();
    await screen.findByText(/The install prompt is on your clipboard/);
    const keyA = KEY.exec(a.copied[0] ?? "")?.[0] ?? "";
    cleanup();
    const b = setup(ORG_B);
    render(<Install api={b.api} endpoint={ENDPOINT} copy={b.copy} />);
    expect(document.body.innerHTML).not.toContain(keyA);
    expect(b.creates).toHaveLength(0);
  });
});
