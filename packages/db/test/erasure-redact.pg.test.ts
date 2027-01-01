// REAL POSTGRES: migration 0067 (LEV-010 slice L3a; ADR-010 §2.1 and §2.3;
// docs/lev-010/spec-erasure.md §4): the narrow exception to append-only. The content columns of
// an erased org may be replaced by their tombstone, by the owner, inside `erasure_redact()`;
// every other UPDATE or DELETE of those tables is refused as before, for every role.
// Tenants A and B, one site each; B must come out bit for bit as it went in.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionSnapshots,
  costAlerts,
  enqueueEvent,
  kekFromBytes,
  policies,
  registerWebhookEndpoint,
  setKillSwitch,
  setWalletLimit,
  uuidv7,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { createUser } from "./fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
const NOW = new Date("2027-03-04T10:00:00Z");
/** table → content columns (and the kind of tombstone when it is not the plain one), as `erasure_columns` must list them (0067). */
const CATALOG: Record<string, string> = {
  action_agents: "name=id",
  action_events: "reason,data",
  action_observations: "evidence",
  action_snapshots: "content",
  budget_events: "note",
  cms_sites: "base_url=url",
  cost_alerts: "data",
  cost_events: "reason,data",
  execution_reports: "usage_result,idempotency_key=id,external_action_id=id",
  kill_switches: "reason",
  outbox_deliveries: "error",
  outbox_events: "event=event",
  policies: "document",
  usage_records: "provider=id,provider_request_id=id",
  users: "display_name=name",
  vat_info_blocks: "block",
  verification_checks: "evidence",
  verification_results: "evidence",
  wallet_limit_events: "before,after",
  workflows: "idempotency_key=id",
  x402_reports: "transaction=id",
};
/** Tables of the catalog the fixture fills for both tenants. */
const FILLED = [
  "action_agents",
  "action_events",
  "action_snapshots",
  "cms_sites",
  "cost_alerts",
  "execution_reports",
  "kill_switches",
  "outbox_deliveries",
  "outbox_events",
  "policies",
  "users",
  "vat_info_blocks",
  "wallet_limit_events",
];

