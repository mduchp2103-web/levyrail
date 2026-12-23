// The daily action quota over HTTP against a running stack (C10, independent tester; api-spec
// §6.5, ADR-005 §2.10, hard rule 2). An action counts when it is created; a replay and a refused
// body cost nothing; over the limit propose answers 429 quota_exceeded with Retry-After and writes
// nothing; the quota belongs to the org, not to a key, and a second tenant is never touched.
//
// It needs a stack whose free limit is small (`LEVYRAIL_FREE_DAILY_ACTIONS` of 2 to 6) and the
// journey's usual E2E_BASE_URL and E2E_OUTBOX_SECRET; set E2E_SMALL_QUOTA=1 to run it. On a stack
// with the default limit it is skipped, so it never fires a hundred requests at a real stack.
import { describe, expect, it } from "vitest";
import { json } from "./client.js";
import { agentKey, outboxSecret, signUp, stack, target } from "./support.js";
import type { Session } from "./support.js";

const enabled = target !== null && outboxSecret !== "" && process.env.E2E_SMALL_QUOTA === "1";
const describeQuota = describe.skipIf(!enabled);
const run = Math.random().toString(36).slice(2, 10);

interface Usage {
  plan: string;
  day: string;
  actions: { limit: number; used: number; remaining: number; resets_at: string };
}

const proposal = (summary: string) => ({
  type: "http.request",
  payload: {
    method: "POST",
    url: "https://api.example.com/v1/notes",
    summary,
    verification: {
      check: "http_check",
      url: `https://e2e-${run}.unreadable.example/receipt`,
      expect: { status: 200 },
    },
  },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
});

/** The ids the agent key lists (spec §4.8; the key sees its own agent's actions, 25 a page). */
const listedIds = async (key: string): Promise<string[]> => {
  const r = await stack().request("/v1/actions?limit=25", { bearer: key });
  expect(r.status).toBe(200);
  return (json(r) as { data: { id?: string; action_id?: string }[] }).data.map(
    (a) => a.id ?? a.action_id ?? "",
  );
};

const usage = async (key: string): Promise<Usage> => {
  const r = await stack().request("/v1/usage", { bearer: key });
  expect(r.status).toBe(200);
  return json(r) as Usage;
};

interface Tenant {
  session: Session;
  key: string;
  key2: string;
}
const tenants: Partial<Record<"A" | "B", Tenant>> = {};
const need = (t: "A" | "B"): Tenant => {
  const v = tenants[t];
  if (v === undefined) throw new Error("an earlier step did not run");
  return v;
};
const created: string[] = [];

