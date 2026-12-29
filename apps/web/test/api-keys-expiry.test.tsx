// F7-3 / ADR-005 §10 item 6: the keys page shows "expires in …" for a live trial key and "expired …"
// after it, and nothing for an ordinary key. Two workspaces: A's trial key never shows on B's page.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

async function withKeys(org: string) {
  const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 10 });
  fake.signInAs(org);
  const trial = await fake.createApiKey({ kind: "agent", agent_name: "install", trial: true });
  await fake.createApiKey({ kind: "agent", agent_name: "plain" });
  return { fake, expiresAt: Date.parse(trial.expires_at ?? "") };
}

describe("the keys page shows when a trial key stops working (ADR-005 §10)", () => {
  it.each([ORG_A, ORG_B])("workspace %s: live trial key says how long is left", async (org) => {
    const { fake, expiresAt } = await withKeys(org);
    render(<ApiKeys api={fake} now={() => new Date(expiresAt - 90 * 60_000)} />);
    await screen.findByText("expires in 1 h 30 min");
    expect(screen.queryByText(/^expired /)).toBeNull();
    // Only the trial key says anything: the ordinary key's row has the Revoke button alone.
    expect(screen.getAllByText(/^expires in /)).toHaveLength(1);
  });

  it("a trial key past its time says expired, with the time, and is still listed", async () => {
    const { fake, expiresAt } = await withKeys(ORG_A);
    render(<ApiKeys api={fake} now={() => new Date(expiresAt + 60_000)} />);
    await screen.findByText(/^expired \d{1,2} \w{3} 20\d\d, \d\d:\d\d UTC/);
    expect(screen.queryByText(/^expires in /)).toBeNull();
    expect(screen.getAllByRole("row")).toHaveLength(3); // header + both keys
    // The expired key has no Revoke button (it is not revoked; nothing is left to revoke); the
    // ordinary key keeps its own.
    expect(screen.getAllByRole("button", { name: "Revoke" })).toHaveLength(1);
  });

  it("the other workspace's page does not show it", async () => {
    // The same instance holds A's trial key; the page is B's.
    const { fake } = await withKeys(ORG_A);
    fake.signInAs(ORG_B);
    render(<ApiKeys api={fake} />);
    await screen.findByText("lr_test_bbbbbbbb…");
    expect(screen.queryByText(/expires in|^expired /)).toBeNull();
  });

  it("the fake follows the server: an expired trial key leaves room under the limit; trial is a boolean on an agent key", async () => {
    let at = Date.parse("2026-12-01T10:00:00Z");
    const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 1, now: () => new Date(at) });
    fake.signInAs(ORG_A);
    await fake.createApiKey({ kind: "agent", agent_name: "first", trial: true });
    await expect(fake.createApiKey({ kind: "agent", agent_name: "second" })).rejects.toMatchObject({
      problem: { status: 409 },
    });
    at += 25 * 3600_000;
    await expect(fake.createApiKey({ kind: "agent", agent_name: "second" })).resolves.toMatchObject(
      { kind: "agent" },
    );
    await expect(fake.createApiKey({ kind: "human", trial: true } as never)).rejects.toMatchObject({
      problem: { status: 400 },
    });
    await expect(
      fake.createApiKey({ kind: "agent", agent_name: "x", trial: "yes" } as never),
    ).rejects.toMatchObject({
      problem: { status: 400 },
    });
  });
});
