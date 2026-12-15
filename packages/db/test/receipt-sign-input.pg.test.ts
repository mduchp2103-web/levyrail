// REAL POSTGRES: migration 0116, the builder of the signed payload (ADR-018a §2.5, ADR-018 §2).
// receipt_sign_input gives the claim holder of a signing job the allowlisted fields of its action,
// every time formatted as the payload carries it; the checks are the rows the latest verification
// cites, in byte order of (checked_at, check, result). It refuses another org's job, a lost claim,
// a non-signing job, a sandbox action and an erased org (LRR02). Tenants A and B (a site each),
// C for the erasure.
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  type Db,
  apiKeys,
  cmsDrafts,
  cmsSites,
  jobs,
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

type K = "A" | "B" | "C";
type Claim = { job_id: string; claim_token: string; action_id: string };

describePg("receipt_sign_input (0116, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant>;
  /** A second site of A and of B, whose base_url host is public (the fixture's `*.example` is not). */
  const pub = {} as Record<"A" | "B", { site: string; url: string; host: string }>;
  const PUBLIC = {
    A: { url: "https://Blog.Shop-A.com/wp", host: "blog.shop-a.com" },
    B: { url: "https://news.b-shop.org:8443/", host: "news.b-shop.org" },
  };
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
          postId: String(300 + i),
        })),
      );
      ten[k] = t;
    }
    for (const k of ["A", "B"] as const) {
      const [site] = await pgx.admin
        .insert(cmsSites)
        .values({
          orgId: ten[k].org,
          kind: "wordpress",
          baseUrl: PUBLIC[k].url,
          credentialRef: "WP_DEMO",
        })
        .returning({ id: cmsSites.id });
      const id = site?.id ?? "";
      await pgx.admin.insert(cmsDrafts).values(
        Array.from({ length: 6 }, (_, i) => ({
          orgId: ten[k].org,
          siteId: id,
          postId: String(400 + i),
        })),
      );
      pub[k] = { site: id, ...PUBLIC[k] };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A managed action that reached DISPATCHING. */
  const dispatching = async (k: K, site?: string) => {
    const t = site === undefined ? ten[k] : { ...ten[k], site };
    const w = await withOrg(app, t.org, (tx) => workflow(tx, t, `w${String(++n)}`));
    const a = await withOrg(app, t.org, (tx) => action(tx, t, w, `i${String(n)}`));
    await withOrg(app, t.org, (tx) => authorize(tx, t, a));
    await withOrg(app, t.org, (tx) => queue(tx, t, a));
    await withOrg(app, t.org, (tx) => move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING"));
    return a;
  };
  /** The worker's claim of the action's queued receipt_sign job. */
  const claimOf = async (k: K, actionId: string): Promise<Claim> => {
    const got = await withOrg(pgx.worker, ten[k].org, (tx) =>
      queryRows<Claim>(
        tx,
        sql`select job_id, claim_token, action_id
            from claim_jobs(50, clock_timestamp(), 600, array['receipt_sign'])`,
      ),
    );
    const mine = got.find((c) => c.action_id === actionId);
    if (mine === undefined) throw new Error("no receipt_sign job was claimed for the action");
    return mine;
  };
  const input = (k: K, c: Pick<Claim, "job_id" | "claim_token">, db: Db = pgx.worker) =>
    withOrg(db, ten[k].org, (tx) =>
      queryRows<{ p: unknown }>(
        tx,
        sql`select receipt_sign_input(${c.job_id}::uuid, ${c.claim_token}::uuid) as p`,
      ),
    ).then((r) => r[0]?.p);
  /** Formats a stored time from its text form, independently of the function under test. */
  const stored = async (q: ReturnType<typeof sql>) => {
    const [r] = await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local timezone = 'UTC'`);
      return queryRows<{ t: string | null }>(tx, q);
    });
    if (r?.t == null) return null;
    // "2027-03-04 10:00:01.123456+00" → "2027-03-04T10:00:01.123Z" (truncated, padded).
    const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?\+00$/.exec(r.t);
    if (m === null) throw new Error(`unexpected time ${r.t}`);
    return `${m[1] ?? ""}T${m[2] ?? ""}.${(m[3] ?? "").padEnd(3, "0").slice(0, 3)}Z`;
  };
  /** A verification run recorded by the worker, with the given checks. */
  const verified = async (k: K, actionId: string, cs: CheckOutcome[]) => {
    const t = ten[k];
    const [j] = await withOrg(app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the verify job was not claimed");
    await withOrg(pgx.worker, t.org, (tx) =>
      recordVerification(
        tx,
        { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId },
        cs,
        new Date(T0.getTime() + 5000),
      ),
    );
  };
  const at = (ms: number) => new Date(T0.getTime() + ms);
  const urlCheck = (result: CheckOutcome["result"], ms: number): CheckOutcome => ({
    check: "public_url",
    result,
    ...(result === "pass" ? { addressClass: "public" as const } : {}),
    evidence: { url: "https://a.example/p/1" },
    checkedAt: at(ms),
  });
  const rest = (result: CheckOutcome["result"], ms: number): CheckOutcome => ({
    check: "rest_readback",
    result,
    evidence: { status: "publish" },
    checkedAt: at(ms),
  });

  it("builds the allowlisted fields of a verified action; the checks are the latest run's, in byte order of (checked_at, check, result)", async () => {
    const a = await dispatching("A");
    await move(pgx.admin, ten.A.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
    // An earlier run with other rows: none of them is in the payload.
    await verified("A", a.id, [rest("unknown", 100), urlCheck("unknown", 100)]);
    // The latest run: the time order (rest_readback first) differs from the label order.
    await verified("A", a.id, [urlCheck("pass", 2123), rest("pass", 1999)]);
    const c = await claimOf("A", a.id);
    const p = await input("A", c);
    const closedAt = await stored(
      sql`select closed_at::text as t from actions where id = ${a.id}::uuid`,
    );
    expect(closedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(p).toEqual({
      schema: "levyrail.signed_receipt.v1",
      action_id: a.id,
      type: a.type,
      snapshot: { hash: a.snapshotHash },
      execution: { status: "SUCCEEDED", closed_at: closedAt },
      verification: {
        status: "VERIFIED",
        evidence_level: "verified",
        checks: [
          { check: "rest_readback", result: "pass", checked_at: at(1999).toISOString() },
          { check: "public_url", result: "pass", checked_at: at(2123).toISOString() },
        ],
      },
    });
    // The site's host (`a.example`) is not public: no target, never null or {}.
    expect(Object.keys(p as object)).not.toContain("target");
    // The same instant: the label decides, then the result; equal entries are both kept.
    const b = await dispatching("B");
    await move(pgx.admin, ten.B.org, b.id, "execution", "DISPATCHING", "SUCCEEDED");
    await verified("B", b.id, [
      rest("unknown", 500),
      urlCheck("fail", 500),
      urlCheck("pass", 500),
      urlCheck("pass", 500),
    ]);
    const pb = (await input("B", await claimOf("B", b.id))) as {
      verification: { checks: unknown };
    };
    const t500 = at(500).toISOString();
    expect(pb.verification.checks).toEqual([
      { check: "public_url", result: "fail", checked_at: t500 },
      { check: "public_url", result: "pass", checked_at: t500 },
      { check: "public_url", result: "pass", checked_at: t500 },
      { check: "rest_readback", result: "unknown", checked_at: t500 },
    ]);
  });

  it("target.host is the public host of the action's site, the same in every content of the action, for each tenant", async () => {
    for (const k of ["A", "B"] as const) {
      const a = await dispatching(k, pub[k].site);
      await move(pgx.admin, ten[k].org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
      const first = (await input(k, await claimOf(k, a.id))) as Record<string, unknown>;
      expect(first.target).toEqual({ host: pub[k].host });
      // The verification changes the content (a new version will be signed); the host stays.
      await verified(k, a.id, [rest("pass", 300), urlCheck("pass", 301)]);
      const second = (await input(k, await claimOf(k, a.id))) as Record<string, unknown>;
      expect(second.verification).not.toEqual(first.verification);
      expect(second.target).toEqual(first.target);
    }
    // Each tenant's payload names its own site only.
    expect(pub.A.host).not.toBe(pub.B.host);
  });

  it("the site host rule: lower case, no port, https only, no user info, public hosts only", async () => {
    const rows = await queryRows<{ u: string; h: string | null }>(
      pgx.admin,
      sql`select u, receipt_link_host(u) as h from unnest(array[
            'https://Blog.Shop-A.com/wp', 'https://news.b-shop.org:8443/', 'https://shop.example/',
            'http://blog.shop-a.com/', 'https://user@blog.shop-a.com/', 'https://10.0.0.1/',
            'https://8.8.8.8/x', 'https://xn--bcher-kva.de/', 'https://bücher.de/',
            'https://intranet.corp/', 'https://blog.shop-a.com./', 'https://a.com:99999/',
            'https://a.com:65535/', 'https://100.64.0.1/', 'https://100.63.255.255/',
            'https://172.15.0.1/', 'https://172.16.0.1/', 'https://172.31.255.255/',
            'https://172.32.0.1/', 'https://169.254.1.1/', 'https://192.0.2.1/',
            'https://198.18.0.1/', 'https://198.20.0.1/', 'https://224.0.0.1/',
            'https://08.8.8.8/', 'https://a.0x1f/', 'https://a.123/', 'https://a.b1/',
            ${`https://${"a".repeat(63)}.com/`}, ${`https://${"a".repeat(64)}.com/`},
            ${`https://${["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(59)].join(".")}.com/`}]) as u`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.u, r.h]))).toEqual({
      "https://Blog.Shop-A.com/wp": "blog.shop-a.com",
      "https://news.b-shop.org:8443/": "news.b-shop.org",
      "https://shop.example/": null,
      "http://blog.shop-a.com/": null,
      "https://user@blog.shop-a.com/": null,
      "https://10.0.0.1/": null,
      "https://8.8.8.8/x": "8.8.8.8",
      "https://xn--bcher-kva.de/": "xn--bcher-kva.de",
      "https://bücher.de/": null,
      "https://intranet.corp/": null,
      "https://blog.shop-a.com./": null,
      "https://a.com:99999/": null,
      "https://a.com:65535/": "a.com",
      "https://100.64.0.1/": null,
      "https://100.63.255.255/": "100.63.255.255",
      "https://172.15.0.1/": "172.15.0.1",
      "https://172.16.0.1/": null,
      "https://172.31.255.255/": null,
      "https://172.32.0.1/": "172.32.0.1",
      "https://169.254.1.1/": null,
      "https://192.0.2.1/": null,
      "https://198.18.0.1/": null,
      "https://198.20.0.1/": "198.20.0.1",
      "https://224.0.0.1/": null,
      "https://08.8.8.8/": null,
      "https://a.0x1f/": null,
      "https://a.123/": null,
      "https://a.b1/": "a.b1",
      [`https://${"a".repeat(63)}.com/`]: `${"a".repeat(63)}.com`,
      [`https://${"a".repeat(64)}.com/`]: null,
      // 63+1+63+1+63+1+59+4 = 255 characters of host: over 253.
      [`https://${["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(59)].join(".")}.com/`]:
        null,
    });
  });

  it("a key's issuer obeys the contract's ReceiptIssuer: labels of at most 63 characters, 267 in all", async () => {
    const { createHash, generateKeyPairSync } = await import("node:crypto");
    const key = () => {
      const raw = Buffer.from(
        generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x ?? "",
        "base64url",
      );
      return {
        raw,
        kid: `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`,
      };
    };
    const add = (issuer: string) => {
      const k = key();
      return pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
        k.kid,
        k.raw,
        issuer,
      ]);
    };
    const l63 = "a".repeat(63);
    await add(`https://${l63}.example.com`);
    await expectDbError(
      add(`https://${"a".repeat(64)}.example.com`),
      /receipt_signing_keys_issuer/,
    );
    // Four 63-character labels and a 2-character one: 257 characters of host, 269 in all (over 267).
    await expectDbError(
      add(`https://${[l63, l63, l63, l63, "ab"].join(".")}:443`),
      /receipt_signing_keys_issuer/,
    );
  });

  it("the order is byte order of the formatted strings: not the stored times, not the database's collation", async () => {
    const a = await dispatching("A");
    await move(pgx.admin, ten.A.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
    const [j] = await withOrg(app, ten.A.org, (tx) =>
      tx
        .insert(jobs)
        .values({ orgId: ten.A.org, kind: "verify", actionId: a.id, runAfter: T0 })
        .returning(),
    );
    const [v] = (
      await queryRows<{ job_id: string; claim_token: string }>(
        pgx.worker,
        sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
      )
    ).filter((r) => r.job_id === j?.id);
    // All four within one millisecond. Stored-time order would put rest_readback first; byte
    // order of the equal formatted times leaves the labels to decide, and in "C" '_' (0x5f)
    // sorts before 'b' (0x62), which a linguistic collation would not do.
    const row = (check: string, micros: string) => ({
      check,
      result: "pass",
      address_class: check === "public_url" ? "public" : null,
      evidence: {},
      checked_at: `2027-03-04T10:00:00.${micros}Z`,
    });
    const checks = [
      row("rest_readback", "123000"),
      row("public_url", "123900"),
      row("ab", "123500"),
      row("a_b", "123600"),
    ];
    await withOrg(pgx.worker, ten.A.org, (tx) =>
      tx.execute(
        sql`select record_verification(${v?.job_id}::uuid, ${v?.claim_token}::uuid,
              ${JSON.stringify(checks)}::jsonb, ${T0.toISOString()}::timestamptz)`,
      ),
    );
    const p = (await input("A", await claimOf("A", a.id))) as {
      verification: { checks: { check: string; checked_at: string }[] };
    };
    expect(p.verification.checks.map((c) => `${c.checked_at} ${c.check}`)).toEqual([
      "2027-03-04T10:00:00.123Z a_b",
      "2027-03-04T10:00:00.123Z ab",
      "2027-03-04T10:00:00.123Z public_url",
      "2027-03-04T10:00:00.123Z rest_readback",
    ]);
  });

  it("a time with no payload form is refused, never signed as null or a false date", async () => {
    for (const t of ["infinity", "-infinity", "0001-03-01 BC", "10000-01-01 00:00:00+00"])
      await expectDbError(
        queryRows(pgx.admin, sql`select receipt_time(${t}::timestamptz)`),
        /has no payload form/,
      );
    await expectDbError(
      queryRows(pgx.admin, sql`select receipt_time(null)`),
      /has no payload form/,
    );
    // The edges of the range still format.
    const [r] = await queryRows<{ lo: string; hi: string }>(
      pgx.admin,
      sql`select receipt_time('0001-01-01 00:00:00+00') as lo,
                 receipt_time('9999-12-31 23:59:59.999999+00') as hi`,
    );
    expect(r).toEqual({ lo: "0001-01-01T00:00:00.000Z", hi: "9999-12-31T23:59:59.999Z" });
  });

  it("an action whose execution is not closed is not read, even if a job exists", async () => {
    const a = await dispatching("B");
    await pgx.admin.insert(jobs).values({
      orgId: ten.B.org,
      kind: "receipt_sign",
      actionId: a.id,
      runAfter: new Date(Date.now() - 1000),
    });
    await expectDbError(input("B", await claimOf("B", a.id)), /the execution is not closed/);
  });

  it("an UNKNOWN execution has closed_at null; a FAILED one has its time; no verification gives NOT_CHECKED and no checks", async () => {
    const u = await dispatching("A");
    await move(pgx.admin, ten.A.org, u.id, "execution", "DISPATCHING", "UNKNOWN");
    const pu = (await input("A", await claimOf("A", u.id))) as Record<string, unknown>;
    expect(pu.execution).toEqual({ status: "UNKNOWN", closed_at: null });
    expect(pu.verification).toEqual({ status: "NOT_CHECKED", evidence_level: null, checks: [] });
    const f = await dispatching("B");
    await move(pgx.admin, ten.B.org, f.id, "execution", "DISPATCHING", "FAILED");
    const pf = (await input("B", await claimOf("B", f.id))) as Record<string, unknown>;
    const closedAt = await stored(
      sql`select closed_at::text as t from actions where id = ${f.id}::uuid`,
    );
    expect(closedAt).not.toBeNull();
    expect(pf.execution).toEqual({ status: "FAILED", closed_at: closedAt });
  });

  it("a delegated report's evidence level is in the payload", async () => {
    const s = await startDelegated(app, ten.B, ten.B.keys[0]);
    await reportDelegated(app, s, "succeeded");
    const p = (await input("B", await claimOf("B", s.action))) as Record<string, unknown>;
    expect(p.execution).toMatchObject({ status: "SUCCEEDED" });
    expect(p.verification).toEqual({
      status: "NOT_CHECKED",
      evidence_level: "self_reported",
      checks: [],
    });
  });

  it("times are truncated to milliseconds, never rounded", async () => {
    const [r] = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select receipt_time('2027-03-04 14:00:00.9995+00'::timestamptz) as t`,
    );
    expect(r?.t).toBe("2027-03-04T14:00:00.999Z");
    const [z] = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select receipt_time('2027-03-04 23:59:59.999999+02'::timestamptz) as t`,
    );
    expect(z?.t).toBe("2027-03-04T21:59:59.999Z");
  });

  it("only the claim holder of a signing job of its own org reads it; no API session can", async () => {
    const a = await dispatching("A");
    await move(pgx.admin, ten.A.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
    const c = await claimOf("A", a.id);
    // A lost claim.
    await expectDbError(input("A", { ...c, claim_token: crypto.randomUUID() }), /claim/i);
    // Org B's worker session does not see A's job.
    await expectDbError(input("B", c), /only a signing job is read/);
    // An API session (A's own) cannot execute it at all.
    await expectDbError(input("A", c, app), /permission denied for function receipt_sign_input/);
    // A claimed job of another kind.
    const [v] = await withOrg(app, ten.A.org, (tx) =>
      tx
        .insert(jobs)
        .values({ orgId: ten.A.org, kind: "verify", actionId: a.id, runAfter: T0 })
        .returning(),
    );
    const [vc] = (
      await queryRows<{ job_id: string; claim_token: string }>(
        pgx.worker,
        sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
      )
    ).filter((r) => r.job_id === v?.id);
    expect(vc).toBeDefined();
    await expectDbError(
      input("A", { job_id: vc?.job_id ?? "", claim_token: vc?.claim_token ?? "" }),
      /only a signing job is read/,
    );
    // The holder still reads it after all of that.
    expect(await input("A", c)).toMatchObject({ action_id: a.id });
  });

  it("only the worker role may execute receipt_sign_input; no runtime role may execute the builder or its helpers", async () => {
    const rows = await queryRows<{ fn: string; role: string; run: boolean }>(
      pgx.admin,
      sql`select f.fn, r.rolname::text as role, has_function_privilege(r.oid, f.fn, 'EXECUTE') as run
            from pg_roles r,
                 unnest(array['receipt_sign_input(uuid,uuid)', 'receipt_payload_core(uuid)',
                              'receipt_time(timestamptz)', 'receipt_public_host(text)',
                              'receipt_link_host(text)']) as f(fn)
           where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker')
           order by 1, 2`,
    );
    expect(rows.filter((r) => r.run)).toEqual([
      { fn: "receipt_sign_input(uuid,uuid)", role: "levyrail_worker", run: true },
    ]);
    expect(rows).toHaveLength(20);
  });

  it("a sandbox action is not signed even if a job exists", async () => {
    const [k] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: ten.B.org,
        prefix: "lr_test_rsisbx01",
        secretHash: hex("rsi-sandbox"),
        scopes: ["actions:write"],
        agentId: ten.B.agent,
        sandbox: true,
      })
      .returning({ id: apiKeys.id });
    const [box] = await withOrg(app, ten.B.org, (tx) =>
      queryRows<{ id: string }>(tx, sql`select ensure_sandbox_budget('USD', 10000::numeric) as id`),
    );
    const sb = await startDelegated(app, { ...ten.B, budget: box?.id ?? "" }, k?.id ?? "", {
      sandbox: true,
    });
    await reportDelegated(app, sb, "succeeded");
    // No job is queued for it (0115); only the table owner could insert one.
    await pgx.admin.insert(jobs).values({
      orgId: ten.B.org,
      kind: "receipt_sign",
      actionId: sb.action,
      runAfter: new Date(Date.now() - 1000),
    });
    await expectDbError(input("B", await claimOf("B", sb.action)), /this action is not signed/);
  });

  it("a signing job claimed after its org's erasure reads nothing (LRR02 receipt_org_erased)", async () => {
    const t = ten.C;
    const a = await dispatching("C");
    await move(pgx.admin, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
    // The dispatch job ends as the worker ends it, so only the signing job is open.
    await withOrg(pgx.worker, t.org, (tx) =>
      tx.execute(
        sql`select finish_job(c.job_id, 'done', c.claim_token)
            from claim_jobs(50, ${T0.toISOString()}::timestamptz, 600, array['dispatch']) c`,
      ),
    );
    const [p] = await queryRows<{ id: string }>(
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
      [p?.id],
    );
    const c = await claimOf("C", a.id);
    let code = "";
    try {
      await input("C", c);
    } catch (err) {
      for (let e: unknown = err; e instanceof Error; e = e.cause)
        code ||= (e as { code?: string }).code ?? "";
    }
    expect(code).toBe("LRR02");
    // A's payload is untouched by C's erasure.
    const own = await dispatching("A");
    await move(pgx.admin, ten.A.org, own.id, "execution", "DISPATCHING", "SUCCEEDED");
    expect(await input("A", await claimOf("A", own.id))).toMatchObject({ action_id: own.id });
  });

  // The shared vectors of #1394 (C3, tests/contract/fixtures/signed-receipts/public-host.json) are
  // the definition of the public-host rule: the SQL port must give every one of them (C4
  // 7724390471). Read from that one file only; at least 100 vectors, as the file itself requires.
  it("receipt_public_host gives exactly the shared vectors' answers", async () => {
    const file = JSON.parse(
      readFileSync(
        new URL(
          "../../../tests/contract/fixtures/signed-receipts/public-host.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as {
      minimum: number;
      vectors: { input: string | null; public: string | null; why: string }[];
    };
    expect(file.vectors.length).toBeGreaterThanOrEqual(100);
    expect(file.vectors.length).toBeGreaterThanOrEqual(file.minimum);
    const got = await queryRows<{ i: number; host: string | null }>(
      pgx.admin,
      sql`select (v.n - 1)::int as i, receipt_public_host(v.x->>'input') as host
            from jsonb_array_elements(${JSON.stringify(file.vectors)}::jsonb) with ordinality v(x, n)
           order by v.n`,
    );
    expect(got.map((r) => [file.vectors[r.i]?.why, r.host])).toEqual(
      file.vectors.map((v) => [v.why, v.public]),
    );
  });
});
