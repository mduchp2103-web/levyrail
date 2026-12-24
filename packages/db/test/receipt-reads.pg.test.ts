// REAL POSTGRES: migration 0119 and the readers of `packages/db/src/receipt-signatures.ts` (ADR-018a
// §2.4 "Reads"; ADR-018 §2 `signatures[]` and `unsigned_reason`, §7; interface agreed with C2 on
// #278). `listReceiptSignatures` lists one action's own rows under the org's row-level security;
// `receipt_unsigned_reason` says why the current content is not signed (or null), with the writer's
// rules. Tenants A and B, each with its own site (and its own sandbox key for the sandbox case).
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  apiKeys,
  cmsDrafts,
  cmsSites,
  jobs,
  listReceiptSignatures,
  receiptUnsignedReason,
  recordVerification,
  withOrg,
} from "../src/index.js";
import { T0, action, authorize, hex, move, queue, workflow } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B" | "C" | "D";
type Claim = { job_id: string; claim_token: string; action_id: string };
type Key = { kid: string; raw: Buffer; priv: KeyObject };
type Json = null | string | number | Json[] | { [k: string]: Json };

const ISS = "https://api.reads.example";
const ISS_LATER = "https://api.reads-later.example";
const ISS_NONE = "https://api.reads-none.example";
const ISS_PAST = "https://api.reads-past.example";

const jcs = (v: Json): string =>
  Array.isArray(v)
    ? `[${v.map(jcs).join(",")}]`
    : v !== null && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${jcs(v[k] ?? null)}`)
          .join(",")}}`
      : JSON.stringify(v);
const newKey = (): Key => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const h = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return { kid: `lr-202612-${h}`, raw, priv: privateKey };
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest();