describePg("erasure: the narrow exception to append-only (0067, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let A: DelegatedTenant;
  let B: DelegatedTenant;

  /** One checksum per table over the rows of `org`, with or without the content columns. */
  const sums = async (org: string, withoutContent: boolean): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const [t, cols] of Object.entries(CATALOG)) {
      const names = cols.split(",").map((c) => c.split("=")[0] ?? "");
      const minus = withoutContent ? names.map((c) => ` - '${c}'`).join("") : "";
      const rows = await queryRows<{ s: string | null; n: string }>(
        pgx.admin,
        sql.raw(
          `select md5(string_agg((to_jsonb(r)${minus})::text, '|' order by (to_jsonb(r)${minus})::text)) as s,
                  count(*) as n
           from ${t} r where r.org_id = '${org}'`,
        ),
      );
      out[t] = `${rows[0]?.n ?? "0"}:${rows[0]?.s ?? ""}`;
    }
    return out;
  };
  /** Content values of `org` that are neither NULL nor a tombstone, per table. */
  const leftovers = async (org: string): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const [t, cols] of Object.entries(CATALOG)) {
      const conds = cols.split(",").map((c) => {
        const [name, kind] = c.split("=");
        if (kind === "id")
          return `(${name} is not null and ${name} <> 'erased:' || ${t === "x402_reports" ? "report_id" : "id"}::text)`;
        if (kind === "url")
          return `(${name} is not null and ${name} <> 'https://erased.invalid/' || id::text)`;
        if (kind === "name") return `(${name} is not null and ${name} <> 'Erased account')`;
        if (kind === "event")
          return `(${name} <> jsonb_build_object('erased', true, 'id', ${name} -> 'id', 'type', ${name} -> 'type'))`;
        return `(${name} is not null and ${name}::text not in ('erased', '{"erased": true}'))`;
      });
      const extra = t === "kill_switches" ? " and actor_kind = 'user'" : "";
      const rows = await queryRows<{ n: string }>(
        pgx.admin,
        sql.raw(
          `select count(*) as n from ${t} where org_id = '${org}'${extra} and (${conds.join(" or ")})`,
        ),
      );
      out[t] = Number(rows[0]?.n ?? "0");
    }
    return out;
  };
  const eraseMarker = async (org: string) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select erasure_lock($1::uuid)", [org]);
      await c.query(
        `with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-' || $1 || '@example.test') returning id),
              r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                    select gen_random_uuid(), p.id, array[$1]::uuid[], $2, 'op', 'asked', '{}'::jsonb from p returning id)
         insert into org_content_erasures (org_id, erased_at, erasure_request_id)
         select $1::uuid, now(), r.id from r`,
        [org, "ef".repeat(32)],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
  };
  const asOwner = async (statements: string[]): Promise<void> => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      for (const s of statements) await c.query(s);
      await c.query("commit");
    } catch (e) {
      await c.query("rollback");
      throw e;
    } finally {
      c.release();
    }
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    // The free-text error below is a row of before 0124 (ADR-028 §2.5): its closed-code CHECK is
    // NOT VALID, so such rows stay. Written without it, then the CHECK is back as 0124 adds it.
    // 0124's own text, so the re-added CHECK cannot drift from the migration.
    const [errorCheck] = await queryRows<{ def: string }>(
      pgx.admin,
      sql`select pg_get_constraintdef(oid) as def from pg_constraint
          where conname = 'outbox_deliveries_error_known'`,
    );
    const errorCheckDef = (errorCheck?.def ?? "").replace(/ NOT VALID$/, "");
    if (!errorCheckDef.startsWith("CHECK")) throw new Error("0124's CHECK is missing");
    await pgx.admin.execute(
      sql`alter table outbox_deliveries drop constraint outbox_deliveries_error_known`,
    );
    A = await delegatedTenant(pgx, "A", 100_000_000n);
    B = await delegatedTenant(pgx, "B", 100_000_000n);
    for (const t of [A, B]) {
      const s = await startDelegated(app, t, t.keys[0]);
      await reportDelegated(app, s, "failed");
      await withOrg(pgx.admin, t.org, async (tx) => {
        await tx.insert(actionSnapshots).values({
          orgId: t.org,
          actionId: s.action,
          schemaVersion: "levyrail.action.v1",
          content: { title: `words of ${t.org}` },
          hash: hex(`snap:${t.org}`),
        });
        await tx.insert(policies).values({
          orgId: t.org,
          document: { schema: "levyrail.policy.v9", note: `policy of ${t.org}` },
          documentHash: hex(`policy:${t.org}`),
          createdByUserId: t.user,
        });
        await tx.insert(costAlerts).values({
          orgId: t.org,
          operationId: s.op,
          kind: "usage_mismatch",
          data: { secret: t.org },
        });
        await tx.execute(
          sql`insert into vat_info_blocks (action_id, version, org_id, block, as_of, rates_snapshot_id)
              values (${s.action}::uuid, 1, ${t.org}::uuid, '{"customer_country":"PL"}'::jsonb, now(), 'rates-1')`,
        );
      });
      await setWalletLimit(app, t.org, t.user, {
        network: "eip155:8453",
        asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        wallet: "0x1111111111111111111111111111111111111111",
        maxPerPayment: 5n,
        maxPerDay: null,
        maxPerMonth: null,
        allowedRecipients: ["0x2222222222222222222222222222222222222222"],
      });
      // ADR-028 §2.1: the author is a person with role admin or owner (0124).
      const author = await createUser(pgx.admin, t.org, "webhook author");
      await withOrg(app, t.org, async (tx) => {
        await registerWebhookEndpoint(
          tx,
          kek,
          t.org,
          "https://hooks.example/h",
          ["com.levyrail.test"],
          author,
        );
        await enqueueEvent(
          tx,
          t.org,
          { id: uuidv7(), type: "com.levyrail.test", data: { o: t.org } },
          NOW,
        );
        await tx.execute(
          sql`insert into outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, status_code, error, recorded_at)
              select gen_random_uuid(), d.org_id, d.outbox_event_id, d.endpoint_id, d.seq + 1, d.attempt, 'failed', 500, 'ECONNREFUSED hooks.example', now()
              from outbox_deliveries d where d.org_id = ${t.org}::uuid limit 1`,
        );
      });
      await setKillSwitch(app, t.org, {
        userId: t.user,
        scope: "org",
        apiKeyId: null,
        state: "on",
        reason: `stop, says ${t.org}`,
      });
      await pgx.adminPool.query("select lock_account($1::uuid, 'operator', 'erasure request')", [
        t.org,
      ]);
    }
    await pgx.admin.execute(
      sql.raw(
        `alter table outbox_deliveries add constraint outbox_deliveries_error_known ${errorCheckDef} not valid`,
      ),
    );
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the catalog names the content columns; their tables keep the append-only trigger; the fixture fills them", async () => {
    const rows = await queryRows<{ t: string; args: string }>(
      pgx.admin,
      sql`select c.tbl as t,
                 string_agg(c.col || case when c.kind = 'plain' then '' else '=' || c.kind end, ','
                            order by c.pos) as args
          from erasure_columns c group by c.tbl order by 1`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.t, r.args]))).toEqual(CATALOG);
    // Each of them still has the one append-only trigger for UPDATE and DELETE, and it is the
    // function every other ledger uses: the exception lives in that function, not beside it.
    const guarded = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select o.tgrelid::regclass::text as t from pg_trigger o
          where o.tgfoid = 'reject_append_only_change'::regproc
            and o.tgtype & 1 > 0 and o.tgtype & 2 > 0 and o.tgtype & 16 > 0 and o.tgtype & 8 > 0
            and o.tgrelid::regclass::text in (select tbl from erasure_columns)
          order by 1`,
    );
    expect(guarded.map((r) => r.t)).toEqual(Object.keys(CATALOG).sort());
    // The catalog itself is the owner's and append-only.
    await expectDbError(
      withOrg(app, A.org, (tx) => tx.execute(sql`select 1 from erasure_columns`)),
      /permission denied/,
    );
    await expectDbError(
      pgx.admin.execute(sql`delete from erasure_columns where tbl = 'action_snapshots'`),
      /append-only/,
    );
    await expectDbError(
      pgx.admin.execute(sql`update erasure_columns set kind = 'plain' where tbl = 'users'`),
      /append-only/,
    );
    const before = await leftovers(A.org);
    for (const t of FILLED) expect(before[t], t).toBeGreaterThan(0);
    const fns = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*) as n from pg_proc p where p.proname in ('erasure_change_ok', 'erasure_tombstone', 'erasure_redact')
            and (has_function_privilege('levyrail_app', p.oid, 'execute')
              or has_function_privilege('public', p.oid, 'execute'))`,
    );
    expect(fns[0]?.n).toBe("0");
  });

  it("without the org's marker nothing is replaced, whatever the setting says", async () => {
    await expectDbError(
      pgx.admin.execute(sql`select * from erasure_redact(${A.org}::uuid)`),
      /erasure: the content of .* is not marked as erased/,
    );
    await expectDbError(
      asOwner([
        "select set_config('levyrail.erasure', 'on', true)",
        `update action_snapshots set content = '{"erased":true}'::jsonb where org_id = '${A.org}'`,
      ]),
      /append-only/,
    );
    expect((await leftovers(A.org)).action_snapshots).toBeGreaterThan(0);
  });

  it("with the marker: only the tombstone, only the content columns, only under the setting, only for the owner", async () => {
    await eraseMarker(A.org);
    const on = "select set_config('levyrail.erasure', 'on', true)";
    const tomb = `'{"erased":true}'::jsonb`;
    // No setting.
    await expectDbError(
      asOwner([`update action_snapshots set content = ${tomb} where org_id = '${A.org}'`]),
      /append-only/,
    );
    // Another value.
    await expectDbError(
      asOwner([on, `update action_snapshots set content = '{}'::jsonb where org_id = '${A.org}'`]),
      /append-only/,
    );
    // Another column with it.
    await expectDbError(
      asOwner([
        on,
        `update action_snapshots set content = ${tomb}, hash = repeat('0', 64) where org_id = '${A.org}'`,
      ]),
      /append-only/,
    );
    await expectDbError(
      asOwner([on, `update action_events set to_status = 'SUCCEEDED' where org_id = '${A.org}'`]),
      /append-only/,
    );
    // A row of an org that is not erased.
    await expectDbError(
      asOwner([on, `update action_snapshots set content = ${tomb} where org_id = '${B.org}'`]),
      /append-only/,
    );
    // A value that was never there stays absent.
    for (const [t, c, v] of [
      ["outbox_deliveries", "error", "'erased'"],
      ["action_events", "reason", "'erased'"],
      ["wallet_limit_events", "before", tomb],
    ] as const) {
      await expectDbError(
        asOwner([on, `update ${t} set ${c} = ${v} where org_id = '${A.org}' and ${c} is null`]),
        /append-only/,
      );
    }
    // Delete, with the setting.
    await expectDbError(
      asOwner([on, `delete from action_snapshots where org_id = '${A.org}'`]),
      /append-only/,
    );
    // The runtime role has no UPDATE on these tables: the setting gives it nothing.
    await expectDbError(
      withOrg(app, A.org, async (tx) => {
        await tx.execute(sql.raw(on));
        await tx.execute(
          sql.raw(`update action_snapshots set content = ${tomb} where org_id = '${A.org}'`),
        );
      }),
      /permission denied|append-only/,
    );
    expect((await leftovers(A.org)).action_snapshots).toBeGreaterThan(0);
  });

  it("erasure_redact replaces every content value of A and nothing else; B is bit for bit the same", async () => {
    const bBefore = await sums(B.org, false);
    const aShape = await sums(A.org, true);
    const counts = await queryRows<{ tbl: string; rows: string }>(
      pgx.admin,
      sql`select tbl, rows from erasure_redact(${A.org}::uuid) order by tbl`,
    );
    expect(counts.map((c) => c.tbl)).toEqual(Object.keys(CATALOG).sort());
    for (const t of FILLED)
      expect(Number(counts.find((c) => c.tbl === t)?.rows), t).toBeGreaterThan(0);

    const left = await leftovers(A.org);
    expect(left).toEqual(Object.fromEntries(Object.keys(CATALOG).map((t) => [t, 0])));
    // Ids, hashes, statuses, sequence numbers, times, amounts: unchanged.
    expect(await sums(A.org, true)).toEqual(aShape);
    expect(await sums(B.org, false)).toEqual(bBefore);

    // The operator's reason of the account lock is not the customer's content.
    const reasons = await queryRows<{ actor_kind: string; reason: string }>(
      pgx.admin,
      sql`select actor_kind, reason from kill_switches where org_id = ${A.org}::uuid order by seq`,
    );
    expect(reasons).toEqual([
      { actor_kind: "user", reason: "erased" },
      { actor_kind: "operator", reason: "erasure request" },
    ]);
    // The stored hash of the snapshot still is what was approved.
    const snap = await queryRows<{ hash: string; content: unknown }>(
      pgx.admin,
      sql`select hash, content from action_snapshots where org_id = ${A.org}::uuid and hash = ${hex(`snap:${A.org}`)}`,
    );
    expect(snap).toEqual([{ hash: hex(`snap:${A.org}`), content: { erased: true } }]);
  });

  it("a second run changes nothing; afterwards the tables are append-only again for everyone", async () => {
    const again = await queryRows<{ rows: string }>(
      pgx.admin,
      sql`select rows from erasure_redact(${A.org}::uuid)`,
    );
    expect(again.every((r) => r.rows === "0")).toBe(true);
    // The setting does not outlive the function, even inside the caller's transaction.
    await expectDbError(
      asOwner([
        `select count(*) from erasure_redact('${A.org}')`,
        // A no-op the guard would let through if the setting were still on.
        `update action_events set data = data where org_id = '${A.org}'`,
      ]),
      /append-only/,
    );
    await expectDbError(
      asOwner([
        `select count(*) from erasure_redact('${A.org}')`,
        `update action_snapshots set content = '{"erased":true}'::jsonb where org_id = '${B.org}'`,
      ]),
      /append-only/,
    );
    await expectDbError(
      pgx.admin.execute(sql`delete from action_events where org_id = ${A.org}::uuid`),
      /append-only/,
    );
    await expectDbError(
      withOrg(app, A.org, (tx) => tx.execute(sql`select * from erasure_redact(${A.org}::uuid)`)),
      /permission denied/,
    );
  });
});
