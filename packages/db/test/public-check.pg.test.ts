// The functions of a check of a public page without an account (ADR-038, migration 0196), as the app
// and the worker call them, with two customer orgs beside it.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  claimPublicCheck,
  createPublicCheck,
  expirePublicChecks,
  newPublicVerificationId,
  PUBLIC_CHECK_ACTOR,
  PUBLIC_CHECK_ORG,
  type PublicCheckJob,
  type PublicCheckRecord,
  publicCheckResult,
  publicVerification,
  publicVerificationHost,
  recordPublicCheck,
  VerificationDbError,
  withdrawPublicCheck,
} from "../src/index.js";
import { describePg, type FreshPostgres, freshPostgres, queryRows } from "./pg.js";
import { H, type Org, verificationWorld } from "./verification-fixtures.js";

const TEXT = "The library is open today";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const ON = { on: true, leaseSeconds: 30 };

describePg("a check of a public page, the functions (ADR-038, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let a: Org;
  let b: Org;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "public-check-fns");
    [a, b] = await w.pair();
  }, 60_000);
  // Each case ends what it left waiting, so the lane is free for the next one.
  afterEach(async () => {
    await quiet(sql`update verification_jobs set lease_until = now() where status = 'claimed' and org_id = ${PUBLIC_CHECK_ORG}::uuid`); // prettier-ignore
    await claimPublicCheck(pgx.worker, { on: false, leaseSeconds: 30 });
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A write only the clock or another service would do (triggers off). */
  const quiet = (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });
  interface Made {
    id: string;
    publicId: string;
    secret: string;
  }
  const make = async (over: { url?: string; contains?: string } = {}): Promise<Made> => {
    const m = { id: randomUUID(), publicId: newPublicVerificationId(), secret: hash(randomBytes(32).toString("hex")) }; // prettier-ignore
    await createPublicCheck(pgx.app, {
      verificationId: m.id,
      publicId: m.publicId,
      url: over.url ?? `https://site${++n}.example.com/news`,
      contains: over.contains ?? TEXT,
      expectedSha256: H,
      secretSha256: m.secret,
    });
    return m;
  };
  const claim = async (): Promise<PublicCheckJob> => {
    const job = await claimPublicCheck(pgx.worker, ON);
    if (job === null) throw new Error("nothing to claim");
    return job;
  };
  const evidence = (status = 200) => ({ fetched_at: new Date().toISOString(), status, type: "text/html", bytes: 1200, address_class: "public", redirects: 0 }); // prettier-ignore
  const verified = (): PublicCheckRecord => ({ verdict: "VERIFIED", code: null, evidence: evidence(), checkedAt: new Date() }); // prettier-ignore
  const result = (m: Made) => publicCheckResult(pgx.app, m.publicId, m.secret);
  const events = async (id: string) =>
    (await w.rows("verification_events", id)).map((e) => String(e["type"]).split(".")[1]).sort();
  const KEY = Buffer.alloc(32, 1);
  const KID = `lr-202612-${createHash("sha256").update(KEY).digest("hex").slice(0, 8)}`;
  const sign = async (id: string) => {
    await quiet(sql`insert into receipt_signing_keys (kid, alg, crv, public_key, issuer, activated_at)
      values (${KID}, 'EdDSA', 'Ed25519', ${KEY}, 'https://levyrail.test', now()) on conflict do nothing`);
    await quiet(sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature, signed_at)
      select gen_random_uuid(), v.org_id, v.id, ${KID}, x.p, sha256(x.p), ${Buffer.alloc(64, 2)}, now()
        from verifications v, lateral (select convert_to(verification_payload_core(v.id)::text, 'UTF8') as p) x where v.id = ${id}::uuid`);
  };
  const age = (id: string, days: number) =>
    quiet(sql`update verifications set created_at = now() - make_interval(days => ${days}) where id = ${id}::uuid`); // prettier-ignore
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e instanceof VerificationDbError ? e.code : (e as Error).message;
    }
    return "accepted";
  };

  it("stores the check, its event and its job for the system organization, together", async () => {
    const m = await make({ url: "https://www.example.org/a" });
    expect(await w.verification(m.id)).toMatchObject({
      org_id: PUBLIC_CHECK_ORG,
      created_by_user_id: PUBLIC_CHECK_ACTOR,
      agent_id: null,
      object_id: null,
      state: "reading",
      payload: { contains: TEXT },
      public_check_url: "https://www.example.org/a",
      check_secret_sha256: m.secret,
    });
    expect(await events(m.id)).toEqual(["created"]);
    expect(await w.rows("verification_jobs", m.id)).toHaveLength(1);
    const r = await result(m);
    expect(r).toMatchObject({ verificationId: m.id, state: "reading", verdict: null, code: null });
    expect((r?.retentionUntil.getTime() ?? 0) - Date.now()).toBeGreaterThan(89.9 * 86_400_000);
    // a second use of the public id stores nothing
    const again = randomUUID();
    expect(await code(createPublicCheck(pgx.app, { verificationId: again, publicId: m.publicId, url: "https://b.example.org/", contains: TEXT, expectedSha256: H, secretSha256: H }))).toBe("23505"); // prettier-ignore
    expect(await w.rows("verification_events", again)).toEqual([]);
    for (const contains of ["too short", "x".repeat(501)])
      expect(await code(make({ contains }))).toBe("22023");
  });

  it("a refused host makes no check, nor does a name under it", async () => {
    await pgx.admin.execute(sql`insert into public_check_refused_hosts (host) values ('stay-away.com')`); // prettier-ignore
    const count = async () => (await queryRows<{ n: string }>(pgx.admin, sql`select count(*) as n from verifications`))[0]?.n; // prettier-ignore
    const before = await count();
    for (const host of ["stay-away.com", "www.stay-away.com", "a.b.stay-away.com"])
      expect(await code(make({ url: `https://${host}/x` })), host).toBe("host_refused");
    expect(await count()).toBe(before);
    expect(await code(make({ url: "https://not-stay-away.com/x" }))).toBe("accepted");
  });

  it("makes at most 50 of one host and 1,000 in all in 24 hours, also from callers at once", async () => {
    const many = async (k: number, url: (i: number) => string) => {
      const out = await Promise.all(Array.from({ length: k }, (_, i) => code(make({ url: url(i) })))); // prettier-ignore
      return { ok: out.filter((x) => x === "accepted").length, ceiling: out.filter((x) => x === "ceiling").length }; // prettier-ignore
    };
    // `www.` is the same site; a name under it is another
    expect(await many(56, (i) => `https://${i % 2 === 0 ? "www." : ""}busy.example.net/${String(i)}`)).toEqual({ ok: 50, ceiling: 6 }); // prettier-ignore
    expect(await code(make({ url: "https://quiet.example.net/" }))).toBe("accepted");
    const [had] = await queryRows<{ n: number }>(pgx.admin, sql`select count(*)::int as n from verifications where org_id = ${PUBLIC_CHECK_ORG}::uuid`); // prettier-ignore
    const left = 1000 - (had?.n ?? 0);
    await quiet(sql`insert into verifications (id, org_id, created_by_user_id, type, provider, since, tier, wait,
        idempotency_key, request_sha256, expected_sha256, state, verdict, code, decided_at, created_at, public_check_id, public_check_url, check_secret_sha256)
      select gen_random_uuid(), ${PUBLIC_CHECK_ORG}::uuid, ${PUBLIC_CHECK_ACTOR}::uuid, 'web.page_contains', 'web', now(), 'lite', 'sync',
        'user:' || ${PUBLIC_CHECK_ACTOR} || ':' || i, ${H}, ${H}, 'done', 'UNVERIFIABLE', 'timeout', now(), now(),
        rpad('fill' || i, 21, '-') || 'A', 'https://fill' || i || '.example.net/', ${H} from generate_series(1, ${left - 3}) i`);
    expect(await many(8, (i) => `https://last${String(i)}.example.net/`)).toEqual({ ok: 3, ceiling: 5 }); // prettier-ignore
    // the window moves
    await quiet(sql`update verifications set created_at = now() - interval '25 hours' where org_id = ${PUBLIC_CHECK_ORG}::uuid`); // prettier-ignore
    expect(await code(make({ url: "https://busy.example.net/next" }))).toBe("accepted");
  });

  it("gives out the oldest one, two at a time over all workers, each once", async () => {
    const made = [await make(), await make(), await make(), await make()];
    const got = await Promise.all(
      Array.from({ length: 6 }, () => claimPublicCheck(pgx.worker, ON)),
    );
    const jobs = got.filter((j) => j !== null);
    expect(jobs.map((j) => j.verificationId).sort()).toEqual([made[0]?.id, made[1]?.id].sort());
    expect(jobs.every((j) => j.contains === TEXT && j.url.startsWith("https://site"))).toBe(true);
    await recordPublicCheck(pgx.worker, jobs[0] as PublicCheckJob, verified());
    expect((await claim()).verificationId).toBe(made[2]?.id);
    expect(await claimPublicCheck(pgx.worker, ON)).toBeNull();
  });

  it("ends without a read: switched off, a host refused meanwhile, 60 seconds, a lost lease", async () => {
    const ended = async (m: Made, why: string) => {
      expect(await result(m), why).toMatchObject({
        state: "done",
        verdict: "UNVERIFIABLE",
        code: why,
      });
      expect(await w.verification(m.id), why).toMatchObject({ payload: null, matched_by: null, failed: null }); // prettier-ignore
      expect((await w.rows("verification_checks", m.id)).map((c) => [c["check"], c["result"], c["code"], c["evidence"]])).toEqual([["page_text", "unknown", why, {}]]); // prettier-ignore
      expect((await w.rows("verification_jobs", m.id)).map((j) => j["status"])).toEqual(["done"]);
      expect(await events(m.id)).toEqual(["completed", "created"]);
    };
    const lost = await make();
    const job = await claim();
    await w.expire(lost.id);
    const refused = await make({ url: "https://later.example.net/" });
    await pgx.admin.execute(sql`insert into public_check_refused_hosts (host) values ('later.example.net')`); // prettier-ignore
    const late = await make();
    await quiet(sql`update verifications set created_at = now() - interval '61 seconds' where id = ${late.id}::uuid`); // prettier-ignore
    const next = await make();
    // one call ends the three and hands out the fourth
    expect((await claim()).verificationId).toBe(next.id);
    await ended(lost, "read_interrupted");
    await ended(refused, "blocked_host");
    await ended(late, "timeout");
    expect(await code(recordPublicCheck(pgx.worker, job, verified()))).toBe("55P03");
    const waiting = await make();
    expect(await claimPublicCheck(pgx.worker, { on: false, leaseSeconds: 30 })).toBeNull();
    await ended(waiting, "switched_off");
    expect(await result(next), "a running read is left to end").toMatchObject({ state: "reading" });
  });

  it("takes only the verdicts of §2.4 with the status they need, and only a live claim", async () => {
    await make();
    const job = await claim();
    const rec = (verdict: string, c: string | null, ev: object) =>
      code(recordPublicCheck(pgx.worker, job, { verdict, code: c, evidence: ev, checkedAt: new Date() } as PublicCheckRecord)); // prettier-ignore
    const table: [string, string | null, object][] = [
      ["VERIFIED", null, {}],
      ["VERIFIED", null, evidence(404)],
      ["VERIFIED", null, { ...evidence(), status: "200" }],
      ["VERIFIED", "text", evidence()],
      ["MISMATCH", null, evidence()],
      ["MISMATCH", "text", evidence(500)],
      ["NOT_FOUND", "page_not_found", evidence()],
      ["UNVERIFIABLE", null, evidence()],
      ["UNVERIFIABLE", "http_status", evidence()],
      ["UNVERIFIABLE", "http_status", evidence(404)],
      ["UNVERIFIABLE", "charset", evidence(500)],
      ["UNVERIFIABLE", "read_interrupted", {}],
      ["UNVERIFIABLE", "made_up", {}],
      ["FAILED", null, evidence()],
    ];
    for (const [v, c, ev] of table) expect(await rec(v, c, ev), `${v} ${String(c)}`).toBe("22023");
    for (const extra of [
      { url: "https://x.example" },
      { host: "x" },
      { type: "t".repeat(200) },
      { type: ["x"] },
      { type: null },
    ])
      // prettier-ignore
      expect(await rec("VERIFIED", null, { ...evidence(), ...extra })).toBe("23514");
    expect(await code(recordPublicCheck(pgx.worker, { ...job, claimToken: randomUUID() }, verified()))).toBe("55P03"); // prettier-ignore
    // a customer's job, with its live claim, is not this function's
    const own = await w.create(a);
    const [mine] = (await w.claim()).filter((j) => j.verification_id === own.id);
    expect(await code(recordPublicCheck(pgx.worker, { jobId: mine?.job_id ?? "", claimToken: mine?.claim_token ?? "" }, verified()))).toBe("55P03"); // prettier-ignore
    expect(await rec("VERIFIED", null, evidence())).toBe("accepted");
    expect(await rec("VERIFIED", null, evidence()), "twice").toBe("55P03");
  });

  it("works out matched_by, and keeps the time of the read within the check's life", async () => {
    const cases = [
      ["MISMATCH", "text", 200, "reported", "fail"],
      ["NOT_FOUND", "page_not_found", 410, null, "unknown"],
      ["UNVERIFIABLE", "http_status", 503, null, "unknown"],
      ["UNVERIFIABLE", "too_large", 200, null, "unknown"],
      ["UNVERIFIABLE", "page_needs_script", 200, "reported", "unknown"],
    ] as const;
    for (const [i, [verdict, c, status, matched, res]] of cases.entries()) {
      const m = await make();
      const checkedAt = new Date(Date.now() + (i % 2 === 0 ? 1 : -1) * 3_600_000);
      await recordPublicCheck(pgx.worker, await claim(), { verdict, code: c, evidence: evidence(status), checkedAt }); // prettier-ignore
      expect(await w.verification(m.id), c).toMatchObject({ verdict, code: c, matched_by: matched, failed: verdict === "MISMATCH" ? "text" : null, payload: null }); // prettier-ignore
      const [ch] = await w.rows("verification_checks", m.id);
      expect(ch, c).toMatchObject({ check: "page_text", result: res, code: c });
      expect(Math.abs(new Date(String(ch?.["checked_at"])).getTime() - Date.now()), c).toBeLessThan(60_000); // prettier-ignore
      expect(await w.rows("verification_publications", m.id), c).toEqual([]);
      await sign(m.id);
      expect(await publicVerification(pgx.app, m.publicId), c).toBeNull();
      expect(await result(m), c).toMatchObject({ state: "done", verdict, code: c });
    }
  });

  it("a VERIFIED check has its page once signed, under the id given at the start, with its host", async () => {
    const m = await make({ url: "https://www.example.org/news/launch" });
    await recordPublicCheck(pgx.worker, await claim(), verified());
    expect(await events(m.id)).toEqual(["completed", "created", "published"]);
    expect(await publicVerification(pgx.app, m.publicId), "not signed yet").toBeNull();
    expect(await publicVerificationHost(pgx.app, m.publicId), "not signed yet").toBeNull();
    await sign(m.id);
    const page = await publicVerification(pgx.app, m.publicId);
    expect(page).toMatchObject({ verificationId: m.id, type: "web.page_contains", verdict: "VERIFIED", objectSha256: hash("web:https://www.example.org/news/launch") }); // prettier-ignore
    expect(JSON.stringify(page)).not.toMatch(/example|launch|library/);
    expect(await publicVerificationHost(pgx.app, m.publicId)).toBe("www.example.org");
    // its signature goes into the next anchor like any other
    expect(await queryRows(pgx.admin, sql`select l.kind from anchor_eligible_leaves() l join verification_signatures s on s.id = l.signature_id where s.verification_id = ${m.id}::uuid`)).toEqual([{ kind: "verification" }]); // prettier-ignore
    await age(m.id, 90);
    expect(await publicVerification(pgx.app, m.publicId), "90 days").toBeNull();
    expect(await publicVerificationHost(pgx.app, m.publicId), "90 days").toBeNull();
  });

  it("gives one answer for a wrong secret, a withdrawn, an expired and an unknown check", async () => {
    const [m, other, old] = [await make(), await make(), await make()];
    await age(old.id, 90);
    const nothing: [string, string][] = [
      [m.publicId, other.secret],
      [m.publicId, ""],
      [newPublicVerificationId(), m.secret],
      [old.publicId, old.secret],
    ];
    for (const [id, secret] of nothing) {
      expect(await publicCheckResult(pgx.app, id, secret)).toBeNull();
      expect(await withdrawPublicCheck(pgx.app, id, secret)).toBe(false);
    }
    expect(await withdrawPublicCheck(pgx.app, m.publicId, m.secret)).toBe(true);
    expect(await result(m)).toBeNull();
    expect(await withdrawPublicCheck(pgx.app, m.publicId, m.secret)).toBe(false);
    expect(await result(other)).not.toBeNull();
  });

  it("withdrawn: the page ends at once and the address goes, for good", async () => {
    const m = await make();
    await recordPublicCheck(pgx.worker, await claim(), verified());
    await sign(m.id);
    expect(await publicVerification(pgx.app, m.publicId)).not.toBeNull();
    expect(await withdrawPublicCheck(pgx.app, m.publicId, m.secret)).toBe(true);
    expect(await publicVerification(pgx.app, m.publicId)).toBeNull();
    expect((await w.verification(m.id))?.["public_check_url"]).toBeNull();
    expect(await events(m.id)).toEqual(["completed", "created", "published", "unpublished"]);
  });

  it("withdrawn while it is read: no page comes, and the address goes with the verdict", async () => {
    const m = await make();
    const job = await claim();
    expect(await withdrawPublicCheck(pgx.app, m.publicId, m.secret)).toBe(true);
    expect((await w.verification(m.id))?.["public_check_url"]).not.toBeNull();
    await recordPublicCheck(pgx.worker, job, verified());
    expect(await w.verification(m.id)).toMatchObject({ state: "done", public_check_url: null, payload: null }); // prettier-ignore
    expect(await events(m.id)).toEqual(["completed", "created", "unpublished"]);
    expect(await publicVerification(pgx.app, m.publicId)).toBeNull();
    expect(await result(m)).toBeNull();
  });

  it("clears an address after 90 days, and nothing of a customer's", async () => {
    await expirePublicChecks(pgx.worker, 1000);
    const [old, young] = [await make(), await make()];
    await claimPublicCheck(pgx.worker, { on: false, leaseSeconds: 30 });
    await age(old.id, 90);
    await age(young.id, 89);
    expect(await expirePublicChecks(pgx.worker)).toBe(1);
    expect(await expirePublicChecks(pgx.worker)).toBe(0);
    expect((await w.verification(old.id))?.["public_check_url"]).toBeNull();
    expect((await w.verification(young.id))?.["public_check_url"]).not.toBeNull();
  });

  it("the secret and the id of a customer's verification open nothing here", async () => {
    const own = await w.create(b);
    await quiet(sql`insert into verification_publications (id, org_id, verification_id, public, public_id, actor_user_id, occurred_at)
      values (gen_random_uuid(), ${b.org}::uuid, ${own.id}::uuid, true, ${"x".repeat(21) + "A"}, ${b.user}::uuid, now())`);
    expect(await publicCheckResult(pgx.app, "x".repeat(21) + "A", H)).toBeNull();
    expect(await withdrawPublicCheck(pgx.app, "x".repeat(21) + "A", H)).toBe(false);
  });

  it("the app cannot run the worker's part, and no other role runs any", async () => {
    const m = await make();
    expect(await code(claimPublicCheck(pgx.app, ON))).toBe("42501");
    expect(await code(expirePublicChecks(pgx.app))).toBe("42501");
    expect(await code(recordPublicCheck(pgx.app, { jobId: m.id, claimToken: m.id }, verified()))).toBe("42501"); // prettier-ignore
    // the worker inherits the app's grants
    const fns = await queryRows<{ f: string; roles: string }>(pgx.admin, sql`
      select p.proname::text as f, coalesce(string_agg(r.rolname::text, ',' order by r.rolname), '') as roles
        from pg_proc p left join pg_roles r on r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker')
         and has_function_privilege(r.oid, p.oid, 'execute')
       where p.proname ~ 'public_check' or p.proname = 'public_verification_host' group by 1 order by 1`); // prettier-ignore
    expect(Object.fromEntries(fns.map((x) => [x.f, x.roles]))).toEqual({
      claim_public_check: "levyrail_worker",
      create_public_check: "levyrail_app,levyrail_worker",
      expire_public_checks: "levyrail_worker",
      public_check_decide: "",
      public_check_host: "",
      public_check_host_refused: "",
      public_check_result: "levyrail_app,levyrail_worker",
      public_check_stands: "",
      public_check_withdrawn: "",
      public_verification_host: "levyrail_app,levyrail_worker",
      record_public_check: "levyrail_worker",
      verifications_public_check_guard: "",
      withdraw_public_check: "levyrail_app,levyrail_worker",
    });
  });
});
