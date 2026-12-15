// REAL POSTGRES: migration 0117, the writer of receipt_signatures (ADR-018a §2.4 steps 1–7; §4
// tests 2, 3 and 6 for the database). The worker reads receipt_sign_input, adds iss and
// receipt_version, canonicalizes, signs with Ed25519 and calls record_receipt_signature, which
// checks the claim, the bytes, the key, the content, the version and erasure, stores the row and
// ends the job. Tenants A and B (a public site each), C for the erasure.
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  type Db,
  cmsDrafts,
  cmsSites,
  jobs,
  recordVerification,
  withOrg,
} from "../src/index.js";
import { T0, action, authorize, move, queue, workflow } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B" | "C";
type Claim = { job_id: string; claim_token: string; action_id: string };
type Key = { kid: string; raw: Buffer; priv: KeyObject };
type Json = null | string | number | Json[] | { [k: string]: Json };

const ISS = "https://api.signer.example";
const HOUR = 3_600_000;

/** RFC 8785 for the payload's shapes: sorted keys, no spaces; strings and integers only. */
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

describePg("record_receipt_signature (0117, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant>;
  const site = {} as Record<"A" | "B", { id: string; host: string }>;
  const key1 = newKey();
  const key2 = newKey();
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B", "C"] as const) {
      const t = await delegatedTenant(pgx, k, 100_000_000n);
      await pgx.admin.insert(cmsDrafts).values(
        Array.from({ length: 12 }, (_, i) => ({
          orgId: t.org,
          siteId: t.site,
          postId: String(500 + i),
        })),
      );
      ten[k] = t;
    }
    const pub = {
      A: ["https://blog.a-shop.com/", "blog.a-shop.com"],
      B: ["https://www.b-news.org", "www.b-news.org"],
    };
    for (const k of ["A", "B"] as const) {
      const [s] = await pgx.admin
        .insert(cmsSites)
        .values({
          orgId: ten[k].org,
          kind: "wordpress",
          baseUrl: pub[k][0] ?? "",
          credentialRef: "WP_DEMO",
        })
        .returning({ id: cmsSites.id });
      await pgx.admin.insert(cmsDrafts).values(
        Array.from({ length: 6 }, (_, i) => ({
          orgId: ten[k].org,
          siteId: s?.id ?? "",
          postId: String(600 + i),
        })),
      );
      site[k] = { id: s?.id ?? "", host: pub[k][1] ?? "" };
    }
    // The first key of the issuer may be active at once; a second activates 24 hours after it is
    // added. Setup only, as the owner: key 2's activation is moved into the past with the guard off.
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
  });
  afterAll(async () => {
    await pgx.close();
  });

  const dispatching = async (k: K, siteId?: string) => {
    const t = siteId === undefined ? ten[k] : { ...ten[k], site: siteId };
    const w = await withOrg(app, t.org, (tx) => workflow(tx, t, `w${String(++n)}`));
    const a = await withOrg(app, t.org, (tx) => action(tx, t, w, `s${String(n)}`));
    await withOrg(app, t.org, (tx) => authorize(tx, t, a));
    await withOrg(app, t.org, (tx) => queue(tx, t, a));
    await withOrg(app, t.org, (tx) => move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING"));
    return a.id;
  };
  const succeeded = async (k: K, siteId?: string) => {
    const a = await dispatching(k, siteId);
    await move(pgx.admin, ten[k].org, a, "execution", "DISPATCHING", "SUCCEEDED");
    return a;
  };
  const claimOf = async (k: K, actionId: string, kind = "receipt_sign"): Promise<Claim> => {
    const got = await withOrg(pgx.worker, ten[k].org, (tx) =>
      queryRows<Claim>(
        tx,
        sql`select job_id, claim_token, action_id
            from claim_jobs(50, clock_timestamp(), 600, array[${kind}])`,
      ),
    );
    const mine = got.find((c) => c.action_id === actionId);
    if (mine === undefined) throw new Error(`no ${kind} job was claimed for the action`);
    return mine;
  };
  const input = async (k: K, c: Claim) =>
    (
      await withOrg(pgx.worker, ten[k].org, (tx) =>
        queryRows<{ p: Record<string, Json> }>(
          tx,
          sql`select receipt_sign_input(${c.job_id}::uuid, ${c.claim_token}::uuid) as p`,
        ),
      )
    )[0]?.p ?? {};
  /** What the worker would send: the payload's bytes, their hash and the signature. */
  const signed = (p: Record<string, Json>, version: number, key: Key = key1, iss = ISS) => {
    const payload = Buffer.from(jcs({ ...p, iss, receipt_version: version }), "utf8");
    return { payload, hash: sha(payload), kid: key.kid, sig: sign(null, payload, key.priv) };
  };
  const record = (
    k: K,
    c: Claim,
    s: { payload: Buffer; hash: Buffer; kid: string; sig: Buffer },
    db: Db = pgx.worker,
  ) =>
    withOrg(db, ten[k].org, (tx) =>
      queryRows<{ v: number }>(
        tx,
        sql`select record_receipt_signature(${c.job_id}::uuid, ${c.claim_token}::uuid, ${s.payload},
              ${s.hash}, ${s.kid}, ${s.sig}, clock_timestamp()) as v`,
      ),
    ).then((r) => r[0]?.v);
  /** The SQLSTATE of a refused call. */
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
    return "accepted";
  };
  const stored = (actionId: string) =>
    queryRows<{
      receipt_version: number;
      kid: string;
      payload: Buffer;
      basis_event_seq: number;
      basis_report_count: number;
    }>(
      pgx.admin,
      sql`select receipt_version, kid, payload, basis_event_seq, basis_report_count
          from receipt_signatures where action_id = ${actionId}::uuid order by receipt_version, kid`,
    );
  const jobStatus = async (id: string) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select status as s from jobs where id = ${id}::uuid`,
      )
    )[0]?.s;
  const verified = async (k: K, actionId: string, result: CheckOutcome["result"]) => {
    const t = ten[k];
    const [j] = await withOrg(app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const [v] = (
      await queryRows<{ job_id: string; claim_token: string }>(
        pgx.worker,
        sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
      )
    ).filter((r) => r.job_id === j?.id);
    const at = new Date(T0.getTime() + 1000);
    await withOrg(pgx.worker, t.org, (tx) =>
      recordVerification(
        tx,
        { jobId: v?.job_id ?? "", claimToken: v?.claim_token ?? "", orgId: t.org, actionId },
        [
          { check: "rest_readback", result, evidence: { status: "publish" }, checkedAt: at },
          {
            check: "public_url",
            result,
            ...(result === "pass" ? { addressClass: "public" as const } : {}),
            evidence: { url: "https://a.example/p/1" },
            checkedAt: at,
          },
        ],
        new Date(T0.getTime() + 2000),
      ),
    );
  };

  it("stores version 1 with its basis and ends the job; the same bytes may be signed by another key, never twice by one", async () => {
    const a = await succeeded("A");
    const c = await claimOf("A", a);
    const p = await input("A", c);
    const s = signed(p, 1);
    expect(await record("A", c, s)).toBe(1);
    expect(await jobStatus(c.job_id)).toBe("done");
    const [row] = await stored(a);
    const [basis] = await queryRows<{ seq: number }>(
      pgx.admin,
      sql`select max(seq)::int as seq from action_events where action_id = ${a}::uuid`,
    );
    expect(row).toMatchObject({
      receipt_version: 1,
      kid: key1.kid,
      basis_event_seq: basis?.seq,
      basis_report_count: 0,
    });
    expect(Buffer.from(row?.payload ?? [])).toEqual(s.payload);
    // A re-sign job (owner-inserted, as the ops function will) signs the same bytes with key 2.
    await pgx.admin.insert(jobs).values({
      orgId: ten.A.org,
      kind: "receipt_resign",
      actionId: a,
      runAfter: new Date(Date.now() - 1000),
    });
    const r = await claimOf("A", a, "receipt_resign");
    expect(await record("A", r, signed(p, 1, key2))).toBe(1);
    expect(await jobStatus(r.job_id)).toBe("done");
    expect((await stored(a)).map((x) => x.kid).sort()).toEqual([key1.kid, key2.kid].sort());
    // The same version, bytes and key again: already signed (LRR01), nothing more stored.
    const before = (await stored(a)).length;
    const again = await claimOrInsertResign("A", a);
    expect(await code(record("A", again, s))).toBe("LRR01");
    expect((await stored(a)).length).toBe(before);
  });

  /** A claimed re-sign job of the action, inserted by the owner when none is open. */
  const claimOrInsertResign = async (k: K, actionId: string) => {
    await pgx.admin
      .insert(jobs)
      .values({
        orgId: ten[k].org,
        kind: "receipt_resign",
        actionId,
        runAfter: new Date(Date.now() - 1000),
      })
      .onConflictDoNothing();
    return claimOf(k, actionId, "receipt_resign");
  };

  it("a newer content is version 2; the host of the site is the same in both signed versions, for each tenant", async () => {
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k, site[k].id);
      const c1 = await claimOf(k, a);
      const p1 = await input(k, c1);
      expect(await record(k, c1, signed(p1, 1))).toBe(1);
      await verified(k, a, "pass");
      const c2 = await claimOf(k, a);
      const p2 = await input(k, c2);
      expect(await record(k, c2, signed(p2, 2))).toBe(2);
      const rows = await stored(a);
      expect(rows.map((r) => r.receipt_version)).toEqual([1, 2]);
      const hosts = rows.map(
        (r) =>
          (JSON.parse(Buffer.from(r.payload).toString("utf8")) as { target?: { host: string } })
            .target,
      );
      expect(hosts).toEqual([{ host: site[k].host }, { host: site[k].host }]);
      // The second payload differs from the first only in what the verification changed.
      expect(p2.verification).not.toEqual(p1.verification);
    }
  });

  it("content that moved after the worker read it is refused (LRR03); the queued job signs the new content", async () => {
    const a = await succeeded("B");
    const c = await claimOf("B", a);
    const p = await input("B", c);
    await verified("B", a, "unknown");
    expect(await code(record("B", c, signed(p, 1)))).toBe("LRR03");
    expect(await stored(a)).toEqual([]);
    // Another field changed by hand in the payload is the same refusal: what was signed is checked.
    const forged = { ...p, type: "cms.delete_post" };
    expect(await code(record("B", c, signed(forged, 1)))).toBe("LRR03");
    // An extra top-level key, too.
    expect(await code(record("B", c, signed({ ...p, org_id: ten.B.org }, 1)))).toBe("LRR03");
  });

  it("a key that is unknown, not yet active, retired or of another issuer is refused (LRR04)", async () => {
    const a = await succeeded("A");
    const c = await claimOf("A", a);
    const p = await input("A", c);
    expect(await code(record("A", c, { ...signed(p, 1), kid: "lr-202612-00000000" }))).toBe(
      "LRR04",
    );
    expect(await code(record("A", c, signed(p, 1, key1, "https://api.other.example")))).toBe(
      "LRR04",
    );
    const later = newKey();
    await pgx.adminPool.query(
      "select add_receipt_signing_key($1, $2, $3, now() + interval '25 hours')",
      [later.kid, later.raw, ISS],
    );
    expect(await code(record("A", c, signed(p, 1, later)))).toBe("LRR04");
    const other = newKey();
    await pgx.adminPool.query(
      "select add_receipt_signing_key($1, $2, 'https://api.retired.example')",
      [other.kid, other.raw],
    );
    await pgx.adminPool.query("select retire_receipt_signing_key($1)", [other.kid]);
    expect(await code(record("A", c, signed(p, 1, other, "https://api.retired.example")))).toBe(
      "LRR04",
    );
    expect(await stored(a)).toEqual([]);
    // The holder can still sign it properly.
    expect(await record("A", c, signed(p, 1))).toBe(1);
  });

  it("malformed bytes are refused as plain errors and store nothing", async () => {
    const a = await succeeded("B");
    const c = await claimOf("B", a);
    const p = await input("B", c);
    const good = signed(p, 1);
    const text = good.payload.toString("utf8");
    const withBytes = (b: Buffer) => ({ ...good, payload: b, hash: sha(b) });
    const cases: [string, ReturnType<typeof signed>][] = [
      ["hash", { ...good, hash: Buffer.alloc(32) }],
      ["short signature", { ...good, sig: good.sig.subarray(0, 63) }],
      ["over 16 KiB", withBytes(Buffer.from(text.replace("{", `{"pad":"${"x".repeat(16_400)}",`)))],
      [
        "not UTF-8",
        withBytes(
          Buffer.concat([
            good.payload.subarray(0, 5),
            Buffer.from([0xff]),
            good.payload.subarray(5),
          ]),
        ),
      ],
      [
        "not ASCII",
        withBytes(Buffer.from(text.replace('"schema"', '"schéma":"x","schema"'), "utf8")),
      ],
      [
        "duplicate key",
        withBytes(Buffer.from(text.replace('{"action_id"', `{"action_id":"x","action_id"`))),
      ],
      [
        "version as 1e0",
        withBytes(Buffer.from(text.replace('"receipt_version":1', '"receipt_version":1e0'))),
      ],
      [
        "version 0",
        withBytes(Buffer.from(text.replace('"receipt_version":1', '"receipt_version":0'))),
      ],
      ["an array", withBytes(Buffer.from(`[${text}]`))],
    ];
    for (const [what, s] of cases) {
      const got = await code(record("B", c, s));
      expect([what, got]).toEqual([what, expect.not.stringMatching(/^(accepted|LRR0[1-5])$/)]);
    }
    expect(await stored(a)).toEqual([]);
    expect(await record("B", c, good)).toBe(1);
  });

  it("drift: a re-sign of the latest version with other bytes, or a version out of order, signs nothing", async () => {
    const a = await succeeded("A");
    const c1 = await claimOf("A", a);
    const p1 = await input("A", c1);
    expect(await record("A", c1, signed(p1, 1))).toBe(1);
    await verified("A", a, "unknown");
    // The re-sign job carries version 1's number but the content has moved: LRR05.
    const r = await claimOrInsertResign("A", a);
    const now = await input("A", r);
    expect(await code(record("A", r, signed(now, 1)))).toBe("LRR05");
    // A receipt_sign job may not skip a version.
    const c2 = await claimOf("A", a);
    const p2 = await input("A", c2);
    expect(await code(record("A", c2, signed(p2, 3)))).not.toMatch(/^(accepted|LRR0[1-5])$/);
    expect((await stored(a)).map((x) => x.receipt_version)).toEqual([1]);
    expect(await record("A", c2, signed(p2, 2))).toBe(2);
  });

  it("only the claim holder of its own org writes, and only the worker role may execute the writer", async () => {
    const a = await succeeded("A");
    const c = await claimOf("A", a);
    const s = signed(await input("A", c), 1);
    expect(await code(record("A", { ...c, claim_token: crypto.randomUUID() }, s))).not.toMatch(
      /^(accepted|LRR)/,
    );
    expect(await code(record("B", c, s))).not.toMatch(/^(accepted|LRR)/);
    expect(await code(record("A", c, s, app))).toBe("42501");
    const rows = await queryRows<{ role: string; run: boolean }>(
      pgx.admin,
      sql`select r.rolname::text as role,
                 has_function_privilege(r.oid,
                   'record_receipt_signature(uuid,uuid,bytea,bytea,text,bytea,timestamptz)', 'EXECUTE') as run
            from pg_roles r
           where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker')
           order by 1`,
    );
    expect(rows.filter((r) => r.run).map((r) => r.role)).toEqual(["levyrail_worker"]);
    expect(await stored(a)).toEqual([]);
    expect(await record("A", c, s)).toBe(1);
  });

  it("a job claimed after its org's erasure signs nothing and stores nothing (LRR02)", async () => {
    const t = ten.C;
    const a = await succeeded("C");
    const c = await claimOf("C", a);
    const p = await input("C", c);
    await withOrg(pgx.worker, t.org, (tx) =>
      tx.execute(
        sql`select finish_job(d.job_id, 'done', d.claim_token)
            from claim_jobs(50, ${T0.toISOString()}::timestamptz, 600, array['dispatch']) d`,
      ),
    );
    const [person] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'owner@c.example') returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${t.org}::uuid, 'owner', p.id from p returning person_id as id`,
    );
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [
      t.org,
    ]);
    await pgx.adminPool.query(
      "select class from erase_account($1::uuid, 'operator one', 'request', false)",
      [person?.id],
    );
    expect(await code(record("C", c, signed(p, 1)))).toBe("LRR02");
    expect(await stored(a)).toEqual([]);
    // Another tenant still signs.
    const b = await succeeded("B");
    const cb = await claimOf("B", b);
    expect(await record("B", cb, signed(await input("B", cb), 1))).toBe(1);
  });

  it("each tenant reads only its own signatures", async () => {
    const counts = async (k: "A" | "B") =>
      (
        await withOrg(app, ten[k].org, (tx) =>
          queryRows<{ orgs: string[] }>(
            tx,
            sql`select coalesce(array_agg(distinct org_id::text), '{}') as orgs from receipt_signatures`,
          ),
        )
      )[0]?.orgs;
    expect(await counts("A")).toEqual([ten.A.org]);
    expect(await counts("B")).toEqual([ten.B.org]);
  });

  void HOUR;
});