describePg("receipt reads (0119, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<K, DelegatedTenant>;
  const key1 = newKey();
  const key2 = newKey();
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const t = await delegatedTenant(pgx, k, 100_000_000n);
      await pgx.admin.insert(cmsDrafts).values(
        Array.from({ length: 40 }, (_, i) => ({
          orgId: t.org,
          siteId: t.site,
          postId: String(500 + i),
        })),
      );
      ten[k] = t;
    }
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      key1.kid,
      key1.raw,
      ISS,
    ]);
    await pgx.adminPool.query(
      "select add_receipt_signing_key($1, $2, $3, now() + interval '25 hours')",
      [key2.kid, key2.raw, ISS],
    );
    await pgx.adminPool.query(`begin;
      alter table receipt_signing_keys disable trigger user;
      update receipt_signing_keys set activated_at = now() - interval '1 minute' where kid = '${key2.kid}';
      alter table receipt_signing_keys enable trigger user;
      commit;`);
    // An issuer whose first key activates only tomorrow: every action here is older than it.
    const later = newKey();
    await pgx.adminPool.query(
      "select add_receipt_signing_key($1, $2, $3, now() + interval '25 hours')",
      [later.kid, later.raw, ISS_LATER],
    );
  });
  afterAll(async () => {
    await pgx.close();
  });

  const dispatching = async (k: K) => {
    const t = ten[k];
    const w = await withOrg(pgx.app, t.org, (tx) => workflow(tx, t, `w${String(++n)}`));
    const a = await withOrg(pgx.app, t.org, (tx) => action(tx, t, w, `s${String(n)}`));
    await withOrg(pgx.app, t.org, (tx) => authorize(tx, t, a));
    await withOrg(pgx.app, t.org, (tx) => queue(tx, t, a));
    await withOrg(pgx.app, t.org, (tx) =>
      move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING"),
    );
    return a.id;
  };
  const succeeded = async (k: K) => {
    const a = await dispatching(k);
    await move(pgx.admin, ten[k].org, a, "execution", "DISPATCHING", "SUCCEEDED");
    return a;
  };
  /** Claims every due job of the kind (claim_jobs is cross-org) and returns this action's. */
  const claimOf = async (k: K, actionId: string, kind = "receipt_sign"): Promise<Claim> => {
    const got = await withOrg(pgx.worker, ten[k].org, (tx) =>
      queryRows<Claim>(
        tx,
        sql`select job_id, claim_token, action_id from claim_jobs(1000, clock_timestamp(), 600, array[${kind}])`,
      ),
    );
    const mine = got.find((c) => c.action_id === actionId);
    if (mine === undefined) throw new Error(`no ${kind} job was claimed for the action`);
    return mine;
  };
  /** Signs the action's current content at `version` with `key` through the writer. */
  const signNow = async (k: K, c: Claim, version: number, key: Key) => {
    const [p] = await withOrg(pgx.worker, ten[k].org, (tx) =>
      queryRows<{ p: Record<string, Json> }>(
        tx,
        sql`select receipt_sign_input(${c.job_id}::uuid, ${c.claim_token}::uuid) as p`,
      ),
    );
    const payload = Buffer.from(
      jcs({ ...(p?.p ?? {}), iss: ISS, receipt_version: version }),
      "utf8",
    );
    await withOrg(pgx.worker, ten[k].org, (tx) =>
      tx.execute(
        sql`select record_receipt_signature(${c.job_id}::uuid, ${c.claim_token}::uuid, ${payload},
              ${sha(payload)}, ${key.kid}, ${sign(null, payload, key.priv)}, clock_timestamp())`,
      ),
    );
  };
  const resign = async (k: K, actionId: string, version: number, key: Key) => {
    await pgx.admin
      .insert(jobs)
      .values({
        orgId: ten[k].org,
        kind: "receipt_resign",
        actionId,
        runAfter: new Date(Date.now() - 1000),
      })
      .onConflictDoNothing();
    await signNow(k, await claimOf(k, actionId, "receipt_resign"), version, key);
  };
  const verified = async (k: K, actionId: string, checks: CheckOutcome[]) => {
    const t = ten[k];
    const [j] = await withOrg(pgx.app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const [v] = (
      await queryRows<{ job_id: string; claim_token: string }>(
        pgx.worker,
        sql`select job_id, claim_token from claim_jobs(1000, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
      )
    ).filter((r) => r.job_id === j?.id);
    await withOrg(pgx.worker, t.org, (tx) =>
      recordVerification(
        tx,
        { jobId: v?.job_id ?? "", claimToken: v?.claim_token ?? "", orgId: t.org, actionId },
        checks,
        new Date(T0.getTime() + 2000),
      ),
    );
  };
  const oneCheck = (result: CheckOutcome["result"]): CheckOutcome[] => [
    {
      check: "rest_readback",
      result,
      evidence: { status: "publish" },
      checkedAt: new Date(T0.getTime() + 1000),
    },
  ];
  /** Setup only, as the owner with the jobs guard off: no signing job of the action is pending. */
  const noSigningJob = async (actionId: string) => {
    await pgx.adminPool.query(`begin;
      alter table jobs disable trigger user;
      update jobs set status = 'cancelled', lease_until = null, claim_token = null
       where action_id = '${actionId}' and kind in ('receipt_sign', 'receipt_resign')
         and status in ('queued', 'claimed');
      alter table jobs enable trigger user;
      commit;`);
  };
  /** The SQLSTATE a query failed with. */
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      for (let e: unknown = err; e instanceof Error; e = e.cause) {
        const c = (e as { code?: string }).code;
        if (c !== undefined) return c;
      }
      return "no-code";
    }
    return "ok";
  };
  const reason = (k: K, actionId: string, issuer = ISS) =>
    withOrg(pgx.app, ten[k].org, (tx) => receiptUnsignedReason(tx, actionId, issuer));
  const list = (k: K, actionId: string) =>
    withOrg(pgx.app, ten[k].org, (tx) => listReceiptSignatures(tx, actionId));

  it("lists one action's own signatures, newest version first, then oldest signed_at; another org sees none", async () => {
    const a = await succeeded("A");
    await signNow("A", await claimOf("A", a), 1, key1);
    await resign("A", a, 1, key2);
    await verified("A", a, oneCheck("pass"));
    await signNow("A", await claimOf("A", a), 2, key1);
    const b = await succeeded("B");
    await signNow("B", await claimOf("B", b), 1, key1);

    const rows = await list("A", a);
    expect(rows.map((r) => [r.receiptVersion, r.kid])).toEqual([
      [2, key1.kid],
      [1, key1.kid],
      [1, key2.kid],
    ]);
    expect(rows[1]?.signedAt.getTime()).toBeLessThanOrEqual(rows[2]?.signedAt.getTime() ?? 0);
    for (const r of rows) {
      expect(r.signature).toHaveLength(64);
      const body = JSON.parse(Buffer.from(r.payload).toString("utf8")) as {
        action_id: string;
        receipt_version: number;
      };
      expect([body.action_id, body.receipt_version]).toEqual([a, r.receiptVersion]);
    }
    // Each org reads only its own action's rows; the other org's action id gives nothing.
    expect((await list("B", b)).map((r) => r.receiptVersion)).toEqual([1]);
    expect(await list("B", a)).toEqual([]);
    expect(await list("A", b)).toEqual([]);
    // Signed and current: no reason, in each tenant.
    expect(await reason("A", a)).toBeNull();
    expect(await reason("B", b)).toBeNull();
  });

  it("not signed yet, then signed (null), then moved with a newer basis (not signed yet), then drift (held for review)", async () => {
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k);
      expect(await reason(k, a)).toBe("not_signed_yet");
      const c = await claimOf(k, a);
      expect(await reason(k, a)).toBe("not_signed_yet");
      await signNow(k, c, 1, key1);
      expect(await reason(k, a)).toBeNull();
      // A newer basis with the same content leaves the content signed (ADR-018 §2): setup only, as
      // the owner, the stored basis moves behind the action's.
      await pgx.adminPool.query(`begin;
        alter table receipt_signatures disable trigger user;
        update receipt_signatures set basis_event_seq = basis_event_seq - 1 where action_id = '${a}';
        alter table receipt_signatures enable trigger user;
        commit;`);
      const [basis] = await queryRows<{ newer: boolean }>(
        pgx.admin,
        sql`select (select max(seq) from action_events where action_id = ${a}::uuid)
                     > (select basis_event_seq from receipt_signatures where action_id = ${a}::uuid) as newer`,
      );
      expect(basis?.newer).toBe(true);
      expect(await reason(k, a)).toBeNull();
      await verified(k, a, oneCheck("pass"));
      expect(await reason(k, a)).toBe("not_signed_yet");
      // Beside an older signature the reason is never before_signing_started, whatever the issuer.
      expect(await reason(k, a, ISS_NONE)).toBe("not_signed_yet");
      // Setup only, as the owner: the stored basis moves ahead of the action's, so the moved
      // content now has no newer basis, which the writer refuses as drift (LRR05).
      await pgx.adminPool.query(`begin;
        alter table receipt_signatures disable trigger user;
        update receipt_signatures set basis_event_seq = basis_event_seq + 100 where action_id = '${a}';
        alter table receipt_signatures enable trigger user;
        commit;`);
      expect(await reason(k, a)).toBe("held_for_review");
      // The same drifted action through the writer (C4 7745660600, condition 1): the pending
      // signing job of the verification is refused as drift, and nothing is stored.
      const drift = await claimOf(k, a);
      expect(await code(signNow(k, drift, 2, key1))).toBe("LRR05");
      expect((await list(k, a)).map((r) => r.receiptVersion)).toEqual([1]);
      expect(await reason(k, a)).toBe("held_for_review");
    }
  });

  it("content the builder cannot form (a time with no payload form) reads held_for_review, and the writer refuses it too (C4 S1)", async () => {
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k);
      const other = await succeeded(k);
      // Setup only, as the owner with the guards off: a closed time no verifier would accept.
      await pgx.adminPool.query(`begin;
        alter table actions disable trigger user;
        update actions set closed_at = 'infinity' where id = '${a}';
        alter table actions enable trigger user;
        commit;`);
      expect(await reason(k, a)).toBe("held_for_review");
      expect(await reason(k, a, ISS_NONE)).toBe("held_for_review");
      // Only that action: another action of the org is answered as usual.
      expect(await reason(k, other)).toBe("not_signed_yet");
      // The writer's input refuses the same content: nothing can be signed for it.
      expect(await code(signNow(k, await claimOf(k, a), 1, key1))).toBe("23514");
      expect(await list(k, a)).toEqual([]);
    }
  });

  it("the size limit counts this issuer and the next receipt_version: 16384 bytes is not held, 16385 is", async () => {
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k);
      const at = new Date(T0.getTime() + 1000);
      await verified(
        k,
        a,
        // 170 real checks: under 16 KiB with a short issuer, so the issuer's length decides.
        Array.from({ length: 170 }, (_, i) => ({
          check: i % 2 === 0 ? ("rest_readback" as const) : ("http_check" as const),
          result: "unknown" as const,
          evidence: { status: "publish" },
          checkedAt: at,
        })),
      );
      const [base] = await queryRows<{ n: number }>(
        pgx.admin,
        sql`select octet_length(receipt_jcs(receipt_payload_core(${a}::uuid)
                || jsonb_build_object('iss', '', 'receipt_version', 1))) as n`,
      );
      const n = Number(base?.n);
      expect(n).toBeGreaterThan(10_000);
      expect(n).toBeLessThan(16_000);
      // The issuer is a plain ASCII string: each character is one byte of the payload.
      expect(await reason(k, a, "x".repeat(16_384 - n))).toBe("not_signed_yet");
      expect(await reason(k, a, "x".repeat(16_385 - n))).toBe("held_for_review");
    }
  });

  it("before signing started: no pending signing job, and no key of this issuer yet or the action's last change is older than its first key", async () => {
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k);
      // Closing the execution queued a receipt_sign job (0115): it is signed once a key is usable
      // (ADR-018a §2.5), so it is not signed yet, whatever the issuer.
      for (const iss of [ISS, ISS_LATER, ISS_NONE]) {
        expect(await reason(k, a, iss)).toBe("not_signed_yet");
      }
      // Setup only, as the owner: no signing job is pending any more (an action closed before
      // signing jobs existed has none).
      await noSigningJob(a);
      expect(await reason(k, a, ISS_LATER)).toBe("before_signing_started");
      expect(await reason(k, a, ISS_NONE)).toBe("before_signing_started");
      expect(await reason(k, a, ISS)).toBe("not_signed_yet");
    }
    // An issuer whose first key was activated after the action's last change.
    const old = await succeeded("A");
    await noSigningJob(old);
    expect(await reason("A", old, ISS_PAST)).toBe("before_signing_started");
    const past = newKey();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      past.kid,
      past.raw,
      ISS_PAST,
    ]);
    expect(await reason("A", old, ISS_PAST)).toBe("before_signing_started");
    // An open execution has no payload form and no signing job yet.
    const open = await dispatching("B");
    expect(await reason("B", open)).toBe("not_signed_yet");
    expect(await reason("B", open, ISS_NONE)).toBe("before_signing_started");
  });

  it("a sandbox action says sandbox, in each tenant", async () => {
    for (const k of ["A", "B"] as const) {
      const t = ten[k];
      const [key] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: t.org,
          prefix: `lr_test_rrdsbx0${k.toLowerCase()}`,
          secretHash: hex(`rrd-sandbox-${k}`),
          scopes: ["actions:write"],
          agentId: t.agent,
          sandbox: true,
        })
        .returning({ id: apiKeys.id });
      const [box] = await withOrg(pgx.app, t.org, (tx) =>
        queryRows<{ id: string }>(
          tx,
          sql`select ensure_sandbox_budget('USD', 10000::numeric) as id`,
        ),
      );
      const sb = await startDelegated(pgx.app, { ...t, budget: box?.id ?? "" }, key?.id ?? "", {
        sandbox: true,
      });
      await reportDelegated(pgx.app, sb, "succeeded");
      expect(await reason(k, sb.action)).toBe("sandbox");
    }
  });

  /**
   * What one call reads, from this transaction's own table counters (pg_stat_xact_user_tables):
   * per table, the sequential scans and the rows fetched. Sequential scans are off, so a scan
   * that remains has no index path at all.
   */
  const readsOf = (k: K, actionId: string, issuer: string) =>
    withOrg(pgx.app, ten[k].org, async (tx) => {
      type S = { t: string; s: number; r: number };
      const stats = () =>
        queryRows<S>(
          tx,
          sql`select relname::text as t, seq_scan::int as s,
                     (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int as r
                from pg_stat_xact_user_tables`,
        );
      await tx.execute(sql`set local enable_seqscan = off`);
      await tx.execute(sql`set local enable_indexonlyscan = off`);
      await tx.execute(sql`set local enable_bitmapscan = off`);
      await tx.execute(sql`set local plan_cache_mode = force_custom_plan`);
      const before = new Map((await stats()).map((x) => [x.t, x]));
      const got = await receiptUnsignedReason(tx, actionId, issuer);
      const used: Record<string, { seq: number; rows: number }> = {};
      for (const x of await stats()) {
        const b = before.get(x.t);
        const seq = x.s - (b?.s ?? 0);
        const rows = x.r - (b?.r ?? 0);
        if (seq !== 0 || rows !== 0) used[x.t] = { seq, rows };
      }
      return { reason: got, used };
    });

  it("reads one action and one site, with no statistics and then fresh ones: the plans may change, what the reads fetch does not (0130)", async () => {
    const probe = {} as Record<"A" | "B", string>;
    for (const k of ["A", "B"] as const) {
      // Signed, then verified: the call builds the content (site lookup and latest verification).
      const a = await succeeded(k);
      await signNow(k, await claimOf(k, a), 1, key1);
      await verified(k, a, oneCheck("pass"));
      probe[k] = a;
    }
    const measure = async (analyze: boolean) => {
      if (analyze) await pgx.admin.execute(sql`analyze`);
      const out: Record<string, unknown> = {};
      for (const k of ["A", "B"] as const) {
        const m = await readsOf(k, probe[k], ISS);
        expect(m.reason).toBe("not_signed_yet");
        // One site; the latest seq and the latest verification event: one event each.
        expect(m.used.cms_sites).toEqual({ seq: 0, rows: 1 });
        expect(m.used.action_events).toEqual({ seq: 0, rows: 2 });
        out[k] = m;
      }
      return out;
    };
    // First with the statistics there are: none yet, as this case runs before any ANALYZE of this
    // file (and a run takes seconds, well inside autovacuum's first minute). Then fresh ones.
    const first = await measure(false);
    // More sites and more actions in both orgs, signed and verified.
    for (const k of ["A", "B"] as const) {
      await pgx.admin.insert(cmsSites).values(
        Array.from({ length: 8 }, (_, i) => ({
          orgId: ten[k].org,
          kind: "wordpress",
          baseUrl: `https://more-${k.toLowerCase()}-${i}.reads.example`,
          credentialRef: "WP_DEMO",
        })),
      );
      for (let i = 0; i < 10; i++) {
        const o = await succeeded(k);
        await signNow(k, await claimOf(k, o), 1, key1);
        await verified(k, o, oneCheck("pass"));
      }
    }
    expect(await measure(true)).toEqual(first);
  });

  it("reads one action only: what a call reads does not grow with other actions of either org (C4 7745660600, condition 2)", async () => {
    const probe = {} as Record<"A" | "B", { moved: string; fresh: string }>;
    for (const k of ["A", "B"] as const) {
      // Signed, then verified: the content moved, so the call builds it and reads the basis.
      const moved = await succeeded(k);
      await signNow(k, await claimOf(k, moved), 1, key1);
      await verified(k, moved, oneCheck("pass"));
      // Never signed, no job pending, an issuer without keys: the before_signing_started path.
      const fresh = await succeeded(k);
      await noSigningJob(fresh);
      probe[k] = { moved, fresh };
    }
    const measure = async () => {
      const out: unknown[] = [];
      for (const k of ["A", "B"] as const) {
        out.push(await readsOf(k, probe[k].moved, ISS));
        out.push(await readsOf(k, probe[k].fresh, ISS_NONE));
      }
      return out;
    };
    await pgx.admin.execute(sql`analyze`);
    const first = await measure();
    // The probes take the paths meant, and the counters do count: no early return, no empty
    // measurement passing as "nothing grew".
    expect(first.map((m) => (m as { reason: unknown }).reason)).toEqual([
      "not_signed_yet",
      "before_signing_started",
      "not_signed_yet",
      "before_signing_started",
    ]);
    for (const m of first) {
      const used = (m as { used: Record<string, { rows: number }> }).used;
      expect(used.actions?.rows ?? 0).toBeGreaterThan(0);
      expect(used.action_events?.rows ?? 0).toBeGreaterThan(0);
    }
    // Many more actions in both orgs, signed, verified, with jobs and events of their own.
    for (let i = 0; i < 10; i++) {
      for (const k of ["A", "B"] as const) {
        const o = await succeeded(k);
        await signNow(k, await claimOf(k, o), 1, key1);
        await verified(k, o, oneCheck("pass"));
        await succeeded(k);
      }
    }
    for (const k of ["A", "B"] as const) await noSigningJob(probe[k].fresh);
    await pgx.admin.execute(sql`analyze`);
    expect(await measure()).toEqual(first);
  });

  it("an erased org's action gets no reason at all (LRR02), so its receipt is not served; the other org is unchanged (C4 7745660600, condition 3)", async () => {
    // Two tenants of their own: the erasure marker stays for the rest of the file.
    for (const k of ["C", "D"] as const) {
      const t = await delegatedTenant(pgx, k, 100_000_000n);
      await pgx.admin.insert(cmsDrafts).values(
        Array.from({ length: 4 }, (_, i) => ({
          orgId: t.org,
          siteId: t.site,
          postId: String(900 + i),
        })),
      );
      ten[k] = t;
    }
    const signedIn = async (k: K) => {
      const a = await succeeded(k);
      await signNow(k, await claimOf(k, a), 1, key1);
      return a;
    };
    const [c1, d1] = [await signedIn("C"), await signedIn("D")];
    const [c2, d2] = [await succeeded("C"), await succeeded("D")];
    expect([await reason("C", c1), await reason("C", c2)]).toEqual([null, "not_signed_yet"]);
    // The marker `erase_account()` leaves (triggers off: its request row needs a person).
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
            values (${ten.C.org}::uuid, now(), gen_random_uuid())`,
      );
    });
    // Another org still learns nothing about the erasure: no such action, not LRR02.
    expect(await code(reason("D", c1))).toBe("P0002");
    for (const a of [c1, c2]) {
      expect(await code(reason("C", a))).toBe("LRR02");
      expect(await code(reason("C", a, ISS_NONE))).toBe("LRR02");
    }
    expect([await reason("D", d1), await reason("D", d2)]).toEqual([null, "not_signed_yet"]);
  });

  it("refuses another org's action and a missing issuer; only the app role (and the worker, by inheritance) may call it", async () => {
    const a = await succeeded("A");
    await expectDbError(reason("B", a), /no such action/);
    await expectDbError(
      withOrg(pgx.app, ten.A.org, (tx) =>
        tx.execute(sql`select receipt_unsigned_reason(${a}::uuid, null)`),
      ),
      /no issuer/,
    );
    const rows = await queryRows<{ role: string; run: boolean }>(
      pgx.admin,
      sql`select r.rolname::text as role,
                 has_function_privilege(r.oid, 'receipt_unsigned_reason(uuid,text)', 'EXECUTE') as run
            from pg_roles r
           where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker')
           order by 1`,
    );
    expect(rows.filter((r) => r.run).map((r) => r.role)).toEqual([
      "levyrail_app",
      "levyrail_worker",
    ]);
  });
});
