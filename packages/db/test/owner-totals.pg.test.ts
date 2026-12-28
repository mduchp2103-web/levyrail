// REAL POSTGRES: migration 0199 (ADR-005 §18). owner_totals() gives the owner's page the totals of
// the whole service and nothing else, to one role. Accounts A and B (each with its own site, agent
// and keys), a client org of A, a test org and the org of public checks. Every case reads the
// totals before and after its rows and compares the difference. Times are set by the owner with
// triggers off, on UTC days before today; no other writer has them.
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type AnchorLeafWorld, anchorLeafWorld } from "./anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const ROLE = "levyrail_owner_read";
const PUBLIC_ORG = "00000000-0000-4000-8000-000000000038";
const DAY_KEYS = [
  "day", "accounts", "new_accounts", "checks_verified", "checks_mismatch", "checks_other",
  "receipts_signed", "receipts_public", "receipts_anchored", "jobs_waiting", "errors",
] as const; // prettier-ignore
type Counts = Record<string, number>;
interface Totals {
  generated_at: string;
  days: (Counts & { day: never })[];
  now: Counts;
  funnel: Counts;
  sources: { source: string; checks_7d: number; checks_30d: number; checks_90d: number }[];
  apart: Counts;
}

describePg("owner_totals() and its role (0199, real Postgres)", () => {
  let pgx: FreshPostgres;
  let x: AnchorLeafWorld;
  beforeAll(async () => {
    pgx = await freshPostgres();
    x = await anchorLeafWorld(pgx, "Ot");
    // The fixture's orgs are client orgs with no holder; sign-up makes an account of kind platform.
    await x.raw((c) => c.query("update organizations set kind = 'platform'"));
  });
  afterAll(async () => {
    await pgx.close();
  });

  const totals = async (): Promise<Totals> => {
    const r = await x.q<{ t: string }>("select public.owner_totals()::text as t");
    return JSON.parse(r.rows[0]?.t ?? "null") as Totals;
  };
  /** Every number of the answer under one name; the days by their age in days. */
  const flat = (t: Totals): Counts => {
    const out: Counts = {};
    t.days.forEach((d, i) => {
      for (const k of DAY_KEYS.slice(1)) out[`${k}@${String(89 - i)}`] = d[k] ?? NaN;
    });
    for (const k of ["now", "funnel", "apart"] as const)
      for (const [n, v] of Object.entries(t[k])) out[`${k}.${n}`] = v;
    for (const s of t.sources)
      for (const n of ["checks_7d", "checks_30d", "checks_90d"] as const)
        out[`${s.source}.${n}`] = s[n];
    return out;
  };
  /** What `f` changed in the totals: only the numbers that moved. */
  const change = async (f: () => Promise<unknown>): Promise<Counts> => {
    const before = flat(await totals());
    await f();
    const after = flat(await totals());
    return Object.fromEntries(
      Object.keys(after)
        .filter((k) => after[k] !== before[k])
        .map((k) => [k, (after[k] ?? NaN) - (before[k] ?? NaN)]),
    );
  };
  /** The same without the running totals of each day (accounts, jobs waiting). */
  const events = (c: Counts): Counts =>
    Object.fromEntries(Object.entries(c).filter(([k]) => !/^(accounts|jobs_waiting)@/.test(k)));

  /** A check of org `t`, asked `ago` days before today at 01:00 UTC, answered an hour later. */
  const check = async (
    t: { org: string; agent: string; key: string },
    ago: number,
    o: { verdict?: string | null; code?: string; provider?: string; answered?: number } = {},
  ) => {
    const verdict = o.verdict === undefined ? "VERIFIED" : o.verdict;
    const at = `${x.midnight.toISOString().slice(0, 10)}T01:00:00Z`;
    const id = randomUUID();
    await x.raw((c) =>
      c.query(
        `insert into verifications (id, org_id, agent_id, api_key_id, type, provider, since, tier, wait,
           idempotency_key, request_sha256, expected_sha256, state, verdict, code, failed, matched_by,
           created_at, decided_at, public_check_id, public_check_url, check_secret_sha256)
         values ($1::uuid, $2, $3, $4, case when $11 then 'web.page_contains' else 'notion.create_page' end, $5, now(), 'lite', 'sync', $1::text, repeat('a', 64),
           repeat('b', 64), case when $6::text is null then 'reading' else 'done' end, $6,
           case when $6 <> 'VERIFIED' then $7 end, case when $6 = 'MISMATCH' then 'title' end,
           case when $6 = 'VERIFIED' then 'reported' end, $8::timestamptz - $9 * interval '1 day',
           case when $6 is not null then $8::timestamptz - $10 * interval '1 day' + interval '1 hour' end,
           case when $11 then left(translate($1::text, '-', ''), 21) || 'A' end,
           case when $11 then 'https://page.example/' end, case when $11 then repeat('c', 64) end)`,
        [id, t.org, t.agent, t.key, o.provider ?? "notion", verdict, o.code ?? "text_differs", at, ago, o.answered ?? ago, t.org === PUBLIC_ORG], // prettier-ignore
      ),
    );
    return id;
  };
  const caller = (k: "A" | "B", org = x.ten[k].org) => ({ org, agent: x.ten[k].agent, key: x.ten[k].keys[0] }); // prettier-ignore
  const org = async (o: { parent?: string; internal?: boolean; ago?: number; id?: string }) => {
    const r = await x.q<{ id: string }>(
      `insert into organizations (id, kind, parent_org_id, name, internal, created_at)
       values (coalesce($1::uuid, gen_random_uuid()), $2::org_kind, $3, 'Secret Name Ltd', $4,
               date_trunc('day', now(), 'UTC') - $5 * interval '1 day' + interval '1 minute') returning id`,
      [o.id ?? null, o.parent === undefined ? "platform" : "seller", o.parent ?? null, o.internal ?? false, o.ago ?? 0], // prettier-ignore
    );
    return r.rows[0]?.id ?? "";
  };
  const publish = (
    table: "receipt" | "verification",
    t: string,
    id: string,
    ago: number,
    on = true,
  ) =>
    x.raw((c) =>
      c.query(
        `insert into ${table}_publications (id, org_id, ${table === "receipt" ? "action" : "verification"}_id, public, public_id, actor_user_id, occurred_at)
         values (gen_random_uuid(), $1, $2, $3, case when $3 then $5 end, gen_random_uuid(),
                 date_trunc('day', now(), 'UTC') - $4 * interval '1 day' + interval '2 hours')`,
        [t, id, on, ago, randomBytes(16).toString("base64url")],
      ),
    );

  /** Marks org `id` as erased `ago` days before today at 03:00 UTC. */
  const erasedAt = (id: string, ago: number) =>
    x.raw((c) =>
      c.query(
        `insert into org_content_erasures (org_id, erased_at, erasure_request_id)
         values ($1, date_trunc('day', now(), 'UTC') - $2 * interval '1 day' + interval '3 hours', gen_random_uuid())`,
        [id, ago],
      ),
    );

  /** A closed copy of `k`'s action, made now by org `org`. */
  const copyAction = async (k: "A" | "B", org: string, sandbox: boolean) => {
    const id = randomUUID();
    await x.raw((c) =>
      c.query(
        `insert into actions select (jsonb_populate_record(a, jsonb_build_object('id', $2::uuid, 'org_id', $3::uuid,
           'sandbox', $4::boolean, 'idempotency_key', $2::text, 'closed_at', now(), 'created_at', now()))).*
           from actions a where a.id = $1`,
        [x.ten[k].action, id, org, sandbox],
      ),
    );
    return id;
  };

  it("has exactly the agreed shape: 90 UTC days, oldest first, whole numbers, nothing of a tenant", async () => {
    await org({ parent: x.ten.A.org });
    const text = (await x.q<{ t: string }>("select owner_totals()::text as t")).rows[0]?.t ?? "";
    const t = JSON.parse(text) as Totals;
    expect(Object.keys(t).sort()).toEqual([
      "apart",
      "days",
      "funnel",
      "generated_at",
      "now",
      "sources",
    ]);
    expect(Math.abs(Date.parse(t.generated_at) - Date.now())).toBeLessThan(60_000);
    const first = Date.parse(x.midnight.toISOString()) - 89 * 86_400_000;
    expect(t.days.map((d) => d.day)).toEqual(
      Array.from({ length: 90 }, (_, i) =>
        new Date(first + i * 86_400_000).toISOString().slice(0, 10),
      ),
    );
    for (const d of t.days) expect(Object.keys(d).sort()).toEqual([...DAY_KEYS].sort());
    expect(Object.keys(t.now).sort()).toEqual(["accounts", "active_7d", "active_prev_7d", "anchor_waiting", "errors_24h", "jobs_stuck", "jobs_waiting", "new_today"]); // prettier-ignore
    expect(Object.keys(t.funnel).sort()).toEqual(["accounts", "first_check", "first_signed_receipt", "made_public"]); // prettier-ignore
    expect(Object.keys(t.apart).sort()).toEqual(["checks", "sandbox_accounts", "test_orgs"]);
    expect(t.sources.map((s) => s.source)).toEqual(["notion", "wordpress", "shopify", "public_page", "other"]); // prettier-ignore
    for (const [k, v] of Object.entries(flat(t))) expect([k, Number.isSafeInteger(v) && v >= 0]).toEqual([k, true]); // prettier-ignore
    expect(text).not.toMatch(/Secret Name|[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it("accounts: from the day of creation; a client org is none; test orgs are counted apart", async () => {
    const c = await change(() => org({ ago: 2 }));
    expect(c).toEqual({
      "accounts@2": 1, "accounts@1": 1, "accounts@0": 1, "new_accounts@2": 1,
      "now.accounts": 1, "funnel.accounts": 1,
    }); // prettier-ignore
    expect(await change(() => org({}))).toEqual({
      "accounts@0": 1, "new_accounts@0": 1, "now.accounts": 1, "now.new_today": 1, "funnel.accounts": 1,
    }); // prettier-ignore
    expect(await change(() => org({ parent: x.ten.A.org }))).toEqual({});
    let test = "";
    expect(await change(async () => (test = await org({ internal: true })))).toEqual({ "apart.test_orgs": 1 }); // prettier-ignore
    // A client org of a test org is a test org, and so are the checks of both.
    const client = await org({ parent: test });
    expect(await change(async () => {
      for (const o of [test, client]) await check(caller("A", o), 1);
    })).toEqual({ "apart.checks": 2 }); // prettier-ignore
  });

  it("checks: by verdict on the day they were asked, for both accounts; windows of 7, 30 and 90 days", async () => {
    const c = await change(async () => {
      await check(caller("A"), 6);
      await check(caller("B"), 7, { verdict: "MISMATCH", provider: "shopify" });
      await check(caller("B"), 29, { verdict: "NOT_FOUND", code: "page_not_found", provider: "slack" });
      await check(caller("A"), 89);
      await check(caller("A"), 90);
    }); // prettier-ignore
    expect(events(c)).toEqual({
      "checks_verified@6": 1, "checks_mismatch@7": 1, "checks_other@29": 1, "checks_verified@89": 1,
      "now.active_prev_7d": 1, "funnel.first_check": 2, // A was active already: its action is of today
      "notion.checks_7d": 1, "notion.checks_30d": 1, "notion.checks_90d": 2,
      "shopify.checks_30d": 1, "shopify.checks_90d": 1, "other.checks_30d": 1, "other.checks_90d": 1,
    }); // prettier-ignore
  });

  it("an account is active in the 7 days that end today, and in the 7 before them", async () => {
    const seen: string[][] = [];
    for (const ago of [0, 6, 7, 13, 14]) {
      const id = await org({ ago: 20 });
      const c = await change(() => check(caller("A", id), ago));
      seen.push(Object.keys(c).filter((k) => k.startsWith("now.active")));
    }
    expect(seen).toEqual([["now.active_7d"], ["now.active_7d"], ["now.active_prev_7d"], ["now.active_prev_7d"], []]); // prettier-ignore
  });

  it("days are UTC whatever the session's time zone is", async () => {
    await check(caller("A"), 1);
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin read only");
      const seen: string[] = [];
      for (const zone of ["UTC", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
        await c.query(`set local timezone = '${zone}'`);
        seen.push((await c.query<{ t: string }>("select owner_totals()::text as t")).rows[0]?.t ?? "");
      }
      expect(new Set(seen).size).toBe(1);
    } finally {
      await c.query("rollback");
      c.release();
    }
  }); // prettier-ignore

  it("a check of a client org counts for the account that holds it", async () => {
    const holder = await org({});
    const client = await org({ parent: holder });
    const c = await change(() => check(caller("A", client), 1));
    expect(c).toMatchObject({
      "checks_verified@1": 1,
      "funnel.first_check": 1,
      "now.active_7d": 1,
    });
  });

  it("jobs waiting at the end of a day: the checks with no answer yet then", async () => {
    const c = await change(async () => {
      await check(caller("A"), 5, { answered: 3 });
      await check(caller("B"), 4);
    });
    expect(Object.keys(c).filter((k) => k.startsWith("jobs_waiting")).sort()).toEqual(["jobs_waiting@4", "jobs_waiting@5"]); // prettier-ignore
    expect(c).toMatchObject({ "checks_verified@5": 1, "checks_verified@4": 1 });
    expect(c["checks_verified@3"]).toBeUndefined();
    const open = await change(() => check(caller("B"), 1, { verdict: null }));
    expect(open).toMatchObject({ "jobs_waiting@1": 1, "jobs_waiting@0": 1, "checks_other@1": 1 });
  });

  it("the org of public checks is no account; its checks are counted, as a source of their own", async () => {
    const c = await change(async () => {
      const id = await org({ id: PUBLIC_ORG, internal: true }); // as 0198 makes it
      await check(caller("A", id), 1, { provider: "web" });
    });
    expect(c).toEqual({
      "checks_verified@1": 1, "public_page.checks_7d": 1, "public_page.checks_30d": 1, "public_page.checks_90d": 1,
    }); // prettier-ignore
  });

  it("actions: the last verification counts once as a check; bad ends are errors; a sandbox action is apart", async () => {
    const event = (o: string, a: string, seq: number, axis: string, from: string, to: string, ago: number) =>
      x.raw((c) =>
        c.query(
          `insert into action_events (id, org_id, action_id, seq, axis, from_status, to_status, actor_kind, source, occurred_at, recorded_at)
           select gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'system', 'test', at, at
             from (select date_trunc('day', now(), 'UTC') - $7 * interval '1 day' + interval '3 hours' as at) t`,
          [o, a, seq, axis, from, to, ago],
        ),
      ); // prettier-ignore
    const real = await copyAction("B", x.ten.B.org, false);
    const c = await change(async () => {
      await event(x.ten.B.org, real, 90, "execution", "DISPATCHING", "UNKNOWN", 3);
      await event(x.ten.B.org, real, 91, "execution", "UNKNOWN", "FAILED", 3);
      await event(x.ten.B.org, real, 92, "verification", "NOT_CHECKED", "UNKNOWN", 3);
      await event(x.ten.B.org, real, 93, "verification", "UNKNOWN", "FAILED", 2);
    });
    expect(c).toMatchObject({ "errors@3": 1, "checks_mismatch@2": 1, "wordpress.checks_7d": 1 });
    expect(Object.keys(c).filter((k) => /^(checks|errors)/.test(k)).sort()).toEqual(["checks_mismatch@2", "errors@3"]); // prettier-ignore
    // Each of the two bad ends is an error without the other.
    for (const to of ["FAILED", "UNKNOWN"]) {
      const one = await copyAction("B", x.ten.B.org, false);
      expect(await change(() => event(x.ten.B.org, one, 90, "execution", "DISPATCHING", to, 4))).toEqual({ "errors@4": 1 }); // prettier-ignore
    }
    // The same story of a sandbox action moves `apart` only.
    await x.raw((q) => q.query("update actions set sandbox = true where id = $1", [real]));
    const moved = await change(async () => {
      await x.raw((q) => q.query("update actions set sandbox = false where id = $1", [real]));
    });
    expect(moved).toMatchObject({ "errors@3": 1, "checks_mismatch@2": 1, "apart.checks": -1 });
  });

  it("an account that used only a sandbox key is a sandbox account until its first real check", async () => {
    const id = await org({});
    const c = await change(() => copyAction("A", id, true));
    expect(c).toEqual({ "apart.sandbox_accounts": 1 });
    expect(await change(() => check(caller("A", id), 1))).toMatchObject({ "apart.sandbox_accounts": -1 }); // prettier-ignore
    const gone = await org({});
    await copyAction("A", gone, true);
    expect(await change(() => erasedAt(gone, 0))).toMatchObject({ "apart.sandbox_accounts": -1 });
  });

  it("errors: a check whose read could not be made, on the day of its answer", async () => {
    const c = await change(async () => {
      await check(caller("A"), 1, { verdict: "UNVERIFIABLE", code: "read_failed" });
      await check(caller("B"), 1, { verdict: "PENDING", code: "provider_unavailable" });
      await check(caller("B"), 1, { verdict: "UNVERIFIABLE", code: "ambiguous" });
    });
    expect(c).toMatchObject({ "errors@1": 2, "checks_other@1": 3 });
    const late = await check(caller("A"), 1, { verdict: "UNVERIFIABLE", code: "read_failed" });
    const answered = (ago: string) =>
      x.raw((q) => q.query("update verifications set decided_at = now() - $2::interval where id = $1", [late, ago])); // prettier-ignore
    await answered("25 hours");
    expect(await change(() => answered("23 hours"))).toMatchObject({ "now.errors_24h": 1 });
  });

  it("receipts: one per action or verification, on the day of the first signature, publication and anchoring", async () => {
    await x.clear();
    let v = { id: "", verification: "" };
    const signed = await change(async () => {
      await x.signReceipt("A", 5);
      await x.signReceipt("A", 4); // a second version of the same receipt
      v = await x.signVerification("B", 3);
    });
    expect(signed).toMatchObject({ "receipts_signed@5": 1, "receipts_signed@3": 1, "now.anchor_waiting": 2, "funnel.first_signed_receipt": 2 }); // prettier-ignore
    expect(signed["receipts_signed@4"]).toBeUndefined();

    const shown = await change(async () => {
      await publish("receipt", x.ten.A.org, x.ten.A.action, 4, false);
      await publish("receipt", x.ten.A.org, x.ten.A.action, 3);
      await publish("receipt", x.ten.A.org, x.ten.A.action, 2, false);
      await publish("receipt", x.ten.A.org, x.ten.A.action, 1);
      await publish("verification", x.ten.B.org, v.verification, 3, false);
      await publish("verification", x.ten.B.org, v.verification, 2);
    });
    expect(shown).toEqual({
      "receipts_public@3": 1,
      "receipts_public@2": 1,
      "funnel.made_public": 2,
    });

    const batch = await x.ownerBatch();
    await x.verificationLeaf({ org: x.ten.B.org, signature: v.id, verification: v.verification, batch }); // prettier-ignore
    const state = (chain: string, seq: number, s: string, ago: number) =>
      x.raw((c) =>
        c.query(
          `insert into receipt_anchor_events (id, batch_id, chain, seq, state, attempt_id, evidence, made_by, recorded_at)
           values (gen_random_uuid(), $1, $2, $3, $4, gen_random_uuid(), case when $4 = 'anchored' then '{}'::jsonb end, 'worker',
                   date_trunc('day', now(), 'UTC') - $5 * interval '1 day')`,
          [batch, chain, seq, s, ago],
        ),
      ); // prettier-ignore
    const { rows } = await x.q<{ c: string }>(
      `select distinct m[1] as c from pg_constraint, regexp_matches(pg_get_constraintdef(oid), '''([a-z0-9]+:[A-Za-z0-9]+)''', 'g') m
        where conname like 'receipt_anchor_events_chain%'`,
    );
    const [one = "", two = one] = rows.map((r) => r.c);
    expect(await change(() => state(one, 1, "sent", 2))).toEqual({});
    expect(await change(() => state(one, 2, "anchored", 1))).toEqual({ "receipts_anchored@1": 1, "now.anchor_waiting": -1 }); // prettier-ignore
    expect(await change(() => state(two, 3, "anchored", 0))).toEqual({});
  });

  it("of test orgs and their client orgs nothing is left in the totals but `apart`", async () => {
    // Every account becomes a test org: whatever a case above counted for a tenant must go.
    const mark = (on: boolean) =>
      x.raw((c) =>
        c.query("update organizations set internal = $1 where kind = 'platform' and id <> $2", [on, PUBLIC_ORG]),
      );
    const before = flat(await totals());
    for (const k of ["receipts_signed@5", "receipts_public@3", "receipts_anchored@1", "errors@3", "errors@1", "jobs_waiting@1", "checks_mismatch@2"])
      expect([k, (before[k] ?? 0) > 0]).toEqual([k, true]);
    await mark(true);
    const left = Object.entries(flat(await totals())).filter(([k, v]) => v !== 0 && !/^now\.jobs/.test(k));
    await mark(false);
    expect(left.map(([k]) => k).sort()).toEqual([
      "apart.checks", "apart.test_orgs", "checks_verified@1",
      "public_page.checks_30d", "public_page.checks_7d", "public_page.checks_90d",
    ]);
  }); // prettier-ignore

  it("an erased account is no account from then on; what the erasure keeps stays counted", async () => {
    await check(caller("B"), 1);
    await check(caller("B"), 8);
    const c = await change(() => x.erase("B"));
    expect(c).toMatchObject({ "accounts@0": -1, "now.accounts": -1, "funnel.accounts": -1, "funnel.first_check": -1 }); // prettier-ignore
    expect(c["now.active_7d"]).toBe(-1);
    expect(c["now.active_prev_7d"]).toBe(-1);
    // Its verification's anchor leaf is deleted: that receipt is not anchored, and waits for nothing.
    expect(c["receipts_anchored@1"]).toBe(-1);
    expect(c["now.anchor_waiting"]).toBeUndefined();
    expect(
      Object.keys(c).filter((k) =>
        /^(accounts@[1-9]|checks_|receipts_signed|new_accounts)/.test(k),
      ),
    ).toEqual([]);
    // The erasure deletes the signatures of an action's receipt: it is no longer a signed one.
    const a = await change(() => x.erase("A"));
    expect(a).toMatchObject({ "receipts_signed@5": -1, "now.anchor_waiting": -1 });
    expect(Object.keys(a).filter((k) => /^(checks_|receipts_public)/.test(k))).toEqual([]);
    // On the days before its erasure it was an account.
    const old = await org({ ago: 6 });
    expect(await change(() => erasedAt(old, 3))).toEqual({
      "accounts@3": -1, "accounts@2": -1, "accounts@1": -1, "accounts@0": -1,
      "now.accounts": -1, "funnel.accounts": -1,
    }); // prettier-ignore
  });

  it("jobs: due and not taken are waiting; due or held past the lease for over ten minutes are stuck", async () => {
    const job = (status: string, run: string, lease: string | null) =>
      x.raw((c) =>
        c.query(
          `insert into jobs (id, org_id, kind, action_id, status, run_after, lease_until, claim_token)
           values (gen_random_uuid(), $1, 'expire', gen_random_uuid(), $2, now() + $3::interval, now() + $4::interval,
                   case when $4::text is null then null else gen_random_uuid() end)`,
          [x.ten.A.org, status, run, lease],
        ),
      );
    expect(await change(() => job("queued", "1 hour", null))).toEqual({});
    expect(await change(() => job("queued", "-1 minute", null))).toEqual({ "now.jobs_waiting": 1 });
    expect(await change(() => job("queued", "-9 minutes", null))).toEqual({
      "now.jobs_waiting": 1,
    });
    expect(await change(() => job("queued", "-11 minutes", null))).toEqual({ "now.jobs_waiting": 1, "now.jobs_stuck": 1 }); // prettier-ignore
    expect(await change(() => job("claimed", "-1 hour", "1 minute"))).toEqual({});
    expect(await change(() => job("claimed", "-1 hour", "-11 minutes"))).toEqual({
      "now.jobs_stuck": 1,
    });
    expect(await change(() => job("done", "-1 hour", null))).toEqual({});
    // Every queue counts.
    const org = `'${x.ten.B.org}', gen_random_uuid()`;
    for (const [table, columns, values] of [
      ["verification_jobs", "org_id, verification_id", org],
      ["verification_sign_jobs", "org_id, verification_id", org],
      ["evidence_pack_sign_jobs", "org_id, action_id, audience", `${org}, 'private'`],
      ["confirmation_sign_jobs", "org_id, confirmation_id", org],
      ["receipt_anchor_jobs", "kind", "'anchor_build'"],
    ]) {
      const due = () =>
        x.raw((c) =>
          c.query(
            `insert into ${table ?? ""} (id, ${columns ?? ""}, status, run_after, created_at)
             values (gen_random_uuid(), ${values ?? ""}, 'queued', now() - interval '1 minute', now())`,
          ),
        );
      expect([table, await change(due)]).toEqual([table, { "now.jobs_waiting": 1 }]);
    }
  });

  it("stays quick with many accounts and little memory: no step is accounts times rows", async () => {
    await x.raw((c) =>
      c.query(
        `with o as (insert into organizations (id, kind, name, created_at)
                    select gen_random_uuid(), 'platform', 'n', now() - interval '40 days' from generate_series(1, 6000) returning id)
         insert into verifications (id, org_id, agent_id, api_key_id, type, provider, since, tier, wait,
             idempotency_key, request_sha256, expected_sha256, state, created_at)
         select gen_random_uuid(), o.id, $1, $2, 'notion.create_page', 'notion', now(), 'lite', 'sync', gen_random_uuid()::text,
             repeat('a', 64), repeat('b', 64), 'reading', now() - n * interval '1 day'
           from o, generate_series(1, 5) n`,
        [x.ten.A.agent, x.ten.A.keys[0]],
      ),
    );
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin read only");
      await c.query("set local work_mem = '64kB'");
      await c.query("set local statement_timeout = '15s'");
      const r = await c.query<{ n: string }>(
        "select owner_totals()->'funnel'->>'first_check' as n",
      );
      expect(Number(r.rows[0]?.n)).toBeGreaterThanOrEqual(6000);
    } finally {
      await c.query("rollback");
      c.release();
    }
  }, 60_000);

  /** Runs `text` as `role` in a read-only transaction; the SQLSTATE, or "ok". */
  const as = async (role: string, text: string): Promise<string> => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin read only");
      await c.query(`set local role ${role}`);
      await c.query(text);
      return "ok";
    } catch (e) {
      return (e as { code?: string }).code ?? "no code";
    } finally {
      await c.query("rollback");
      c.release();
    }
  };

  it("only levyrail_owner_read runs it, and that role has nothing else", async () => {
    expect(await as(ROLE, "select public.owner_totals()")).toBe("ok");
    for (const role of ["levyrail_app", "levyrail_worker", "levyrail_auth", "levyrail_ops"])
      expect([role, await as(role, "select public.owner_totals()")]).toEqual([role, "42501"]);
    expect(await as(ROLE, "select count(*) from public.organizations")).toBe("42501");
    const { rows: tables } = await x.q(
      `select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace
          and ((c.relkind in ('r', 'p', 'v', 'm') and (has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
                or has_any_column_privilege($1, c.oid, 'SELECT, INSERT, UPDATE')))
            or (c.relkind = 'S' and has_sequence_privilege($1, c.oid, 'USAGE, SELECT, UPDATE')))`,
      [ROLE],
    );
    expect(tables).toEqual([]);
    const { rows: own } = await x.q(
      `select p.proname::text as name from pg_proc p where p.pronamespace = 'public'::regnamespace
          and has_function_privilege($1, p.oid, 'EXECUTE')
          and ((p.prosecdef and p.prorettype <> 'trigger'::regtype) or not has_function_privilege('public', p.oid, 'EXECUTE'))`,
      [ROLE],
    );
    expect(own).toEqual([{ name: "owner_totals" }]);
    const { rows: role } = await x.q(
      `select rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication,
              (select count(*)::int from pg_auth_members m where m.member = r.oid) as groups
         from pg_roles r where rolname = $1`,
      [ROLE],
    );
    expect(role).toEqual([{ rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, groups: 0 }]); // prettier-ignore
  });

  it("the migration refuses a role of that name that is not the plain group (0P000)", async () => {
    const file = await readFile(
      new URL("../drizzle/0199_owner_totals.sql", import.meta.url),
      "utf8",
    );
    const guard = file.split("--> statement-breakpoint").find((s) => s.includes("must not have"));
    const after = async (alter: string | null) => {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        if (alter !== null) await c.query(alter);
        await c.query(guard ?? "select 1/0");
        return "ok";
      } catch (e) {
        return (e as { code?: string }).code;
      } finally {
        await c.query("rollback");
        c.release();
      }
    };
    expect(await after(null)).toBe("ok");
    for (const s of [
      "alter role levyrail_owner_read login",
      "alter role levyrail_owner_read createrole",
      "grant levyrail_app to levyrail_owner_read",
    ])
      // prettier-ignore
      expect([s, await after(s)]).toEqual([s, "0P000"]);
  });
});
