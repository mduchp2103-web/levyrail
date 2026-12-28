// W2-2 (round 6 W2, medium), the payload side: a U+0000 anywhere in a delegated payload, in a value
// or a key, is `422 invalid_payload` and writes nothing (ADR-006 §2.8: every string and key valid
// Unicode without U+0000). Before, PostgreSQL refused it at the snapshot insert (`22P05`) and the
// route answered a `500` marked retryable. A lone surrogate was already refused; it stays so.
// PGlite, all migrations. Tenants A and B, each with its own budget.
import { actions, actionSnapshots, budgets, costReservations } from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const NUL = String.fromCharCode(0);
const propose = async (o: Org, idem: string, type: string, payload: unknown) =>
  call(
    t.app,
    "POST",
    "/v1/actions",
    await t.agentKey(o),
    {
      type,
      payload,
      estimate: { amount_micros: "250000", currency: "USD" },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    },
    idem,
  );
const written = async (o: Org) => [
  (await t.db.select().from(actions).where(eq(actions.orgId, o.org))).length,
  (await t.db.select().from(actionSnapshots).where(eq(actionSnapshots.orgId, o.org))).length,
  (await t.db.select().from(costReservations).where(eq(costReservations.orgId, o.org))).length,
];

describe("W2-2: a U+0000 in a delegated payload", () => {
  it("in a value, in a key, nested, or in an http.request field: 422 invalid_payload, not retryable, nothing written", async () => {
    const cases: [string, string, unknown][] = [
      ["value", "custom.send_note", { to: "ops", text: `hi${NUL}` }],
      ["key", "custom.send_note", { [`te${NUL}xt`]: "hi" }],
      ["nested", "custom.send_note", { a: [{ b: `x${NUL}y` }] }],
      ["lone surrogate", "custom.send_note", { text: "a\uD800b" }],
      [
        "http.request summary",
        "http.request",
        { method: "POST", url: "https://api.example.com/orders", summary: `Create${NUL}order` },
      ],
    ];
    for (const o of [t.A, t.B]) {
      await t.db
        .insert(budgets)
        .values({ orgId: o.org, currency: "USD", limitMicros: 10_000_000n });
      let n = 0;
      for (const [what, type, payload] of cases) {
        const r = await propose(o, `w22-${String(++n)}`, type, payload);
        const body = (await r.json()) as Record<string, unknown>;
        expect([what, r.status, body.code, body.retryable]).toEqual([
          what,
          422,
          "invalid_payload",
          false,
        ]);
      }
      expect(await written(o)).toEqual([0, 0, 0]);
    }
    // A clean payload of each tenant is still taken, as its own.
    for (const o of [t.A, t.B]) {
      const r = await propose(o, "w22-ok", "custom.send_note", { to: "ops", text: "hi" });
      expect(r.status).toBe(201);
      expect(await written(o)).toEqual([1, 1, 1]);
    }
  });
});
