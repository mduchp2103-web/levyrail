// REAL POSTGRES, ADR-010 §2.11 point 4: the rest of the text a caller chose is erased with its org.
// The objects of verifications, the provider and request id of self-reported usage, the transaction
// of an x402 report become tombstones, and the connector evidence keys go. Two orgs: the other one is
// byte for byte the same.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { reportExecutionResult, withOrg } from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type StartedAction, startDelegated } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

const NAME = "jane@example.test";

describePg("the caller's text is erased (real Postgres)", () => {
  let pgx: FreshPostgres;
  let A: Org;
  let B: Org;
  let w: ReturnType<typeof verificationWorld>;
  let late: StartedAction;

  const TABLES = ["verifications", "usage_records", "x402_reports", "connector_evidence_keys"];
  /** Every row of `org` in the four tables, as text. */
  const all = async (org: string) => {
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const t of TABLES)
      out[t] = (
        await pgx.adminPool.query<{ r: Record<string, unknown> }>(
          `select to_jsonb(x) as r from ${t} x where org_id = $1 order by to_jsonb(x)::text`,
          [org],
        )
      ).rows.map((x) => x.r);
    return out;
  };
  const report = (t: Org, s: StartedAction, ids: string[]) =>
    withOrg(pgx.app, t.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: s.key,
        outcome: "succeeded",
        externalActionId: null,
        cost: {
          state: "reported",
          items: ids.map((id) => ({
            provider: `agent of ${NAME}`,
            providerRequestId: id,
            amountMicros: "1",
          })),
        },
        idempotencyKey: `r-${s.action}`,
        fingerprint: hex(s.action),
      }),
    );
  /** Rows only a long flow makes, put in with the triggers off. */
  const raw = (text: string, values: unknown[]) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      const parts = text.split(/\$\d/);
      const q = sql.raw(parts[0] ?? "");
      parts.slice(1).forEach((p, i) => q.append(sql`${values[i]}`).append(sql.raw(p)));
      await tx.execute(q);
    });
  const reportId = async (action: string) =>
    (
      await queryRows<{ id: string }>(
        pgx.admin,
        sql`select id from execution_reports where action_id = ${action}::uuid`,
      )
    )[0]?.id ?? "";
  const X402 = `insert into x402_reports (report_id, org_id, action_id, network, asset, payer, pay_to, amount, transaction, mismatch)
    values ($1::uuid, $2::uuid, $3::uuid, 'eip155:8453', '0x${"1".repeat(40)}', '0x${"2".repeat(40)}', '0x${"3".repeat(40)}', 5, $4, '{}')`;
  const KEY = `insert into connector_evidence_keys (org_id, provider, object_id, action_id, verification_result_id)
    values ($1::uuid, 'notion', $2, $3::uuid, gen_random_uuid())`;
  const mark = async (org: string) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select erasure_lock($1::uuid)", [org]);
      await c.query(
        `with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-' || $1 || '@example.test') returning id),
              r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                    select gen_random_uuid(), p.id, array[$1]::uuid[], $2, 'op', 'asked', '{}'::jsonb from p returning id)
         insert into org_content_erasures (org_id, erased_at, erasure_request_id) select $1::uuid, now(), r.id from r`,
        [org, "ef".repeat(32)],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
  };
  const redact = async (org: string) => {
    const r = await queryRows<{ tbl: string; rows: string }>(
      pgx.admin,
      sql`select 'keys:' || tbl as tbl, rows from erasure_redact_keys(${org}::uuid)
          union all select tbl, rows from erasure_redact(${org}::uuid)`,
    );
    return Object.fromEntries(r.map((x) => [x.tbl, Number(x.rows)]));
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Ect");
    [A, B] = await w.pair();
    for (const t of [A, B]) {
      const s = await startDelegated(pgx.app, t, t.keys[0]);
      await report(t, s, [`invoice of ${NAME}`, "req-2"]);
      const v = await w.create(t);
      await raw(`update verifications set object_key = $1 where id = $2::uuid`, [NAME, v.id]);
      await w.create(t);
      await raw(X402, [await reportId(s.action), t.org, s.action, `0xabc-${NAME}`]);
      await raw(KEY, [t.org, NAME, s.action]);
      // the provider's own id of a call Levyrail made
      await raw(
        `insert into usage_records (id, org_id, operation_id, provider, provider_request_id, input_tokens, output_tokens, recorded_at)
         values (gen_random_uuid(), $1::uuid, gen_random_uuid(), 'anthropic', $2, 1, 1, now())`,
        [t.org, `msg_${t.org}`],
      );
    }
    // a reported id that names an older row's tombstone
    const [older] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id from usage_records where org_id = ${A.org}::uuid and provider_request_id = 'req-2'`,
    );
    const s = await startDelegated(pgx.app, A, A.keys[0]);
    await report(A, s, ["x"]);
    await raw(
      `update usage_records set provider = $1, provider_request_id = $1 where org_id = $2::uuid and provider_request_id = 'x'`.replace(
        /\$1, provider_request_id = \$1 where org_id = \$2/,
        "$1, provider_request_id = $2 where org_id = $3",
      ),
      [`erased:${older?.id ?? ""}`, `erased:${older?.id ?? ""}`, A.org],
    );
    late = await startDelegated(pgx.app, A, A.keys[0]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("each caller's string of A goes, the other columns of A and all of B stay", async () => {
    const [a, b] = [await all(A.org), await all(B.org)];
    expect(JSON.stringify(a)).toContain(NAME);
    await mark(A.org);
    expect(await redact(A.org)).toMatchObject({
      "keys:verification_objects": 2,
      "keys:connector_evidence_keys": 1,
      "keys:early": 1,
      usage_records: 2,
      x402_reports: 1,
    });
    const after = await all(A.org);
    expect(JSON.stringify(after)).not.toContain(NAME);
    expect(after["connector_evidence_keys"]).toEqual([]);
    const tomb = (r: Record<string, unknown>) => `erased:${String(r["id"] ?? r["report_id"])}`;
    const expected: typeof a = {
      ...a,
      connector_evidence_keys: [],
      verifications: (a["verifications"] ?? []).map((r) => ({
        ...r,
        idempotency_key: tomb(r),
        object_id: tomb(r),
        object_key: r["object_key"] === null ? null : tomb(r),
      })),
      usage_records: (a["usage_records"] ?? []).map((r) =>
        r["source"] === "provider" ? r : { ...r, provider: tomb(r), provider_request_id: tomb(r) },
      ),
      x402_reports: (a["x402_reports"] ?? []).map((r) => ({ ...r, transaction: tomb(r) })),
    };
    const byId = (x: typeof a) =>
      Object.fromEntries(
        Object.entries(x).map(([t, rows]) => [
          t,
          [...rows].sort((p, q) => tomb(p).localeCompare(tomb(q))),
        ]),
      );
    expect(byId(after)).toEqual(byId(expected));
    expect(await all(B.org)).toEqual(b);
  });

  it("a second run changes nothing", async () => {
    const before = await all(A.org);
    expect(Object.values(await redact(A.org)).every((n) => n === 0)).toBe(true);
    expect(await all(A.org)).toEqual(before);
  });

  it("what is stored after the erasure keeps no string of the caller", async () => {
    await report(A, late, [NAME]);
    const v = await w.create(A);
    expect(await w.verification(v.id)).toMatchObject({ object_id: `erased:${v.id}` });
    expect(JSON.stringify(await all(A.org))).not.toContain(NAME);
    const id = await reportId(late.action);
    await pgx.adminPool.query(X402, [id, A.org, late.action, NAME]);
    const rows = (await all(A.org))["x402_reports"] ?? [];
    expect(rows.find((r) => r["report_id"] === id)?.["transaction"]).toBe(`erased:${id}`);
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        // the row's result would have to be a real one; only the guard is under test
        await tx.execute(
          sql`alter table connector_evidence_keys disable trigger connector_evidence_keys_same_org`,
        );
        await tx.execute(
          sql`insert into connector_evidence_keys (org_id, provider, object_id, action_id, verification_result_id)
              values (${A.org}::uuid, 'notion', 'new', ${late.action}::uuid, ${randomUUID()}::uuid)`,
        );
      }),
      /content_erased/,
    );
  });

  it("the guards let only the erasure of an erased org through", async () => {
    const change = (on: boolean, q: string) =>
      pgx.admin.transaction(async (tx) => {
        if (on) await tx.execute(sql`set local levyrail.erasure = 'on'`);
        await tx.execute(sql.raw(q));
      });
    const [vA] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id from verifications where org_id = ${A.org}::uuid limit 1`,
    );
    const cases: [boolean, string, RegExp][] = [];
    for (const on of [true, false])
      cases.push(
        [on, `delete from connector_evidence_keys where org_id = '${B.org}'`, /append-only/],
        [on, `update usage_records set provider = 'erased:' || id where org_id = '${B.org}'`, /append-only/], // prettier-ignore
        [on, `update x402_reports set transaction = 'erased:' || report_id where org_id = '${B.org}'`, /append-only/], // prettier-ignore
        [on, `update verifications set object_id = 'erased:' || id where org_id = '${B.org}'`, /only the verdict/], // prettier-ignore
        [on, `update verifications set object_key = 'erased:' || id where org_id = '${B.org}' and object_key is not null`, /object key is written once/], // prettier-ignore
        // of an erased org too: another value, or another column with it
        [on, `update verifications set object_id = 'new' where id = '${vA?.id ?? ""}'`, /only the verdict/], // prettier-ignore
      );
    cases.push([true, `delete from x402_reports where org_id = '${A.org}'`, /append-only/]);
    for (const [on, q, why] of cases) await expectDbError(change(on, q), why);
  });
});
