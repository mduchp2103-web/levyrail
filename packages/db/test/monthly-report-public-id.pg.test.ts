// REAL POSTGRES: the report row's `publicId` (ADR-031 §2.2) under role levyrail_app. Two tenants
// (A, B), each with its own site, agent, user and keys. The id is shown exactly when the public
// read (`public_receipt_action`, 0097) would answer it: latest publication public, action eligible.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  findPublicReceiptAction,
  jobs,
  newPublicReceiptId,
  readReportWindow,
  setReceiptPublication,
  verificationResults,
  withOrg,
  withOrgSnapshot,
} from "../src/index.js";
import { T0 } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

describePg("the report row's public id (ADR-031 §2.2, real Postgres)", () => {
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
      await delegatedTenant(pgx, `RpA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `RpB${k}`, 1_000_000n),
    ];
  };
  /** A delegated action reported `succeeded`; with `verified`, also one public page check. */
  const made = async (t: DelegatedTenant, verified: boolean) => {
    const s = await startDelegated(app, t, t.keys[0], { plan: ["http_check"] });
    await reportDelegated(app, s, "succeeded");
    if (verified)
      await withOrg(pgx.admin, t.org, async (tx) => {
        const [job] = await tx
          .insert(jobs)
          .values({ orgId: t.org, kind: "verify", actionId: s.action, runAfter: T0 })
          .returning();
        const [row] = await tx
          .insert(verificationResults)
          .values({
            orgId: t.org,
            actionId: s.action,
            jobId: job?.id ?? "",
            check: "http_check",
            result: "pass",
            addressClass: "public",
            evidence: {},
            checkedAt: T0,
          })
          .returning();
        const [a] = await tx.select().from(actions).where(eq(actions.id, s.action));
        await tx.insert(actionEvents).values({
          orgId: t.org,
          actionId: s.action,
          axis: "verification",
          fromStatus: a?.verificationStatus ?? "",
          toStatus: "VERIFIED",
          actorKind: "system",
          source: "verifier",
          data: { results: [row?.id ?? ""] },
          occurredAt: T0,
        });
        await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
      });
    return s.action;
  };
  const set = (t: DelegatedTenant, actionId: string, isPublic: boolean, publicId?: string) =>
    withOrg(app, t.org, (tx) =>
      setReceiptPublication(tx, {
        actionId,
        userId: t.user,
        public: isPublic,
        ...(publicId === undefined ? {} : { publicId }),
      }),
    );
  /** The org's report rows of the last and next day, as `actionId → publicId`. */
  const ids = async (t: DelegatedTenant) => {
    const now = Date.now();
    const w = await withOrgSnapshot(app, t.org, (tx) =>
      readReportWindow(tx, {
        from: new Date(now - 86_400_000),
        to: new Date(now + 86_400_000),
        limit: 100,
      }),
    );
    return new Map(w.rows.map((r) => [r.actionId, r.publicId]));
  };
  /** The owner changes the action as a later state would (triggers off), not as a route would. */
  const owner = async (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });

  it("published → its id; never published and not eligible → null; B's rows never in A's report", async () => {
    const [a, b] = await pair();
    const seen = new Map<string, { pub: string; quiet: string; plain: string; pid: string }>();
    for (const t of [a, b]) {
      const pub = await made(t, true);
      const quiet = await made(t, true);
      const plain = await made(t, false);
      const pid = newPublicReceiptId();
      await set(t, pub, true, pid);
      seen.set(t.org, { pub, quiet, plain, pid });
    }
    for (const [t, u] of [
      [a, b],
      [b, a],
    ] as const) {
      const mine = seen.get(t.org);
      const theirs = seen.get(u.org);
      const r = await ids(t);
      expect(r.get(mine?.pub ?? "")).toBe(mine?.pid);
      expect(r.get(mine?.quiet ?? "")).toBeNull();
      expect(r.get(mine?.plain ?? "")).toBeNull();
      expect(r.size).toBe(3);
      for (const id of [theirs?.pub, theirs?.quiet, theirs?.plain])
        expect(r.has(id ?? "")).toBe(false);
      expect([...r.values()]).not.toContain(theirs?.pid);
    }
  });

  it("withdrawn → null; republished → the new id only", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const id = await made(t, true);
      const first = newPublicReceiptId();
      await set(t, id, true, first);
      await set(t, id, false);
      expect((await ids(t)).get(id)).toBeNull();
      const second = newPublicReceiptId();
      await set(t, id, true, second);
      expect((await ids(t)).get(id)).toBe(second);
    }
  });

  it("published, then no longer eligible → null, as the public read; the other org keeps its id", async () => {
    const [a, b] = await pair();
    const [ia, ib] = [await made(a, true), await made(b, true)];
    const [pa, pb] = [newPublicReceiptId(), newPublicReceiptId()];
    await set(a, ia, true, pa);
    await set(b, ib, true, pb);
    await owner(sql`update actions set verification_status = 'UNKNOWN' where id = ${ia}::uuid`);
    expect((await ids(a)).get(ia)).toBeNull();
    expect((await ids(b)).get(ib)).toBe(pb);
  });

  it("a later verification event that is not VERIFIED → null; each state matches the public lookup", async () => {
    const [a, b] = await pair();
    const [ia, ib] = [await made(a, true), await made(b, true)];
    const [pa, pb] = [newPublicReceiptId(), newPublicReceiptId()];
    await set(a, ia, true, pa);
    await set(b, ib, true, pb);
    const same = async (t: DelegatedTenant, id: string, pid: string) => {
      const found = await withOrg(app, t.org, (tx) => findPublicReceiptAction(tx, pid));
      expect((await ids(t)).get(id) ?? null).toBe(found === null ? null : pid);
    };
    await same(a, ia, pa);
    // A later verification event (triggers off: the event trigger wants evidence rows for it).
    await owner(
      sql`insert into action_events (id, org_id, action_id, seq, axis, from_status, to_status,
                                     actor_kind, source, data, occurred_at)
          select gen_random_uuid(), ${a.org}::uuid, ${ia}::uuid, max(seq) + 1, 'verification',
                 'VERIFIED', 'UNKNOWN', 'system', 'verifier', '{}'::jsonb, now()
            from action_events`,
    );
    expect((await ids(a)).get(ia)).toBeNull();
    await same(a, ia, pa);
    await same(b, ib, pb);
    expect((await ids(b)).get(ib)).toBe(pb);
  });

  it("an erased org's rows have no public id; the other org keeps its id", async () => {
    const [a, b] = await pair();
    const [ia, ib] = [await made(a, true), await made(b, true)];
    const [pa, pb] = [newPublicReceiptId(), newPublicReceiptId()];
    await set(a, ia, true, pa);
    await set(b, ib, true, pb);
    // The marker `erase_account()` leaves (triggers off: its request row needs a person).
    await owner(
      sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
          values (${a.org}::uuid, now(), gen_random_uuid())`,
    );
    expect((await ids(a)).get(ia)).toBeNull();
    expect((await ids(b)).get(ib)).toBe(pb);
  });
});
