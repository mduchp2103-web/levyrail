// REAL POSTGRES group, R6-14a: an approval or a token request that meets a cancel of the same
// action. Each side takes the action lock first, so the second one waits, then reads the state the
// first one committed and answers from it: no `40001` from `apply_action_event`, no 500, and the
// cancel ends what it can. Two tenants; role levyrail_app.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actions,
  cancelActionOutcome,
  decideApprovalOutcome,
  issueExecutionTokenChecked,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, action, tenant, workflow } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant, startDelegated } from "./delegated-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describePg("R6-14a: approval or token against a cancel of the same action (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  const del = {} as Record<"A" | "B", DelegatedTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, `r614-${k}`);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, `r614-${k}`, 20, org));
      del[k] = await delegatedTenant(pgx, `r614d-${k}`, 1_000_000n);
    }
  });

  afterAll(async () => {
    await pgx.close();
  });

  const pending = (t: Tenant, key: string) =>
    withOrg(app, t.org, async (tx) => action(tx, t, await workflow(tx, t, key), key, key));
  const state = async (id: string) => {
    const rows = await pgx.admin.select().from(actions);
    const a = rows.find((r) => r.id === id);
    return `${a?.authorizationStatus}/${a?.executionStatus}`;
  };
  // Polls until another backend shows `what` (a lock wait, or the token's pg_sleep), so each case
  // really races instead of depending on how long the second call takes to arrive.
  const until = async (what: "lock" | "sleep") => {
    const cond =
      what === "lock"
        ? "wait_event_type = 'Lock'"
        : "wait_event_type = 'Timeout' and wait_event = 'PgSleep'";
    for (let i = 0; i < 200; i++) {
      const r = await pgx.admin.execute(
        sql.raw(`select count(*)::int as n from pg_stat_activity
                  where datname = current_database() and ${cond}`),
      );
      const n = (r as { rows: { n: number }[] }).rows[0]?.n ?? 0;
      if (n > 0) return;
      await wait(25);
    }
    throw new Error(`no backend reached ${what} within 5 s`);
  };
  const cancel = (org: string, userId: string, id: string) =>
    withOrg(app, org, (tx) => cancelActionOutcome(tx, { orgId: org, userId }, id, T0, null));

  for (const k of ["A", "B"] as const) {
    it(`org ${k}: a cancel that meets an approval still being written waits, then cancels`, async () => {
      const t = ten[k];
      const a = await pending(t, `ac-${k}`);
      let cancelled!: ReturnType<typeof cancel>;
      await withOrg(app, t.org, async (tx) => {
        const r = await decideApprovalOutcome(
          tx,
          { orgId: t.org, userId: t.user },
          a.id,
          { decision: "approve", snapshotHash: a.snapshotHash },
          T0,
        );
        expect(r.outcome).toBe("recorded");
        cancelled = cancel(t.org, t.user, a.id);
        await until("lock");
      });
      expect((await cancelled).outcome).toBe("cancelled");
      expect((await state(a.id)).startsWith("CANCELLED/")).toBe(true);
    });

    it(`org ${k}: an approval that meets a cancel still being written answers not_pending`, async () => {
      const t = ten[k];
      const a = await pending(t, `ca-${k}`);
      let decided!: ReturnType<typeof decideApprovalOutcome>;
      await withOrg(app, t.org, async (tx) => {
        const r = await cancelActionOutcome(tx, { orgId: t.org, userId: t.user }, a.id, T0, null);
        expect(r.outcome).toBe("cancelled");
        decided = withOrg(app, t.org, (tx2) =>
          decideApprovalOutcome(
            tx2,
            { orgId: t.org, userId: t.user },
            a.id,
            { decision: "approve", snapshotHash: a.snapshotHash },
            T0,
          ),
        );
        await until("lock");
      });
      expect((await decided).outcome).toBe("not_pending");
      expect(await state(a.id)).toBe("CANCELLED/NOT_STARTED");
    });
  }

  it("a cancel that meets a token still being written answers too_late; the other org is untouched", async () => {
    const t = del.A;
    const s = await startDelegated(app, t, t.keys[0], { token: false });
    const other = await startDelegated(app, del.B, del.B.keys[0], { token: false });
    // Holds the token's transaction open after its insert, so the cancel arrives in the middle.
    await pgx.admin.execute(
      sql.raw(`create function r614_slow() returns trigger language plpgsql as $$
        begin perform pg_sleep(1); return new; end $$`),
    );
    await pgx.admin.execute(
      sql.raw(`create trigger r614_slow after insert on execution_tokens for each row
        execute function r614_slow()`),
    );
    try {
      const issued = issueExecutionTokenChecked(
        app,
        t.org,
        {
          actionId: s.action,
          tokenId: crypto.randomUUID(),
          apiKeyId: t.keys[0],
          kid: "k1",
          tokenHash: "ab".repeat(32),
          expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
          idempotencyKey: "r614-token",
        },
        T0,
      );
      await until("sleep");
      const c = await cancel(t.org, t.user, s.action);
      const tok = await issued;
      expect("refused" in tok).toBe(false);
      expect(c.outcome).toBe("too_late");
    } finally {
      await pgx.admin.execute(sql.raw("drop trigger r614_slow on execution_tokens"));
      await pgx.admin.execute(sql.raw("drop function r614_slow()"));
    }
    expect(await state(s.action)).toBe("AUTHORIZED/DISPATCHING");
    expect(await state(other.action)).toBe("AUTHORIZED/NOT_STARTED");
  });
});
