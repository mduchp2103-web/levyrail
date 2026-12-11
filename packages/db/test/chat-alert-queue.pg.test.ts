// REAL POSTGRES: migration 0100 (F2-c3, f2 spec §5): an anomaly alert, a kill switch that turns on
// and a verification mismatch enter the chat queue in the transaction of their cause, one row per
// destination of the org that lists the event. Tenants A and B have the same destinations in
// every case; what happens to A queues nothing for B.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  claimChatDeliveries,
  jobs,
  readChatAlertSwitch,
  recordVerificationMismatch,
  scanAnomalies,
  setKillSwitch,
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

type K = "A" | "B";
const KS = ["A", "B"] as const;
type Kind = "anomaly_alert" | "kill_switch_on" | "verification_mismatch";
interface Queued {
  kind: string;
  channel: string;
  destination: string;
  source_id: string;
  prompt_id: string | null;
  status: string;
  attempt: number;
  due_now: boolean;
  one_hour: boolean;
}

describePg("alerts enter the chat queue with their cause (0100, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let admin: Db;
  let ten = {} as Record<K, DelegatedTenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ({ app, admin } = pgx);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const dest = (
    k: K,
    channel: "telegram" | "slack" | "email",
    destination: string,
    events: Kind[],
    enabled = true,
  ) =>
    admin.execute(sql`
      insert into notification_destinations (id, org_id, channel, destination, events, enabled, created_at)
      values (gen_random_uuid(), ${ten[k].org}::uuid, ${channel}, ${destination},
              ${sql.raw(`array[${events.map((e) => `'${e}'`).join(",")}]::text[]`)}, ${enabled}, now())`);
  // A fresh pair of tenants per case, each with: an e-mail address for every alert, a Telegram
  // chat for the kill switch only, a disabled Slack channel for everything, and an address that
  // listens to nothing asked here.
  beforeEach(async () => {
    const tag = String(++n);
    ten = {
      A: await delegatedTenant(pgx, `QA${tag}`, 1_000_000n),
      B: await delegatedTenant(pgx, `QB${tag}`, 1_000_000n),
    };
    for (const k of KS) {
      const l = k.toLowerCase();
      await dest(k, "email", `ops-${l}@example.com`, [
        "anomaly_alert",
        "kill_switch_on",
        "verification_mismatch",
      ]);
      await dest(k, "telegram", `70${tag}${k === "A" ? "1" : "2"}`, ["kill_switch_on"]);
      await dest(
        k,
        "slack",
        `C0${l}OFF`,
        ["anomaly_alert", "kill_switch_on", "verification_mismatch"],
        false,
      );
    }
  });

  const queued = (k: K) =>
    queryRows<Queued>(
      admin,
      sql`select kind, channel, destination, source_id, prompt_id, status, attempt,
                 next_attempt_at = created_at as due_now,
                 expires_at = created_at + interval '1 hour' as one_hour
            from chat_deliveries where org_id = ${ten[k].org} order by kind, channel`,
    );
  const row = (k: K, kind: Kind, channel: string, source: string): Queued => ({
    kind,
    channel,
    destination:
      channel === "email"
        ? `ops-${k.toLowerCase()}@example.com`
        : `70${String(n)}${k === "A" ? "1" : "2"}`,
    source_id: source,
    prompt_id: null,
    status: "pending",
    attempt: 0,
    due_now: true,
    one_hour: true,
  });
  const idOf = async (q: ReturnType<typeof sql>) =>
    (await queryRows<{ id: string }>(admin, q))[0]?.id ?? "";
  const as = <T>(role: string, fn: (tx: Db) => Promise<T>): Promise<T> =>
    admin.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local role ${role}`));
      return fn(tx);
    });
  const sqlstate = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (err) {
      for (let e: unknown = err; e instanceof Error; e = e.cause) {
        const c = (e as { code?: unknown }).code;
        if (typeof c === "string") return c;
      }
      return "no sqlstate";
    }
    return "succeeded";
  };
  /** A person of k sets a switch; the id of the newest switch row of that org. */
  const userSwitch = async (k: K, state: "on" | "off", apiKeyId: string | null = null) => {
    await setKillSwitch(app, ten[k].org, {
      userId: ten[k].user,
      scope: apiKeyId === null ? "org" : "api_key",
      apiKeyId,
      state,
      reason: "incident",
    });
    return idOf(
      sql`select id from kill_switches where org_id = ${ten[k].org} order by seq desc limit 1`,
    );
  };
  /** A delegated action of k reported done whose read-back then failed: its mismatch is recorded. */
  const mismatch = async (k: K, before?: (actionId: string) => Promise<unknown>) => {
    const t = ten[k];
    const s = await startDelegated(app, t, t.keys[0], { plan: ["http_check"] });
    await reportDelegated(app, s, "succeeded");
    await before?.(s.action);
    // The evidence is written by the owner (0107: the app's role cannot); the mismatch itself
    // is recorded by the app's role, as before.
    const seq = await withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .select()
        .from(jobs)
        .where(
          sql`${jobs.actionId} = ${s.action} and ${jobs.kind} = 'verify' and ${jobs.status} = 'queued'`,
        );
      const jobId =
        job?.id ??
        (
          await tx
            .insert(jobs)
            .values({ orgId: t.org, kind: "verify", actionId: s.action, runAfter: T0 })
            .returning()
        )[0]?.id ??
        "";
      const [res] = await tx
        .insert(verificationResults)
        .values({
          orgId: t.org,
          actionId: s.action,
          jobId,
          check: "http_check",
          result: "fail",
          addressClass: null,
          evidence: {},
          checkedAt: T0,
        })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, s.action));
      const [ev] = await tx
        .insert(actionEvents)
        .values({
          orgId: t.org,
          actionId: s.action,
          axis: "verification",
          fromStatus: a?.verificationStatus ?? "",
          toStatus: "FAILED",
          actorKind: "system",
          source: "verifier",
          data: { results: [res?.id] },
          occurredAt: T0,
        })
        .returning();
      await tx.execute(sql`select finish_job(${jobId}::uuid, 'cancelled', null)`);
      return ev?.seq ?? -1;
    });
    return withOrg(app, t.org, async (tx) => {
      const outcome = await recordVerificationMismatch(tx, {
        actionId: s.action,
        failedChecks: ["http_check"],
        verificationEventSeq: seq,
        receiptUrl: `https://app.levyrail.test/actions/${s.action}`,
      });
      return { action: s.action, outcome };
    });
  };

  it("an anomaly and the switch it turns on: one row per destination that lists the event, for that org only", async () => {
    const a = ten.A;
    for (let i = 0; i < 5; i++)
      await reportDelegated(app, await startDelegated(app, a, a.keys[0]), "failed");
    await scanAnomalies(app);
    const alert = await idOf(sql`select id from anomaly_alerts where org_id = ${a.org}`);
    const sw = await idOf(
      sql`select id from kill_switches where org_id = ${a.org} and actor_kind = 'system'`,
    );
    expect([alert, sw].every((x) => x.length === 36)).toBe(true);
    // The disabled Slack channel gets nothing; Telegram listens to the switch only.
    expect(await queued("A")).toEqual([
      row("A", "anomaly_alert", "email", alert),
      row("A", "kill_switch_on", "email", sw),
      row("A", "kill_switch_on", "telegram", sw),
    ]);
    expect(await queued("B")).toEqual([]);
    // A second scan finds the same facts and writes nothing more.
    await scanAnomalies(app);
    expect(await queued("A")).toHaveLength(3);
    // The queue of 0078 hands the rows to the sender with their cause (the org's chat delivery
    // is off, so the Telegram row is closed there; the e-mail rows are claimed).
    const claimed = (await claimChatDeliveries(app, 50)).filter((d) => d.orgId === a.org);
    expect(
      claimed.map((d) => [d.kind, d.channel, d.sourceId, d.promptId, d.actionId]).sort(),
    ).toEqual(
      [
        ["anomaly_alert", "email", alert, null, null],
        ["kill_switch_on", "email", sw, null, null],
      ].sort(),
    );
  });

  it("a switch a person turns on is queued, in A and in B apart; off, an operator's lock and the global switch are not", async () => {
    const onA = await userSwitch("A", "on");
    const keyB = await userSwitch("B", "on", ten.B.keys[1]);
    expect(await queued("A")).toEqual([
      row("A", "kill_switch_on", "email", onA),
      row("A", "kill_switch_on", "telegram", onA),
    ]);
    expect(await queued("B")).toEqual([
      row("B", "kill_switch_on", "email", keyB),
      row("B", "kill_switch_on", "telegram", keyB),
    ]);
    // The same state again writes no switch row and so no alert; off is no alert.
    await userSwitch("A", "on");
    await userSwitch("A", "off");
    await userSwitch("B", "off", ten.B.keys[1]);
    await admin.execute(sql`select * from set_global_kill_switch('on', 'ops:on-call', 'incident')`);
    await admin.execute(
      sql`select * from set_account_lock(${ten.B.org}::uuid, 'on', 'ops', 'test')`,
    );
    try {
      expect(await queued("A")).toHaveLength(2);
      expect(await queued("B")).toHaveLength(2);
    } finally {
      await admin.execute(sql`select * from set_global_kill_switch('off', 'ops:on-call', 'over')`);
    }
  });

  it("a verification mismatch is queued with its row as the source; a sandbox action's is not", async () => {
    const m = await mismatch("A");
    expect(m.outcome).toBe("recorded");
    const id = await idOf(
      sql`select id from verification_mismatches where action_id = ${m.action}`,
    );
    expect(await queued("A")).toEqual([row("A", "verification_mismatch", "email", id)]);
    expect(await queued("B")).toEqual([]);
    // The same facts for an action that is a sandbox action (the flag is forced by the owner:
    // no product path gives a sandbox action a verifier run today).
    const s = await mismatch("B", (actionId) =>
      pgx.adminPool.query(
        `begin; set local session_replication_role = replica;
         update actions set sandbox = true where id = '${actionId}'; commit;`,
      ),
    );
    expect(s.outcome).toBe("recorded");
    expect(await queued("B")).toEqual([]);
  });

  it("a cause is queued once per destination, and no runtime role queues an alert itself", async () => {
    const on = await userSwitch("A", "on");
    const again = await queryRows<{ n: number }>(
      admin,
      sql`select enqueue_chat_alerts(${ten.A.org}::uuid, 'kill_switch_on', ${on}::uuid) as n`,
    );
    expect(again).toEqual([{ n: 0 }]);
    expect(await queued("A")).toHaveLength(2);
    const fresh = randomUUID();
    for (const role of ["levyrail_app", "levyrail_auth", "levyrail_ops"])
      expect([
        role,
        await sqlstate(
          as(role, (tx) =>
            tx.execute(
              sql`select enqueue_chat_alerts(${ten.B.org}::uuid, 'anomaly_alert', ${fresh}::uuid)`,
            ),
          ),
        ),
      ]).toEqual([role, "42501"]);
    expect(await queued("B")).toEqual([]);
    expect(
      await sqlstate(
        admin.execute(
          sql`select enqueue_chat_alerts(${ten.B.org}::uuid, 'approval_pending', ${fresh}::uuid)`,
        ),
      ),
    ).toBe("23514");
  });

  it("chat_alert_switch tells the org's sender about its own alerting switch, a system one too, and nothing else", async () => {
    const a = ten.A;
    for (let i = 0; i < 5; i++)
      await reportDelegated(app, await startDelegated(app, a, a.keys[0]), "failed");
    await scanAnomalies(app);
    const sys = await idOf(
      sql`select id from kill_switches where org_id = ${a.org} and actor_kind = 'system'`,
    );
    const mine = await userSwitch("B", "on");
    const off = await userSwitch("B", "off");
    await admin.execute(
      sql`select * from set_account_lock(${ten.B.org}::uuid, 'on', 'ops', 'test')`,
    );
    const lock = await idOf(
      sql`select id from kill_switches where org_id = ${ten.B.org} and actor_kind = 'operator'`,
    );
    const ask = async (k: K, id: string) => {
      const r = await withOrg(app, ten[k].org, (tx) => readChatAlertSwitch(tx, { switchId: id }));
      return r === null
        ? []
        : [
            {
              scope: r.scope,
              actor_kind: r.actorKind,
              api_key_id: r.apiKeyId,
              at: r.occurredAt.getTime() > 0,
            },
          ];
    };
    expect(await ask("A", sys)).toEqual([
      { scope: "api_key", actor_kind: "system", api_key_id: a.keys[0], at: true },
    ]);
    expect(await ask("B", mine)).toEqual([
      { scope: "org", actor_kind: "user", api_key_id: null, at: true },
    ]);
    // Another org's switch, a switch that went off, an operator's lock: no row.
    expect(await ask("B", sys)).toEqual([]);
    expect(await ask("A", mine)).toEqual([]);
    expect(await ask("B", off)).toEqual([]);
    expect(lock).toHaveLength(36);
    expect(await ask("B", lock)).toEqual([]);
    // Without an org in the session there is no answer either.
    expect(await queryRows(app, sql`select * from chat_alert_switch(${sys}::uuid)`)).toEqual([]);
  });

  it("the erasure of an account removes that org's queued alerts and leaves the other org's", async () => {
    await userSwitch("A", "on");
    await userSwitch("B", "on");
    expect([await queued("A"), await queued("B")].map((q) => q.length)).toEqual([2, 2]);
    const person = randomUUID();
    await admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`alpha-${String(n)}@example.com`})`,
    );
    await admin.execute(
      sql`insert into users (id, org_id, display_name, person_id)
          values (gen_random_uuid(), ${ten.A.org}::uuid, 'Owner', ${person}::uuid)`,
    );
    // An account is erased only while an operator's lock holds it.
    await admin.execute(
      sql`select * from set_account_lock(${ten.A.org}::uuid, 'on', 'ops', 'erasure')`,
    );
    await admin.execute(
      sql`select * from erase_account(${person}::uuid, 'operator one', 'customer request', false)`,
    );
    // The operator's lock is a switch too, and queues nothing: alpha has no row left.
    expect(await queued("A")).toEqual([]);
    expect(await queued("B")).toHaveLength(2);
  });
});
