// The trial agent key of the install prompt over HTTP, against a running stack and two tenants
// (ADR-005 §10, hard rule 2): `trial: true` makes an agent key that the server gives a 24-hour life,
// the client chooses nothing about the time, an ordinary key and a human key have no expiry, a bad
// request makes no key, and one org's keys never show in another's list.
//
// Runs only with E2E_BASE_URL, E2E_OUTBOX_SECRET and E2E_TRIAL_KEY=1; otherwise it is skipped. It
// is RED against a stack that does not have the trial key yet (`trial: true` is a 400 there), so
// the flag is switched on in the run that checks the feature. The expiry itself (a key works at
// 23 h 59 min and answers 401 at 24 h) needs a controlled clock and is a database-level case, not
// this file's. One run makes 2 sign-ups and about 8 keys per org (the free tier allows 10: a run
// that finds fewer slots left says so rather than failing on the count).
import { describe, expect, it } from "vitest";
import { json } from "./client.js";
import { outboxSecret, signUp, stack, target } from "./support.js";
import type { Session } from "./support.js";

const enabled = target !== null && outboxSecret !== "" && process.env.E2E_TRIAL_KEY === "1";
const describeTrial = describe.skipIf(!enabled);

const run = Math.random().toString(36).slice(2, 10);
const KEYS = "/v1/api-keys";
const DAY_MS = 24 * 3600 * 1000;

interface KeyRow {
  readonly id: string;
  readonly kind?: string;
  readonly expires_at?: string | null;
}
const t: { a?: Session; b?: Session; trialId?: string; trialKey?: string; bKeys: string[] } = {
  bKeys: [],
};
const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("an earlier step did not run");
  return v;
};
const list = async (session: Session): Promise<KeyRow[]> => {
  const r = await stack().request(KEYS, { session });
  expect(r.status, r.text).toBe(200);
  return (json(r) as { data: KeyRow[] }).data;
};
const create = (session: Session, body: Record<string, unknown>) =>
  stack().request(KEYS, { session, body });

describeTrial("the trial agent key, two tenants", () => {
  it("A and B sign in; each has one ordinary agent key and B lists its own", async () => {
    t.a = await signUp(`e2e-trial-a-${run}@example.com`);
    t.b = await signUp(`e2e-trial-b-${run}@example.com`);
    const b = await create(t.b, { kind: "agent", agent_name: "b-ordinary" });
    expect(b.status, b.text).toBe(201);
    t.bKeys = (await list(t.b)).map((k) => k.id);
    expect(t.bKeys.length).toBeGreaterThan(0);
  }, 60_000);

  it("a bad trial request is a 400 validation_failed and makes no key", async () => {
    const a = need(t.a);
    const before = (await list(a)).length;
    const bad: Record<string, unknown>[] = [
      { kind: "human", trial: true }, // a person's key is never a trial key
      { kind: "agent", agent_name: "bad-1", trial: "yes" },
      { kind: "agent", agent_name: "bad-2", trial: 1 },
      { kind: "agent", agent_name: "bad-3", trial: null },
      { kind: "agent", agent_name: "bad-4", trial: ["true"] },
      // The client chooses nothing about the time: the body has no such field.
      { kind: "agent", agent_name: "bad-5", trial: true, expires_at: "2099-01-01T00:00:00.000Z" },
      { kind: "agent", agent_name: "bad-6", trial: true, ttl_seconds: 999999 },
      { kind: "agent", agent_name: "bad-7", expires_at: "2099-01-01T00:00:00.000Z" },
    ];
    for (const body of bad) {
      const r = await create(a, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect((json(r) as { code: string }).code).toBe("validation_failed");
    }
    expect((await list(a)).length, "no key was made").toBe(before);
  }, 60_000);

  it("`trial: true` with an agent key answers 201 with an expiry 24 hours ahead, set by the server", async () => {
    const a = need(t.a);
    const asked = Date.now();
    const r = await create(a, { kind: "agent", agent_name: "install-prompt", trial: true });
    expect(r.status, r.text).toBe(201);
    const key = json(r) as { id: string; key: string; expires_at?: string | null };
    expect(typeof key.expires_at, "the answer carries expires_at").toBe("string");
    const lifetime = Date.parse(key.expires_at ?? "") - asked;
    // The server's clock, not ours: within ten minutes of a day either way.
    expect(Math.abs(lifetime - DAY_MS)).toBeLessThan(10 * 60 * 1000);
    t.trialId = key.id;
    t.trialKey = key.key;
    // It works now, with the powers of an agent key.
    const budget = await stack().request("/v1/budget", { bearer: key.key });
    expect(budget.status, budget.text).toBe(200);
  }, 60_000);

  it("an ordinary agent key, `trial: false` and a human key have no expiry; the list shows it and no secret", async () => {
    const a = need(t.a);
    const plain = await create(a, { kind: "agent", agent_name: "plain" });
    const off = await create(a, { kind: "agent", agent_name: "trial-off", trial: false });
    const human = await create(a, { kind: "human" });
    for (const r of [plain, off, human]) expect(r.status, r.text).toBe(201);
    for (const r of [plain, off, human])
      expect((json(r) as { expires_at?: unknown }).expires_at, "expires_at is null").toBeNull();
    const rows = await list(a);
    const byId = new Map(rows.map((k) => [k.id, k]));
    for (const r of [plain, off, human])
      expect(byId.get((json(r) as { id: string }).id)?.expires_at).toBeNull();
    expect(typeof byId.get(need(t.trialId))?.expires_at).toBe("string");
    const raw = await stack().request(KEYS, { session: a });
    expect(raw.text.includes(need(t.trialKey).slice(8)), "no secret in the list").toBe(false);
    expect(/"(key|secret_hash|hash)"\s*:/.test(raw.text)).toBe(false);
  }, 60_000);

  it("B's list and B's keys are untouched by A's trial key", async () => {
    const b = need(t.b);
    const rows = await list(b);
    expect(rows.map((k) => k.id).sort()).toEqual([...t.bKeys].sort());
    expect(rows.map((k) => k.id)).not.toContain(need(t.trialId));
    // B's session cannot revoke A's key: the same generic answer as an id nobody has.
    const revoke = await stack().request(`${KEYS}/${need(t.trialId)}/revoke`, {
      session: b,
      body: {},
    });
    expect([403, 404]).toContain(revoke.status);
    // And A's trial key still works afterwards.
    const budget = await stack().request("/v1/budget", { bearer: need(t.trialKey) });
    expect(budget.status).toBe(200);
  }, 60_000);

  it("a trial key is revoked early like any key, and then it is refused", async () => {
    const a = need(t.a);
    const revoke = await stack().request(`${KEYS}/${need(t.trialId)}/revoke`, {
      session: a,
      body: {},
    });
    expect([200, 204], revoke.text).toContain(revoke.status);
    const after = await stack().request("/v1/budget", { bearer: need(t.trialKey) });
    expect(after.status).toBe(401);
  }, 60_000);
});
