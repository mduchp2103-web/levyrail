// REAL POSTGRES, C-1 step 3 (audit round 3, the chain; migration 0192): receipt_publishable, read
// at every public read, is false while the operator's lock stands on the action's org, so the public
// lookup finds nothing; on unlock the same public_id answers again. Two tenants: B, not locked, is
// served throughout.
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actionSnapshots,
  actions,
  jobs,
  verificationResults,
  withOrg,
} from "../src/index.js";
import { T0 } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const mint = () => randomBytes(16).toString("base64url");

describePg("C-1 step 3: a locked org has no public receipt (0192, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `LkA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `LkB${k}`, 1_000_000n),
    ];
  };
  const delegated = async (t: DelegatedTenant) => {
    const s = await startDelegated(app, t, t.keys[0], { plan: ["http_check"] });
    await reportDelegated(app, s, "succeeded");
    return s.action;
  };
  /** One passing public http_check and its VERIFIED event, as `recordVerification` writes them. */
  const verified = (t: DelegatedTenant, actionId: string) =>
    withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 })
        .returning();
      const stored = await tx
        .insert(verificationResults)
        .values({
          orgId: t.org,
          actionId,
          jobId: job?.id ?? "",
          check: "http_check",
          result: "pass",
          addressClass: "public",
          evidence: {},
          checkedAt: T0,
        })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, actionId));
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: stored.map((r) => r.id) },
        occurredAt: T0,
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });
  const publishable = async (actionId: string) =>
    (
      await queryRows<{ p: boolean }>(
        pgx.admin,
        sql`select receipt_publishable(${actionId}::uuid) as p`,
      )
    )[0]?.p;
  /** The public lookup, with no org in the session, as levyrail_app (as the public route calls it). */
  const lookup = async (publicId: string) =>
    (
      await queryRows<{ action_id: string }>(
        app,
        sql`select * from public_receipt_action(${publicId})`,
      )
    ).map((r) => r.action_id);
  /** The approved snapshot of an `http.request` whose check is `check`. */
  const snapshot = async (
    t: DelegatedTenant,
    actionId: string,
    check: Record<string, unknown> | null,
    target = "https://shop.example.com/v1/orders",
  ) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, actionId));
    await pgx.admin.insert(actionSnapshots).values({
      orgId: t.org,
      actionId,
      schemaVersion: "levyrail.action.v1",
      content: {
        schema: "levyrail.action.v1",
        payload: {
          method: "POST",
          url: target,
          summary: "Create order",
          ...(check === null ? {} : { verification: { check: "http_check", ...check } }),
        },
      },
      hash: a?.snapshotHash ?? "",
    });
  };

  const lock = (org: string) =>
    queryRows(pgx.admin, sql`select * from lock_account(${org}::uuid, 'ops', 'audit C-1')`);
  const unlock = (org: string) =>
    queryRows(pgx.admin, sql`select * from unlock_account(${org}::uuid, 'ops', 'cleared')`);
  /** Whether the action's public evidence pack may be served (0178), as the pack route and builder ask. */
  const packPublic = async (actionId: string) =>
    (
      await queryRows<{ p: boolean }>(
        pgx.admin,
        sql`select evidence_pack_is_public(${actionId}::uuid) as p`,
      )
    )[0]?.p;
  /** The org's publication rows, to show that a lock and an unlock write none. */
  const publications = (org: string) =>
    queryRows<{ seq: string; public: boolean }>(
      pgx.admin,
      sql`select seq::text, public from receipt_publications where org_id = ${org}::uuid order by seq`,
    );
  const eligible = {
    url: "https://shop.example.com/orders/1",
    expect: { status: 200, body_contains: "x" },
  };

  it("lock: the page of the locked org is gone, the other org's stays; unlock restores it", async () => {
    const [a, b] = await pair();
    const pub: Record<"A" | "B", string> = { A: mint(), B: mint() };
    const ids: Record<"A" | "B", string> = { A: "", B: "" };
    for (const [k, t] of [
      ["A", a],
      ["B", b],
    ] as const) {
      const id = await delegated(t);
      await snapshot(t, id, eligible);
      await verified(t, id);
      expect(await publishable(id)).toBe(true);
      await withOrg(app, t.org, (tx) =>
        tx.execute(
          sql`select * from set_receipt_publication(${id}::uuid, ${t.user}::uuid, true, ${pub[k]})`,
        ),
      );
      expect(await lookup(pub[k])).toEqual([id]);
      ids[k] = id;
    }
    const served = { A: await lookup(pub.A), B: await lookup(pub.B) };
    const rows = await publications(a.org);
    expect(await packPublic(ids.A)).toBe(true);
    expect(await packPublic(ids.B)).toBe(true);
    await lock(a.org);
    expect(await lookup(pub.A)).toEqual([]);
    expect(await lookup(pub.B)).toEqual(served.B);
    // The evidence pack follows: A's is not public while locked, B's still is.
    expect(await packPublic(ids.A)).toBe(false);
    expect(await packPublic(ids.B)).toBe(true);
    await unlock(a.org);
    expect(await packPublic(ids.A)).toBe(true);
    // The same public_id answers for the same action, and nothing was written for it.
    expect(await lookup(pub.A)).toEqual(served.A);
    expect(await lookup(pub.B)).toEqual(served.B);
    expect(await publications(a.org)).toEqual(rows);
    // A second lock hides it again.
    await lock(a.org);
    expect(await lookup(pub.A)).toEqual([]);
    expect(await lookup(pub.B)).toEqual(served.B);
  });

  it("lock: a locked org cannot select a receipt for publication; after unlock it can", async () => {
    const [a, b] = await pair();
    const ids = { A: await delegated(a), B: await delegated(b) };
    for (const [t, id] of [
      [a, ids.A],
      [b, ids.B],
    ] as const) {
      await snapshot(t, id, eligible);
      await verified(t, id);
    }
    const select = (t: DelegatedTenant, id: string, publicId: string) =>
      withOrg(app, t.org, (tx) =>
        tx.execute(
          sql`select * from set_receipt_publication(${id}::uuid, ${t.user}::uuid, true, ${publicId})`,
        ),
      );
    await lock(a.org);
    expect(await publishable(ids.A)).toBe(false);
    const refused = await select(a, ids.A, mint()).then(
      () => null,
      (e: unknown) => e,
    );
    expect(String((refused as { cause?: unknown } | null)?.cause)).toMatch(/not_publishable/);
    expect(await publications(a.org)).toEqual([]);
    expect(await publishable(ids.B)).toBe(true);
    const pubB = mint();
    await select(b, ids.B, pubB);
    expect(await lookup(pubB)).toEqual([ids.B]);
    await unlock(a.org);
    expect(await publishable(ids.A)).toBe(true);
    const pubA = mint();
    await select(a, ids.A, pubA);
    expect(await lookup(pubA)).toEqual([ids.A]);
  });
});
