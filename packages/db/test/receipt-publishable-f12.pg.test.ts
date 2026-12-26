// REAL POSTGRES, ADR-006 §7.2 item 6 (migration 0189): receipt_publishable, read again at every
// public read, is false for an `http.request` whose snapshot declares an http_check that is not
// eligible, and (F13-32) for a delegated `http.request` made SUCCEEDED by reconcile with no live
// `unknown` report, a row 0188 now refuses but that may have been written before it. Two tenants each.
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actionObservations,
  actionSnapshots,
  actions,
  claimJobs,
  jobs,
  setReceiptPublication,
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

describePg("ADR-006 A1 item 6: receipt_publishable (0189, real Postgres)", () => {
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
      await delegatedTenant(pgx, `PfA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `PfB${k}`, 1_000_000n),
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
  const lookup = (publicId: string) =>
    queryRows<{ action_id: string }>(app, sql`select * from public_receipt_action(${publicId})`);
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

  it.each([
    [
      "on another host",
      { url: "https://status.example.org/ok", expect: { status: 200, body_contains: "x" } },
      false,
    ],
    ["status only", { url: "https://shop.example.com/orders/1", expect: { status: 200 } }, false],
    [
      "on another port of the same host name",
      {
        url: "https://shop.example.com:8443/orders/1",
        expect: { status: 200, body_contains: "x" },
      },
      true,
    ],
    [
      "on a subdomain, with a trailing dot",
      {
        url: "https://www.shop.example.com./orders/1",
        expect: { status: 200, body_contains: "x" },
      },
      false,
    ],
    [
      "eligible",
      { url: "https://shop.example.com/orders/1", expect: { status: 200, body_contains: "x" } },
      true,
    ],
    [
      "eligible, trailing dot",
      {
        url: "https://shop.example.com./orders/1",
        expect: { status: 200, body_sha256: "a".repeat(64) },
      },
      true,
    ],
  ] as const)(
    "a VERIFIED http.request whose check is %s: publishable %s",
    async (_what, check, ok) => {
      const [a, b] = await pair();
      for (const t of [a, b]) {
        const id = await delegated(t);
        await snapshot(t, id, check);
        await verified(t, id);
        expect(await publishable(id)).toBe(ok);
      }
    },
  );

  it.each([
    [
      "the same non-default port",
      "https://shop.example.com:8443/o/1",
      { status: 200, body_contains: "x" },
      "https://shop.example.com:8443/v1/orders",
      true,
    ],
    ["no expect", "https://shop.example.com/o/1", {}, undefined, false],
    ["no url", null, { status: 200, body_contains: "x" }, undefined, false],
  ] as const)(
    "a VERIFIED http.request whose check has %s: publishable %s",
    async (_what, url, exp, target, ok) => {
      const [a, b] = await pair();
      for (const t of [a, b]) {
        const id = await delegated(t);
        await snapshot(
          t,
          id,
          { url, ...(Object.keys(exp).length === 0 ? {} : { expect: exp }) },
          target,
        );
        await verified(t, id);
        expect(await publishable(id)).toBe(ok);
      }
    },
  );

  it("a VERIFIED http.request that declares no check stays publishable", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const id = await delegated(t);
      await snapshot(t, id, null);
      await verified(t, id);
      expect(await publishable(id)).toBe(true);
    }
  });

  it("as levyrail_app, the public read drops a published receipt whose check is ineligible; the other org's stays", async () => {
    const [a, b] = await pair();
    const id = { A: await delegated(a), B: await delegated(b) };
    const pub = { A: mint(), B: mint() };
    for (const [t, k] of [
      [a, "A"],
      [b, "B"],
    ] as const) {
      await verified(t, id[k]);
      await withOrg(app, t.org, (tx) =>
        tx.execute(
          sql`select * from set_receipt_publication(${id[k]}::uuid, ${t.user}::uuid, true, ${pub[k]})`,
        ),
      );
    }
    expect(await lookup(pub.A)).toHaveLength(1);
    await snapshot(a, id.A, {
      url: "https://status.example.org/ok",
      expect: { status: 200, body_contains: "x" },
    });
    await snapshot(b, id.B, {
      url: "https://shop.example.com/o/1",
      expect: { status: 200, body_contains: "x" },
    });
    expect(await lookup(pub.A)).toEqual([]);
    expect(await lookup(pub.B)).toHaveLength(1);
  });

  it("as levyrail_app, publishing an ineligible check is refused not_publishable; the other org's eligible one publishes", async () => {
    const [a, b] = await pair();
    const id = { A: await delegated(a), B: await delegated(b) };
    await snapshot(a, id.A, {
      url: "https://status.example.org/ok",
      expect: { status: 200, body_contains: "x" },
    });
    await verified(a, id.A);
    await verified(b, id.B);
    await expect(
      withOrg(app, a.org, (tx) =>
        setReceiptPublication(tx, { actionId: id.A, userId: a.user, public: true }),
      ),
    ).rejects.toMatchObject({ code: "not_publishable" });
    const pub = mint();
    await withOrg(app, b.org, (tx) =>
      tx.execute(
        sql`select * from set_receipt_publication(${id.B}::uuid, ${b.user}::uuid, true, ${pub})`,
      ),
    );
    expect(await lookup(pub)).toHaveLength(1);
  });

  /**
   * UNKNOWN → SUCCEEDED by reconcile, as the worker writes it: a claimed reconcile job of the
   * action, its `present` row and the event naming it, in one transaction. `old` writes it as it
   * could have been written before 0188, with that trigger off for this one transaction.
   */
  const reconciled = async (s: { org: string; action: string }, old: boolean) => {
    const job = (
      await claimJobs(app, new Date(Date.now() + 3_600_000), 600, 100, ["reconcile"])
    ).find((j) => j.actionId === s.action);
    if (job === undefined) throw new Error("no reconcile job to claim");
    await pgx.admin
      .transaction(async (tx) => {
        if (old)
          await tx.execute(
            sql`alter table action_events disable trigger action_events_observed_after_lapse`,
          );
        const [o] = await tx
          .insert(actionObservations)
          .values({
            orgId: s.org,
            actionId: s.action,
            jobId: job.jobId,
            check: "http_check",
            result: "present",
            addressClass: "public",
            evidence: {},
            checkedAt: T0,
          })
          .returning({ id: actionObservations.id });
        await tx.insert(actionEvents).values({
          orgId: s.org,
          actionId: s.action,
          axis: "execution",
          fromStatus: "UNKNOWN",
          toStatus: "SUCCEEDED",
          actorKind: "system",
          source: "reconcile",
          data: { observation_id: o?.id },
          occurredAt: T0,
        });
      })
      .finally(async () => {
        // On again once the transaction ends (its deferred triggers keep the table in use until then).
        if (old)
          await pgx.admin.execute(
            sql`alter table action_events enable trigger action_events_observed_after_lapse`,
          );
      });
  };

  it("F13-32: a receipt made SUCCEEDED by reconcile after a revoked token, before 0188, is not publishable, nor after a late report; after a live unknown report it is", async () => {
    const [a, b] = await pair();
    const eligible = {
      url: "https://shop.example.com/orders/1",
      expect: { status: 200, body_contains: "x" },
    };
    for (const t of [a, b]) {
      // The token is revoked unused; the expiry function ends the execution UNKNOWN.
      const lapsed = await startDelegated(app, t, t.keys[0], { plan: ["http_check"] });
      await pgx.admin.execute(
        sql`update execution_tokens set revoked_at = clock_timestamp() where action_id = ${lapsed.action}`,
      );
      await withOrg(app, t.org, (tx) =>
        tx.execute(sql`select expire_execution_token(${lapsed.action}::uuid)`),
      );
      await reconciled(lapsed, true);
      await snapshot(t, lapsed.action, eligible);
      await verified(t, lapsed.action);
      expect(await publishable(lapsed.action)).toBe(false);
      // The same after a late `unknown` report (stored, late = true): a report alone does not count.
      const late = await startDelegated(app, t, t.keys[0], { plan: ["http_check"] });
      await pgx.admin.execute(
        sql`update execution_tokens set revoked_at = clock_timestamp() where action_id = ${late.action}`,
      );
      await withOrg(app, t.org, (tx) =>
        tx.execute(sql`select expire_execution_token(${late.action}::uuid)`),
      );
      expect(await reportDelegated(app, late, "unknown")).toMatchObject({ late: true });
      await reconciled(late, true);
      await snapshot(t, late.action, eligible);
      await verified(t, late.action);
      expect(await publishable(late.action)).toBe(false);
      // Control: a live `unknown` report, then the same reconcile (0188 allows it).
      const live = await startDelegated(app, t, t.keys[0], { plan: ["http_check"] });
      await reportDelegated(app, live, "unknown");
      await reconciled(live, false);
      await snapshot(t, live.action, eligible);
      await verified(t, live.action);
      expect(await publishable(live.action)).toBe(true);
    }
  });
});
