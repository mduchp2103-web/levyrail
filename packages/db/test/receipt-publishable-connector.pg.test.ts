// REAL POSTGRES: receipt_publishable for a connector read (ADR-037 §2, migration 0157). An action
// verified by a passed connector_read is publishable when the read's account is of the action's org
// and of the type's provider, and was live at the read; a later revoke does not end it (the
// maintainer's point 4). A row written before the reading account was recorded counts only when
// exactly one such account was live at its read. Every case makes its own tenants A and B.
import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  jobs,
  verificationResults,
  withOrg,
} from "../src/index.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
const NOW = Date.now();
const at = (hours: number) => new Date(NOW + hours * HOUR);
type Read = { result?: "pass" | "fail" | "unknown"; account?: string | null; checkedAt?: Date };

describePg("receipt_publishable for a connector read (ADR-037, real Postgres)", () => {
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
      await delegatedTenant(pgx, `PcA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `PcB${k}`, 1_000_000n),
    ];
  };
  /** A delegated action of `type` planning one connector read, reported `succeeded`. */
  const delegated = async (t: DelegatedTenant, type = "notion.update_page") => {
    const s = await startDelegated(app, t, t.keys[0], { plan: ["connector_read"], type });
    await reportDelegated(app, s, "succeeded");
    return s.action;
  };
  /** A connector account of `t`'s org, made at `from` and revoked at `until` (history as stored). */
  const account = async (
    t: DelegatedTenant,
    from: Date,
    until: Date | null = null,
    provider = "notion",
    host: string | null = null,
  ) => {
    const id = randomUUID();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id, created_at, revoked_at, revoked_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, ${provider}, 'Account', ${host}, ${`connector/${id}`}, ${t.user}::uuid,
                  ${from.toISOString()}::timestamptz, ${until?.toISOString() ?? null}::timestamptz,
                  ${until === null ? null : t.user}::uuid)`,
      );
    });
    return id;
  };
  /** One verifier run as record_verification writes it: the reads of one job and their event. */
  const run = (t: DelegatedTenant, actionId: string, reads: Read[]) =>
    withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId, runAfter: at(-48) })
        .returning();
      const stored = await tx
        .insert(verificationResults)
        .values(
          reads.map((r) => ({
            orgId: t.org,
            actionId,
            jobId: job?.id ?? "",
            check: "connector_read",
            result: r.result ?? "pass",
            evidence: { provider: "notion", object_id: `obj-${String(++n)}` },
            checkedAt: r.checkedAt ?? at(0),
            connectorAccountId: r.account ?? null,
          })),
        )
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, actionId));
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: reads.some((r) => (r.result ?? "pass") === "fail")
          ? "FAILED"
          : reads.some((r) => r.result === "unknown")
            ? "UNKNOWN"
            : "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: stored.map((r) => r.id) },
        occurredAt: at(0),
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });
  const publishable = async (actionId: string) =>
    (
      await queryRows<{ ok: boolean }>(
        pgx.admin,
        sql`select receipt_publishable(${actionId}::uuid) as ok`,
      )
    )[0]?.ok;

  it("a read with each org's own live account is publishable, and its public link resolves; the other org's id does not", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const acc = await account(t, at(-24));
      const id = await delegated(t);
      expect(await publishable(id)).toBe(false);
      await run(t, id, [{ account: acc }]);
      expect(await publishable(id)).toBe(true);
      const publicId = randomBytes(16).toString("base64url");
      await withOrg(app, t.org, (tx) =>
        queryRows(
          tx,
          sql`select * from set_receipt_publication(${id}::uuid, ${t.user}::uuid, true, ${publicId})`,
        ),
      );
      const found = await queryRows<{ org_id: string; action_id: string }>(
        app,
        sql`select * from public_receipt_action(${publicId})`,
      );
      expect(found).toEqual([{ org_id: t.org, action_id: id }]);
    }
  });

  it("live at the read is what counts: a revoke after it keeps the receipt; an account revoked before, or made after, never counts", async () => {
    const [a] = await pair();
    const later = await account(a, at(-24), at(-1));
    const kept = await delegated(a);
    await run(a, kept, [{ account: later, checkedAt: at(-2) }]);
    expect(await publishable(kept)).toBe(true);
    const before = await delegated(a);
    await run(a, before, [{ account: later, checkedAt: at(-0.5) }]);
    expect(await publishable(before)).toBe(false);
    const fresh = await account(a, at(1));
    const early = await delegated(a);
    await run(a, early, [{ account: fresh, checkedAt: at(0) }]);
    expect(await publishable(early)).toBe(false);
  });

  it("a failed or unknown read among passed ones, or an account of another provider, is not publishable", async () => {
    const [, b] = await pair();
    const notion = await account(b, at(-24));
    for (const result of ["fail", "unknown"] as const) {
      const id = await delegated(b);
      await run(b, id, [{ account: notion }, { account: notion, result }]);
      expect([result, await publishable(id)]).toEqual([result, false]);
    }
    const stripe = await account(b, at(-24), null, "stripe");
    const other = await delegated(b);
    await run(b, other, [{ account: stripe }]);
    expect(await publishable(other)).toBe(false);
  });

  it("a read with no recorded account counts only when exactly one account of the provider was live at it", async () => {
    const [a, b] = await pair();
    // A: one account then, revoked and reconnected since: the read rests on the first, live then.
    await account(a, at(-24), at(-1));
    await account(a, at(-1));
    const old = await delegated(a);
    await run(a, old, [{ checkedAt: at(-2) }]);
    expect(await publishable(old)).toBe(true);
    // B: no account of its own (A's do not count), then two stores live at once: never.
    const none = await delegated(b);
    await run(b, none, [{}]);
    expect(await publishable(none)).toBe(false);
    await account(b, at(-24), null, "woocommerce", "one.example");
    await account(b, at(-24), null, "woocommerce", "two.example");
    const two = await delegated(b, "woocommerce.create_product");
    await run(b, two, [{}]);
    expect(await publishable(two)).toBe(false);
  });

  it("a type with no connector provider (a public read with no account) is never publishable by gate (b)", async () => {
    const [a] = await pair();
    const id = await delegated(a, "bluesky.publish_post");
    await run(a, id, [{}]);
    expect(await publishable(id)).toBe(false);
  });
  it("another org's account on a row is never counted, even where the same-org trigger was bypassed", async () => {
    const [a, b] = await pair();
    const theirs = await account(b, at(-24));
    const id = await delegated(a);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: a.org, kind: "verify", actionId: id, runAfter: at(-48) })
        .returning();
      const [row] = await tx
        .insert(verificationResults)
        .values({
          orgId: a.org,
          actionId: id,
          jobId: job?.id ?? "",
          check: "connector_read",
          result: "pass",
          evidence: { provider: "notion", object_id: "obj-x" },
          checkedAt: at(0),
          connectorAccountId: theirs,
        })
        .returning();
      await tx.insert(actionEvents).values({
        orgId: a.org,
        actionId: id,
        axis: "verification",
        fromStatus: "PENDING",
        toStatus: "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: [row?.id ?? ""] },
        occurredAt: at(0),
      });
      await tx
        .update(actions)
        .set({ verificationStatus: "VERIFIED", evidenceLevel: "verified" })
        .where(eq(actions.id, id));
    });
    expect(await publishable(id)).toBe(false);
    // The same row with A's own account is publishable: only the account's org differs.
    const ours = await account(a, at(-24));
    const control = await delegated(a);
    await run(a, control, [{ account: ours }]);
    expect(await publishable(control)).toBe(true);
  });
});
