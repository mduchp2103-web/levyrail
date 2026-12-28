// The functions of a check of a public page without an account (ADR-038, migration 0198), as the app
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
  const make = async (
    over: { url?: string; site?: string; contains?: string } = {},
  ): Promise<Made> => {
    const m = { id: randomUUID(), publicId: newPublicVerificationId(), secret: hash(randomBytes(32).toString("hex")) }; // prettier-ignore
    const url = over.url ?? `https://site${++n}.example.com/news`;
    await createPublicCheck(pgx.app, {
      verificationId: m.id,
      publicId: m.publicId,
      url,
      // each host as a site of its own, where a case does not say
      site: over.site ?? url.replace(/^https:\/\/(?:www\.)?/, "").replace(/\/.*/, ""),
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
      return e instanceof VerificationDbError
        ? e.code
        : (((e as Error).cause as Error | undefined)?.message ?? (e as Error).message);
    }
    return "accepted";
  };

  it("the first check makes the organization and its actor, once, also from callers at once", async () => {
    const there = () => queryRows(pgx.admin, sql`select o.internal, u.id from organizations o join users u on u.org_id = o.id where o.id = ${PUBLIC_CHECK_ORG}::uuid`); // prettier-ignore
    expect(await there(), "not before it").toEqual([]);
    expect(await claimPublicCheck(pgx.worker, ON), "and the lane runs without them").toBeNull();
    await Promise.all([make(), make(), make()]);
    expect(await there()).toEqual([{ internal: true, id: PUBLIC_CHECK_ACTOR }]);
  });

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
    expect(await code(createPublicCheck(pgx.app, { verificationId: again, publicId: m.publicId, url: "https://b.example.org/", site: "example.org", contains: TEXT, expectedSha256: H, secretSha256: H }))).toBe("23505"); // prettier-ignore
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

  it("makes at most 50 of one host and 1,000 in all a day, also from callers at once", async () => {
    // The count is per UTC day: not across its end.
    const left = 86_400_000 - (Date.now() % 86_400_000);
    if (left < 4_000) await new Promise((r) => setTimeout(r, left));
    const many = async (k: number, url: (i: number) => string) => {
      const out = await Promise.all(Array.from({ length: k }, (_, i) => code(make({ url: url(i) })))); // prettier-ignore
      return { ok: out.filter((x) => x === "accepted").length, ceiling: out.filter((x) => x === "ceiling").length }; // prettier-ignore
    };
    // `www.` is the same host; a name under it is another
    expect(await many(56, (i) => `https://${i % 2 === 0 ? "www." : ""}busy.example.net/${String(i)}`)).toEqual({ ok: 50, ceiling: 6 }); // prettier-ignore
    expect(await code(make({ url: "https://quiet.example.net/" }))).toBe("accepted");
    // A refusal spends nothing, and the names of the counters hold no host.
    const counters = await queryRows<{ bucket: string; count: number }>(pgx.admin, sql`select bucket, count from rate_limit_buckets where bucket like 'public_check%' order by count desc`); // prettier-ignore
    expect(counters.filter((c) => c.count === 50)).toHaveLength(2);
    expect(counters.every((c) => /^public_check_(?:host|site|all):[0-9a-f]{64}$/.test(c.bucket))).toBe(true); // prettier-ignore
    // Whole UTC days, and no counter of the routes: `rate_limit_hit` takes neither name.
    const windows = await queryRows<{ ok: boolean }>(pgx.admin, sql`select window_seconds = 86400 and window_start = date_trunc('day', now(), 'UTC') as ok from rate_limit_buckets where bucket like 'public_check%'`); // prettier-ignore
    expect(windows.length > 0 && windows.every((w_) => w_.ok)).toBe(true);
    for (const { bucket } of counters.slice(0, 3))
      expect(await code(pgx.app.execute(sql`select * from rate_limit_hit(${bucket}, 86400, 50)`))).toMatch(/invalid argument/); // prettier-ignore
    expect(await code(pgx.app.execute(sql`select * from rate_limit_hit(${`public_check:${hash('caller')}`}, 86400, 50)`))).toBe("accepted"); // prettier-ignore
    await pgx.admin.execute(sql`update rate_limit_buckets set count = 997 where bucket like 'public_check_all:%'`); // prettier-ignore
    expect(await many(8, (i) => `https://last${String(i)}.example.net/`)).toEqual({ ok: 3, ceiling: 5 }); // prettier-ignore
    // the next day
    await pgx.admin.execute(sql`update rate_limit_buckets set window_start = window_start - interval '1 day' where bucket like 'public_check%'`); // prettier-ignore
    expect(await code(make({ url: "https://busy.example.net/next" }))).toBe("accepted");
  });

  it("makes at most 200 of one registrable domain a day, over all its hosts", async () => {
    const many = async (k: number, from: number, site: string) => {
      const out = await Promise.all(Array.from({ length: k }, (_, i) => code(make({ url: `https://h${String((from + i) % 8)}.${site}/${String(i)}`, site })))); // prettier-ignore
      return out.filter((x) => x === "accepted").length;
    };
    expect(await many(205, 0, "wide.example")).toBe(200);
    // another domain, and one whose name only ends in the same letters, have their own count
    expect(await many(3, 0, "other.example")).toBe(3);
    expect(await code(make({ url: "https://not-wide.example/", site: "not-wide.example" }))).toBe("accepted"); // prettier-ignore
    // a refused host spends nothing of the domain
    await pgx.admin.execute(sql`insert into public_check_refused_hosts (host) values ('closed.shared.example')`); // prettier-ignore
    const counts = async () => (await queryRows<{ n: string }>(pgx.admin, sql`select sum(count) as n from rate_limit_buckets where bucket like 'public_check%'`))[0]?.n; // prettier-ignore
    const before = await counts();
    expect(await code(make({ url: "https://closed.shared.example/", site: "shared.example" }))).toBe("host_refused"); // prettier-ignore
    expect(await code(make({ url: "https://h1.wide.example/", site: "wide.example" }))).toBe("ceiling"); // prettier-ignore
    expect(await counts()).toBe(before);
  });

  it("counts for the host's own domain only", async () => {
    const url = "https://www.shop.example.org/x";
    for (const site of ["example.org", "shop.example.org", "www.shop.example.org"])
      expect(await code(make({ url, site })), site).toBe("accepted");
    for (const site of ["", "org", ".org", ".example.org", "ample.org", "example.com", "a.shop.example.org", "Example.org", "example.org.", "%.org"])
      expect(await code(make({ url, site })), site).toBe("22023"); // prettier-ignore
    expect(await code(make({ url: "https://www.com/", site: "www.com" }))).toBe("accepted");
  });

  it("a withdrawal gives no place back: the site was read", async () => {
    for (let i = 0; i < 50; i++) {
      const m = await make({ url: `https://victim.example.net/${String(i)}` });
      await recordPublicCheck(pgx.worker, await claim(), verified());
      expect(await withdrawPublicCheck(pgx.app, m.publicId, m.secret)).toBe(true);
    }
    expect(await code(make({ url: "https://victim.example.net/again" }))).toBe("ceiling");
  });

  it("takes an address with a plain public name only, so no spelling is a second site", async () => {
    for (const url of [
      "https://stay-away.com./x",
      "https://www.stay-away.com./x",
      "https://a..b.com/",
      "https://.a.com/",
      "https://-/",
      "https://-a.com/",
      "https://a-.com/",
      "https://127.0.0.1/x",
      "https://localhost/",
      "https://A.com/",
      "https://a.com:444/",
      "https://u@a.com/",
      "http://a.com/",
      "https://a.com?q",
      "https://a.com/\u00e9",
    ])
      // prettier-ignore
      expect(await code(make({ url })), url).toBe("22023");
    for (const url of [
      "https://xn--bcher-kva.example.net/",
      "https://1.example.net",
      "https://example.xn--p1ai/a",
    ])
      // prettier-ignore
      expect(await code(make({ url })), url).toBe("accepted");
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
      ["UNVERIFIABLE", "switched_off", {}],
      ["UNVERIFIABLE", "made_up", {}],
      ["FAILED", null, evidence()],
    ];
    for (const [v, c, ev] of table) expect(await rec(v, c, ev), `${v} ${String(c)}`).toBe("22023");
    const forms = [{ url: "https://x.example" }, { host: "x" }, { type: "https://x.example/secret" }, { type: ["x"] }, { type: null }, { type: undefined }, { fetched_at: "/etc/passwd" }, { fetched_at: undefined }, { fetched_at: "2026-99-99T99:99:99.999Z" }, { status: 200.5 }, { bytes: -1 }, { bytes: "9" }, { bytes: undefined }, { redirects: 5 }, { redirects: 1.5 }, { address_class: "The library is open" }]; // prettier-ignore
    for (const extra of forms)
      expect(await rec("VERIFIED", null, { ...evidence(), ...extra }), JSON.stringify(extra)).toMatch(/^(?:23514|22023)$/); // prettier-ignore
    for (const status of [-5, 1000, 1e9, 404.5])
      expect(await rec("UNVERIFIABLE", "http_status", { ...evidence(), status }), String(status)).toBe("23514"); // prettier-ignore
    expect(await rec("NOT_FOUND", "page_not_found", { status: 404 }), "when was it read").toBe(
      "23514",
    );
    // the customers' record function does not take this job
    expect(await code(queryRows(pgx.worker, sql`select * from record_verification_read(${job.jobId}::uuid, ${job.claimToken}::uuid, '[{"check":"anything","result":"pass","code":null,"evidence":{"text":"x"},"checked_at":"2026-12-24T12:00:03.120Z"}]'::jsonb, 'VERIFIED', null, null, 'search', null)`))).toMatch(/not a live claim/); // prettier-ignore
    expect(await code(recordPublicCheck(pgx.worker, { ...job, claimToken: randomUUID() }, verified()))).toBe("55P03"); // prettier-ignore
    // a customer's job, with its live claim, is not this function's
    const own = await w.create(a);
    const [mine] = (await w.claim()).filter((j) => j.verification_id === own.id);
    expect(await code(recordPublicCheck(pgx.worker, { jobId: mine?.job_id ?? "", claimToken: mine?.claim_token ?? "" }, verified()))).toBe("55P03"); // prettier-ignore
    expect(await rec("VERIFIED", null, evidence())).toBe("accepted");
    expect(await rec("VERIFIED", null, evidence()), "twice").toBe("55P03");
  });

  it("works out matched_by for every code of §2.4, and keeps the time of the read within the check's life", async () => {
    const none = ["timeout", "too_large", "transport", "blocked_host", "blocked_address", "address_refused", "redirect_limit", "compressed"]; // prettier-ignore
    const read = ["content_type", "charset", "text_in_address", "page_unreadable", "differs_in_form", "not_in_page_text", "body_end_unknown", "page_needs_script"]; // prettier-ignore
    const cases: [PublicCheckRecord["verdict"], string, number | null, string | null][] = [
      ["MISMATCH", "text", 200, "reported"],
      ["NOT_FOUND", "page_not_found", 404, null],
      ["NOT_FOUND", "page_not_found", 410, null],
      ["UNVERIFIABLE", "http_status", 503, null],
      // what no standard names, and sites answer all the same
      ["UNVERIFIABLE", "http_status", 999, null],
      ["UNVERIFIABLE", "http_status", 0, null],
      // the lane, for an answer the table does not take
      ["UNVERIFIABLE", "read_interrupted", null, null],
      ...none.map((c) => ["UNVERIFIABLE", c, null, null] as [PublicCheckRecord["verdict"], string, null, null]), // prettier-ignore
      ...read.map((c) => ["UNVERIFIABLE", c, 200, "reported"] as [PublicCheckRecord["verdict"], string, number, string]), // prettier-ignore
    ];
    for (const [i, [verdict, c, status, matched]] of cases.entries()) {
      const m = await make();
      const checkedAt = new Date(Date.now() + (i % 2 === 0 ? 1 : -1) * 3_600_000);
      await recordPublicCheck(pgx.worker, await claim(), { verdict, code: c, evidence: status === null ? {} : { ...evidence(status), redirects: 4 }, checkedAt }); // prettier-ignore
      expect(await w.verification(m.id), c).toMatchObject({ verdict, code: c, matched_by: matched, failed: verdict === "MISMATCH" ? "text" : null, payload: null }); // prettier-ignore
      const [ch] = await w.rows("verification_checks", m.id);
      expect(ch, c).toMatchObject({ check: "page_text", result: verdict === "MISMATCH" ? "fail" : "unknown", code: c }); // prettier-ignore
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

  it("withdrawn before it is read: it is never handed out, and its address and text go", async () => {
    const m = await make();
    expect(await withdrawPublicCheck(pgx.app, m.publicId, m.secret)).toBe(true);
    expect(await claimPublicCheck(pgx.worker, ON)).toBeNull();
    expect(await w.verification(m.id)).toMatchObject({ state: "done", code: "read_interrupted", public_check_url: null, payload: null }); // prettier-ignore
  });

  it("a claim waits for the one before it, and one whose lease is over records nothing", async () => {
    await make();
    const holder = await pgx.adminPool.connect();
    let job: PublicCheckJob | null | undefined;
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended('public_check_lane', 0))");
      const waiting = claimPublicCheck(pgx.worker, ON).then((j) => (job = j));
      await new Promise((r) => setTimeout(r, 300));
      expect(job, "it waits").toBeUndefined();
      await holder.query("commit");
      await waiting;
    } finally {
      holder.release();
    }
    if (job === null || job === undefined) throw new Error("nothing claimed");
    await w.expire(job.verificationId);
    expect(await code(recordPublicCheck(pgx.worker, job, verified()))).toBe("55P03");
    for (const leaseSeconds of [14, 121])
      expect(await code(claimPublicCheck(pgx.worker, { on: true, leaseSeconds }))).toBe("23514");
  });

  it("VERIFIED for a host refused during the read: the verdict stands, and no page comes", async () => {
    const m = await make({ url: "https://during.example.net/a" });
    const job = await claim();
    await pgx.admin.execute(sql`insert into public_check_refused_hosts (host) values ('during.example.net')`); // prettier-ignore
    await recordPublicCheck(pgx.worker, job, verified());
    expect(await result(m)).toMatchObject({ verdict: "VERIFIED" });
    expect(await w.rows("verification_publications", m.id)).toEqual([]);
  });

  it("queues no evidence pack for a check; a customer's still gets its own", async () => {
    const m = await make();
    await recordPublicCheck(pgx.worker, await claim(), verified());
    const own = await w.create(b);
    await quiet(sql`update verifications set state = 'done', verdict = 'VERIFIED', matched_by = 'reported', decided_at = now() where id = ${own.id}::uuid`); // prettier-ignore
    for (const [org, id] of [
      [PUBLIC_CHECK_ORG, m.id],
      [b.org, own.id],
    ] as const)
      // prettier-ignore
      await pgx.admin.execute(sql`select queue_evidence_packs(${org}::uuid, null, ${id}::uuid)`);
    expect(await w.rows("evidence_pack_sign_jobs", m.id)).toEqual([]);
    expect(await w.rows("evidence_pack_sign_jobs", own.id)).toHaveLength(2);
  });

  it("clears an address after 90 days, and nothing of a customer's", async () => {
    await expirePublicChecks(pgx.worker, 1000);
    const [old, young] = [await make(), await make()];
    await claimPublicCheck(pgx.worker, { on: false, leaseSeconds: 30 });
    await age(old.id, 90);
    await age(young.id, 89);
    const reading = await make();
    await age(reading.id, 90);
    expect(await expirePublicChecks(pgx.worker)).toBe(1);
    expect(await expirePublicChecks(pgx.worker)).toBe(0);
    expect((await w.verification(old.id))?.["public_check_url"]).toBeNull();
    expect((await w.verification(young.id))?.["public_check_url"]).not.toBeNull();
    expect((await w.verification(reading.id))?.["public_check_url"], "its lane ends it first").not.toBeNull(); // prettier-ignore
  });

  it("clears the address of a host refused after its check, for good", async () => {
    await expirePublicChecks(pgx.worker, 1000);
    const [gone, stays] = [await make({ url: "https://www.gone.example.net/a" }), await make({ url: "https://stays.example.net/a" })]; // prettier-ignore
    await claimPublicCheck(pgx.worker, { on: false, leaseSeconds: 30 });
    expect(await expirePublicChecks(pgx.worker)).toBe(0);
    await pgx.admin.execute(sql`insert into public_check_refused_hosts (host) values ('gone.example.net')`); // prettier-ignore
    expect(await expirePublicChecks(pgx.worker)).toBe(1);
    expect((await w.verification(gone.id))?.["public_check_url"]).toBeNull();
    expect((await w.verification(stays.id))?.["public_check_url"]).not.toBeNull();
    await pgx.admin.execute(sql`delete from public_check_refused_hosts where host = 'gone.example.net'`); // prettier-ignore
    expect(await result(gone), "the asker still has the verdict").toMatchObject({ code: "switched_off" }); // prettier-ignore
  });

  it("a hundred waiting checks hold up no customer: theirs is claimed at the first ask", async () => {
    await w.claim();
    await Promise.all(Array.from({ length: 100 }, () => make()));
    const [mine, theirs] = [await w.create(a), await w.create(b)];
    const [first, , , second] = await Promise.all([w.claim(1), claimPublicCheck(pgx.worker, ON), claimPublicCheck(pgx.worker, ON), w.claim(1)]); // prettier-ignore
    expect([first[0]?.verification_id, second[0]?.verification_id].sort()).toEqual([mine.id, theirs.id].sort()); // prettier-ignore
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