describeQuota("the daily action quota (api-spec §6.5)", () => {
  it("a fresh tenant has the whole quota: counts, today's UTC day, the next UTC midnight", async () => {
    for (const t of ["A", "B"] as const) {
      const session = await signUp(`e2e-q-${t.toLowerCase()}-${run}@example.com`);
      const key = await agentKey(session, "quota-agent");
      const key2 = await agentKey(session, "quota-agent-2");
      tenants[t] = { session, key, key2 };
      const u = await usage(key);
      expect(u.actions.used).toBe(0);
      expect(u.actions.limit).toBeGreaterThan(0);
      expect(
        u.actions.limit,
        "E2E_SMALL_QUOTA needs a stack with a small limit",
      ).toBeLessThanOrEqual(8);
      expect(u.actions.remaining).toBe(u.actions.limit);
      const resets = Date.parse(u.actions.resets_at);
      // the day shown is the UTC day that ends at `resets_at` (so a run over midnight cannot flake)
      expect(u.day).toBe(new Date(resets - 86_400_000).toISOString().slice(0, 10));
      expect(new Date(resets).toISOString().slice(11)).toBe("00:00:00.000Z");
      expect(resets).toBeGreaterThan(Date.now());
      expect(resets - Date.now()).toBeLessThanOrEqual(24 * 3_600_000 + 5_000);
    }
  });

  it("a refused body costs nothing", async () => {
    const a = need("A");
    const before = await usage(a.key);
    for (const body of [
      {},
      { type: "http.request" },
      { ...proposal("x"), org_id: a.session.org },
    ]) {
      const r = await stack().request("/v1/actions", {
        bearer: a.key,
        idempotencyKey: `e2e-q-${run}-bad-${JSON.stringify(body).length}`,
        body,
      });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
    }
    expect((await usage(a.key)).actions.used).toBe(before.actions.used);
  });

  it("each new action counts once, up to the limit; used and remaining always add up", async () => {
    const a = need("A");
    const { limit } = (await usage(a.key)).actions;
    for (let i = 0; i < limit; i++) {
      const r = await stack().request("/v1/actions", {
        bearer: a.key,
        idempotencyKey: `e2e-q-${run}-a-${String(i)}`,
        body: proposal(`quota ${String(i)}`),
      });
      expect(r.status, `action ${String(i)} of ${String(limit)}`).toBe(201);
      created.push((json(r) as { action_id: string }).action_id);
      const u = (await usage(a.key)).actions;
      expect(u.used).toBe(i + 1);
      expect(u.remaining).toBe(limit - i - 1);
      expect(u.used + u.remaining).toBe(limit);
    }
  });

  it("a replay of an earlier action, at the limit, answers the same action and costs nothing", async () => {
    const a = need("A");
    const r = await stack().request("/v1/actions", {
      bearer: a.key,
      idempotencyKey: `e2e-q-${run}-a-0`,
      body: proposal("quota 0"),
    });
    expect(r.status).toBeLessThan(300);
    expect((json(r) as { action_id: string }).action_id).toBe(created[0]);
    const u = (await usage(a.key)).actions;
    expect(u.used).toBe(u.limit);
    expect(u.remaining).toBe(0);
  });

  it("over the limit: 429 quota_exceeded with Retry-After to UTC midnight, and nothing is written", async () => {
    const a = need("A");
    const u = (await usage(a.key)).actions;
    const r = await stack().request("/v1/actions", {
      bearer: a.key,
      idempotencyKey: `e2e-q-${run}-over`,
      body: proposal("over the limit"),
    });
    expect(r.status).toBe(429);
    expect((json(r) as { code: string }).code).toBe("quota_exceeded");
    const wait = Number(r.headers.get("retry-after"));
    expect(Number.isInteger(wait)).toBe(true);
    expect(wait).toBeGreaterThan(0);
    expect(Math.abs(wait * 1000 - (Date.parse(u.resets_at) - Date.now()))).toBeLessThan(5_000);
    // nothing written: the count is the same, and the key made no action (a retry is still refused)
    expect((await usage(a.key)).actions.used).toBe(u.limit);
    const again = await stack().request("/v1/actions", {
      bearer: a.key,
      idempotencyKey: `e2e-q-${run}-over`,
      body: proposal("over the limit"),
    });
    expect(again.status).toBe(429);
    // and in the actions themselves, not only in the counter: the list holds exactly the actions
    // that were accepted, none for the refused key.
    const ids = await listedIds(a.key);
    expect(ids).toHaveLength(u.limit);
    expect(ids.slice().sort()).toEqual(created.slice().sort());
  });

  it("the quota is the org's, not the key's: another key of the same org is refused too", async () => {
    const a = need("A");
    const r = await stack().request("/v1/actions", {
      bearer: a.key2,
      idempotencyKey: `e2e-q-${run}-k2`,
      body: proposal("second key"),
    });
    expect(r.status).toBe(429);
    expect((await usage(a.key2)).actions.used).toBe((await usage(a.key)).actions.used);
  });

  it("another tenant is untouched: its own quota is whole, and it proposes", async () => {
    const b = need("B");
    const u = (await usage(b.key)).actions;
    expect(u.used).toBe(0);
    const r = await stack().request("/v1/actions", {
      bearer: b.key,
      idempotencyKey: `e2e-q-${run}-b-0`,
      body: proposal("tenant B"),
    });
    expect(r.status).toBe(201);
    expect((await usage(b.key)).actions.used).toBe(1);
    // and A's count did not move because B proposed
    expect((await usage(need("A").key)).actions.used).toBe(u.limit);
  });

  it("an idempotency key is the org's own: the same key text in another org is a new action there", async () => {
    // keys are scoped to the org: the same idempotency key text in B is a new action in B
    const b = need("B");
    const before = (await usage(b.key)).actions.used;
    const r = await stack().request("/v1/actions", {
      bearer: b.key,
      idempotencyKey: `e2e-q-${run}-a-0`,
      body: proposal("quota 0"),
    });
    expect(r.status).toBe(201);
    expect((json(r) as { action_id: string }).action_id).not.toBe(created[0]);
    expect((await usage(b.key)).actions.used).toBe(before + 1);
  });
});
