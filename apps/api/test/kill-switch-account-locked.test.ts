// Issue #626 (LEV-008, api-spec §4.6): while the operator's lock of an account holds, a person of
// a locked org who asks POST /v1/kill-switch gets `403 account_locked` (fixed, not retryable, no
// reason), not a 500 that invites a retry. PGlite, all migrations. P is the parent account of A;
// B is another account: locking P's account locks P and A, and B never notices.
import { killSwitches } from "@levyrail/db";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { PEPPER, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
const logged: unknown[][] = [];
beforeEach(async () => {
  t = await setupActions();
  logged.length = 0;
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    cmsReader: t.cms,
    now: () => T0,
    logger: { error: (...a: unknown[]) => logged.push(a) },
  });
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const person = (o: Org) => t.key(o.org, ["kill_switch:write", "actions:read"], { userId: o.user });
const set = (key: string, body: Record<string, unknown>) =>
  call(app, "POST", "/v1/kill-switch", key, body);
const userRows = async (o: Org) =>
  (
    await t.db
      .select({ id: killSwitches.id })
      .from(killSwitches)
      .where(and(eq(killSwitches.orgId, o.org), eq(killSwitches.actorKind, "user")))
  ).length;

it("a person of a locked org gets 403 account_locked for every scope and state; the other account sets its switch; after the unlock the same request is taken", async () => {
  const [keyP, keyA, keyB] = [await person(t.P), await person(t.A), await person(t.B)];
  await t.db.execute(
    sql`select org_id from lock_account(${t.P.org}::uuid, 'ops:on-call', 'abuse report 77, internal')`,
  );

  for (const key of [keyA, keyP])
    for (const state of ["off", "on"]) {
      const r = await set(key, { scope: "org", state, reason: "we want to work" });
      expect(r.status).toBe(403);
      const problem = (await r.json()) as Record<string, unknown>;
      expect(problem).toMatchObject({ code: "account_locked", status: 403, retryable: false });
      // Nothing of the operator's label or reason.
      expect(JSON.stringify(problem)).not.toMatch(/abuse|ops:on-call|internal|report 77/);
    }
  expect([await userRows(t.P), await userRows(t.A)]).toEqual([0, 0]);
  // Not an unexpected error: nothing was logged as one.
  expect(logged).toEqual([]);

  // B's account is not locked: its own switch is its alone.
  const b = await set(keyB, { scope: "org", state: "on", reason: "incident" });
  expect(b.status).toBe(201);
  expect(await userRows(t.B)).toBe(1);

  await t.db.execute(
    sql`select org_id from unlock_account(${t.P.org}::uuid, 'ops:on-call', 'cleared')`,
  );
  const again = await set(keyA, { scope: "org", state: "on", reason: "we pause ourselves" });
  expect(again.status).toBe(201);
  expect([await userRows(t.A), await userRows(t.P)]).toEqual([1, 0]);
});
