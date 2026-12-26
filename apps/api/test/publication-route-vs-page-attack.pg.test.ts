// REAL POSTGRES, attack file for `POST /v1/actions/{id}/publication` against the page its link opens,
// `GET /public/receipts/{public_id}` (finding C4-F6, #2240; ADR-005 §2.11, ADR-037 §2 and §3,
// docs/api-spec-v1.md §6.6). A link is made public only when the page can show the receipt.
//
// Each set below is one action shape and its verifier runs, made for two tenants, each with its own
// site. The verifier does not run here: its rows and its event are written directly, as the database
// owner, and only the database's own evidence check (0048) judges them. No adapter plans a page check
// and a connector read together today (api-spec §6.6); on an `http.request` the receipt contract
// refuses such a run, so the set that has one only shows that an older run does not count. Every `200` of the route is followed by a read of the page, which must show that action.
// Every `409` leaves no row; where the database alone would allow it (`db: true`), the test publishes
// past the route and reads the page, so the refusal rests on what the page does and not on what the
// route says.
//
// A `connector_read` row is never projected today (ADR-005 §2.11, clarification of 10/12), so a
// receipt that rests on one, alone or beside a page check, is `409`, though the database already
// accepts it (0157). When ADR-037 §3 ships, the three `409` sets with `db: true` change with it:
// the connector read alone, and the two mixed ones (ADR-037 §2; api-spec §6.6, a mixed receipt
// "keeps the generic shape").
//
// Not here: the role, session, CSRF and body rules (role-admin-row, publication-route), the exact
// fields of the page (public-receipt-route), sandbox actions, erased organisations, and a new id after
// a withdrawal with the old id staying 404. The file is over the usual size because it is one table
// over one harness; splitting it would copy the harness.
import { randomUUID } from "node:crypto";
import {
  actionEvents,
  actions,
  beginDispatch,
  claimJobs,
  cmsDrafts,
  cmsSites,
  createApiKey,
  issueExecutionToken,
  jobs,
  recordDispatchOutcome,
  setReceiptPublication,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { FakeCms, PEPPER, call } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const HOUR = 3_600_000;
const CHECK_URL = "https://api.example.com/orders/1234";
const HASH = "c".repeat(64);

type Kind = "http.request" | "notion.update_page" | "cms.publish_post";
/** One stored check row; the name says the check and, when it is not a public pass, what differs. */
type Row =
  | "http_check"
  | "http_check:fail"
  | "http_check:dev_allowed"
  | "connector_read"
  | "rest_readback"
  | "public_url"
  | "public_url:unknown";
/** The rows of one verifier run; its event is FAILED when a row failed, else VERIFIED. */
type Run = Row[];
interface CheckSet {
  name: string;
  kind: Kind;
  /** The verifier runs, oldest first: the last one is what the receipt rests on. */
  runs: Run[];
  route: 200 | 409;
  /** What the database alone says (`receipt_publishable`). */
  db: boolean;
}

const NOTION = { kind: "notion.update_page" } as const;
const HTTP = { kind: "http.request" } as const;
const SHOWN = { route: 200, db: true } as const;
/** The page is the generic 404 when it is published past the route. */
const ONLY_DB = { route: 409, db: true } as const;
const REFUSED = { route: 409, db: false } as const;
const MIXED: Run = ["http_check", "connector_read"];
const SEEN: Run = ["public_url", "connector_read"];
const SETS: CheckSet[] = [
  { name: "one page check", ...HTTP, runs: [["http_check"]], ...SHOWN },
  { name: "two page checks", ...HTTP, runs: [["http_check", "http_check"]], ...SHOWN },
  {
    name: "a CMS post read back and seen",
    kind: "cms.publish_post",
    runs: [["rest_readback", "public_url"]],
    ...SHOWN,
  },
  { name: "one connector read", ...NOTION, runs: [["connector_read"]], ...ONLY_DB },
  { name: "a page check and a connector read", ...NOTION, runs: [SEEN], ...ONLY_DB },
  { name: "a connector read, then both", ...NOTION, runs: [["connector_read"], SEEN], ...ONLY_DB },
  { name: "both, then a page check", ...HTTP, runs: [MIXED, ["http_check"]], ...SHOWN },
  {
    name: "a pass, then a fail",
    ...HTTP,
    runs: [["http_check"], ["http_check:fail"]],
    ...REFUSED,
  },
  {
    name: "a pass, then a dev address",
    ...HTTP,
    runs: [["http_check"], ["http_check", "http_check:dev_allowed"]],
    ...REFUSED,
  },
  {
    name: "a pass beside an unknown",
    ...HTTP,
    runs: [["http_check", "public_url:unknown"]],
    ...REFUSED,
  },
];

interface Person {
  user: string;
  cookie: string;
  csrf: string;
}
interface Made {
  action: string;
  postId: string;
  /** The API keys that proposed and approved it. */
  keys: string[];
}

describePg("the publication route against the public page (attack, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const cms = new FakeCms();
  let logged: unknown[] = [];
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      cmsReader: cms,
      logger: { error: (...a: unknown[]) => void logged.push(a) },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    logged = [];
  });

  /** A signed-in `admin` of the tenant's org. */
  const admin = async (t: DelegatedTenant): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${t.org}::uuid, 'admin', ${personId}::uuid, 'admin')`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      user,
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  /** A Notion account of the org, live since before every read of this file. */
  const account = async (t: DelegatedTenant) => {
    const id = randomUUID();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id, created_at)
            values (${id}::uuid, ${t.org}::uuid, 'notion', 'Account', null, ${`connector/${id}`}, ${t.user}::uuid,
                    clock_timestamp() - interval '24 hours')`,
      );
    });
    return id;
  };

  /**
   * An action proposed and approved through the API, then executed: a delegated one by its token and
   * its agent's report, a CMS post by the worker's own dispatch functions.
   */
  const executed = async (t: DelegatedTenant, kind: Kind): Promise<Made> => {
    const k = String(++n);
    const agent = await createApiKey(
      pgx.admin,
      t.org,
      ["workflows:write", "actions:write", "actions:read"],
      { pepper: PEPPER, agentId: t.agent },
    );
    const human = await createApiKey(pgx.admin, t.org, ["approvals:decide", "actions:read"], {
      pepper: PEPPER,
      userId: t.user,
    });
    const expires_at = new Date(Date.now() + HOUR).toISOString();
    const estimate = { amount_micros: "0", currency: "USD" };
    const keys = [agent.id, human.id];
    let postId = "";
    let body: Record<string, unknown>;
    if (kind === "cms.publish_post") {
      const w = await call(app, "POST", "/v1/workflows", agent.key, { site_id: t.site }, `w-${k}`);
      expect(w.status).toBe(201);
      const flow = (await w.json()) as { workflow_id: string; post_id: string };
      postId = flow.post_id;
      body = { workflow_id: flow.workflow_id, title: "Title", content: "Body", expires_at };
    } else if (kind === "http.request") {
      const verification = {
        check: "http_check",
        url: CHECK_URL,
        expect: { status: 200, body_contains: "1234" },
      };
      const url = "https://api.example.com/v1/orders";
      const payload = { method: "POST", url, summary: "Create order", verification };
      body = { type: kind, payload, estimate, expires_at };
    } else {
      const payload = { page_id: randomUUID(), properties: { Status: "Done" } };
      body = { type: kind, payload, estimate, expires_at };
    }
    const proposed = await call(app, "POST", "/v1/actions", agent.key, body, `k-${k}`);
    expect(proposed.status, await proposed.clone().text()).toBe(201);
    const p = (await proposed.json()) as { action_id: string; snapshot_hash: string };
    const decision = { decision: "approve", snapshot_hash: p.snapshot_hash };
    const path = `/v1/approvals/${p.action_id}/decision`;
    const decided = await call(app, "POST", path, human.key, decision);
    expect([200, 201], await decided.clone().text()).toContain(decided.status);

    if (kind === "cms.publish_post") {
      const now = new Date();
      const claimed = await claimJobs(pgx.worker, now, 600, 50, ["dispatch"]);
      const job = claimed.find((j) => j.actionId === p.action_id);
      if (job === undefined) throw new Error("no dispatch job for the action");
      const d = await withOrg(pgx.worker, t.org, (tx) => beginDispatch(tx, cms, job, now));
      if (d.outcome !== "dispatch") throw new Error(`dispatch was ${d.outcome}`);
      const link = `${siteUrl(t)}/p/`;
      const post = { postId, status: "publish", version: "v2", title: "Title", content: "Body" };
      const result = { kind: "succeeded", post: { ...post, link } } as const;
      await withOrg(pgx.worker, t.org, (tx) =>
        recordDispatchOutcome(tx, job, d.attemptNo, result, new Date()),
      );
      return { action: p.action_id, postId, keys };
    }
    const tokenId = randomUUID();
    const tokenHash = hex(`token:${p.action_id}`);
    await withOrg(pgx.app, t.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: p.action_id,
        tokenId,
        apiKeyId: agent.id,
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${p.action_id}`,
      }),
    );
    const started = { org: t.org, key: agent.id, action: p.action_id, op: "", tokenId, tokenHash };
    await reportDelegated(pgx.app, started, "succeeded");
    return { action: p.action_id, postId, keys };
  };
  const sites = new Map<string, string>();
  const siteUrl = (t: DelegatedTenant) => sites.get(t.org) ?? "";

  /** The stored form of one check: what the verifier writes for it. */
  const stored = (t: DelegatedTenant, m: Made, accountId: string, row: Row) => {
    const fetched_at = new Date().toISOString();
    const read = { fetched_at, redirects: [], http_status: 200, body_bytes: 10, body_sha256: HASH };
    const [check = "", variant] = row.split(":");
    switch (check) {
      case "http_check":
        return {
          check,
          result: variant === "fail" ? "fail" : "pass",
          addressClass: variant === "dev_allowed" ? "dev_allowed" : "public",
          evidence: {
            ...read,
            url: CHECK_URL,
            final_url: CHECK_URL,
            http_status: variant === "fail" ? 404 : 200,
            expected: { status: 200, body_contains: true, body_sha256: false },
            checks: {
              status: variant !== "fail",
              body_contains: variant === "fail" ? null : true,
              body_sha256: null,
            },
            error: null,
          },
        };
      case "connector_read":
        return {
          check,
          result: "pass",
          connectorAccountId: accountId,
          evidence: { fetched_at, provider: "notion", verdict: "pass", object_id: "obj-1" },
        };
      case "rest_readback":
        return {
          check,
          result: "pass",
          evidence: {
            fetched_at,
            post_id: m.postId,
            status: "publish",
            modified_gmt: fetched_at.slice(0, 19),
            content_hash: HASH,
            expected_content_hash: HASH,
            checks: { post_id: true, published: true, content: true },
            link: `${siteUrl(t)}/p/`,
            error: null,
          },
        };
      default:
        return {
          check,
          result: variant === "unknown" ? "unknown" : "pass",
          ...(variant === "unknown" ? {} : { addressClass: "public" }),
          evidence: {
            ...read,
            url: `${siteUrl(t)}/p/`,
            final_url: `${siteUrl(t)}/p/`,
            markers: { postid_class: true, title: true },
            error: null,
          },
        };
    }
  };
  /** One verifier run: the rows of one job and the event that cites exactly them. */
  const verify = (t: DelegatedTenant, m: Made, accountId: string, run: Run) =>
    withOrg(pgx.admin, t.org, async (tx) => {
      const base = { orgId: t.org, actionId: m.action };
      // The run the execution scheduled, when it is still open; else a new one.
      const [open] = await tx
        .select()
        .from(jobs)
        .where(
          and(eq(jobs.actionId, m.action), eq(jobs.kind, "verify"), eq(jobs.status, "queued")),
        );
      const [job] = open
        ? [open]
        : await tx
            .insert(jobs)
            .values({ ...base, kind: "verify", runAfter: new Date(Date.now() - 48 * HOUR) })
            .returning();
      const jobId = job?.id ?? "";
      const ids: string[] = [];
      for (const row of run) {
        const [r] = await tx
          .insert(verificationResults)
          .values({ ...base, jobId, checkedAt: new Date(), ...stored(t, m, accountId, row) })
          .returning();
        ids.push(r?.id ?? "");
      }
      const [a] = await tx.select().from(actions).where(eq(actions.id, m.action));
      await tx.insert(actionEvents).values({
        ...base,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: run.includes("http_check:fail") ? "FAILED" : "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: ids },
        occurredAt: new Date(),
      });
      await tx.execute(sql`select finish_job(${jobId}::uuid, 'cancelled', null)`);
    });

  const made = async (name: string, set: CheckSet) => {
    const tenant = await delegatedTenant(pgx, `${name}${String(++n)}`, 1_000_000n);
    // A site with a public name: the page shows no host of a local-only suffix (api-spec §6.6).
    const baseUrl = `https://site-${String(n)}.example.com`;
    const wordpress = { orgId: tenant.org, kind: "wordpress", baseUrl, credentialRef: "WP_DEMO" };
    const [site] = await pgx.admin.insert(cmsSites).values(wordpress).returning();
    await pgx.admin
      .insert(cmsDrafts)
      .values({ orgId: tenant.org, siteId: site?.id ?? "", postId: "200" });
    const t = { ...tenant, site: site?.id ?? "" };
    sites.set(t.org, baseUrl);
    const m = await executed(t, set.kind);
    const accountId = await account(t);
    for (const run of set.runs) await verify(t, m, accountId, run);
    const person = await admin(t);
    // What the page never names (api-spec §6.6): tenant, site, user, agent and key ids.
    const hidden = [t.org, t.site, t.user, t.agent, person.user, accountId, ...t.keys, ...m.keys];
    return { t, action: m.action, person, hidden };
  };
  /** Every header, with its value: two refusals must not be told apart by one. */
  const headers = (r: Response) => Object.fromEntries(r.headers);
  const publish = async (p: Person, id: string, on = true) => {
    const r = await app.request(`/v1/actions/${id}/publication`, {
      method: "POST",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ public: on }),
    });
    const text = await r.text();
    const json = JSON.parse(text) as { public_id?: string | null; code?: string };
    return { status: r.status, headers: headers(r), text, json };
  };
  const page = async (publicId: string) => {
    const r = await app.request(`/public/receipts/${encodeURIComponent(publicId)}`);
    return { status: r.status, headers: headers(r), text: await r.text() };
  };
  const rows = (action: string) =>
    queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from receipt_publications where action_id = ${action}::uuid`,
    ).then((r) => r[0]?.n);
  const dbSays = (id: string) =>
    queryRows<{ ok: boolean }>(pgx.admin, sql`select receipt_publishable(${id}::uuid) as ok`).then(
      (r) => r[0]?.ok,
    );

  it.each(SETS)("$name: route $route, and the page agrees, in two tenants", async (set) => {
    const [a, b] = [await made("PaA", set), await made("PaB", set)];
    const pairs = [
      [a, b],
      [b, a],
    ] as const;
    const never = await page("Z".repeat(22));
    expect(never.status).toBe(404);
    // The other tenant's admin gets the answer of an id that does not exist, headers and body.
    for (const [own, other] of pairs) {
      const unknown = await publish(other.person, randomUUID());
      expect(unknown.status).toBe(404);
      expect(await publish(other.person, own.action)).toEqual(unknown);
      expect(await publish(other.person, own.action, false)).toEqual(unknown);
      expect(await rows(own.action)).toBe(0);
      expect(await dbSays(own.action)).toBe(set.db);
    }

    if (set.route === 409) {
      for (const { t, action, person } of [a, b]) {
        const r = await publish(person, action);
        expect([r.status, r.json.code]).toEqual([409, "not_publishable"]);
        expect(await rows(action)).toBe(0);
        // A withdrawal of what was never public is not an error, and writes nothing.
        expect((await publish(person, action, false)).status).toBe(200);
        expect(await rows(action)).toBe(0);

        // Past the route: the database refuses it too, or the page does not show it.
        const direct = withOrg(pgx.app, t.org, (tx) =>
          setReceiptPublication(tx, { actionId: action, userId: t.user, public: true }),
        );
        if (!set.db) {
          await expect(direct).rejects.toMatchObject({ code: "not_publishable" });
          continue;
        }
        const { publicId } = await direct;
        const shown = await page(publicId ?? "");
        expect(shown).toEqual(never);
      }
      expect(logged).toEqual([]);
      return;
    }

    // Both are made public before either page is read.
    const links = new Map<string, string>();
    for (const { action, person } of [a, b]) {
      const r = await publish(person, action);
      expect(r.status, r.text).toBe(200);
      expect(r.json.public_id).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);
      links.set(action, r.json.public_id ?? "");
      // A second click changes nothing.
      expect((await publish(person, action)).text).toBe(r.text);
      expect(await rows(action)).toBe(1);
    }
    const link = (x: typeof a) => links.get(x.action) ?? "";
    expect(link(a)).not.toBe(link(b));
    const latest = (set.runs.at(-1) ?? []).map((row) => [row, "pass"]).sort();
    const shows = async (x: typeof a, other: typeof a) => {
      const r = await page(link(x));
      expect(r.status, "a link whose page is not there").toBe(200);
      const doc = JSON.parse(r.text) as {
        action_id: string;
        verification: { checks: { check: string; result: string }[] };
      };
      expect(doc.action_id).toBe(x.action);
      expect(doc.verification.checks.map((c) => [c.check, c.result]).sort()).toEqual(latest);
      for (const id of [...a.hidden, ...b.hidden]) expect(r.text).not.toContain(id);
      if (set.kind === "cms.publish_post") expect(r.text).toContain(siteUrl(x.t));
      expect(r.text).not.toContain(siteUrl(other.t));
    };
    for (const [own, other] of pairs) {
      await shows(own, other);
      // The other tenant cannot withdraw it: the same 404, and the page stays.
      const unknown = await publish(other.person, randomUUID(), false);
      expect(unknown.status).toBe(404);
      expect(await publish(other.person, own.action, false)).toEqual(unknown);
      await shows(own, other);
    }
    // A's withdrawal ends A's page, as an id that never existed, and only A's.
    expect((await publish(a.person, a.action, false)).status).toBe(200);
    expect(await page(link(a))).toEqual(never);
    await shows(b, a);
    expect((await publish(b.person, b.action, false)).status).toBe(200);
    expect(await page(link(b))).toEqual(never);
    expect(logged).toEqual([]);
  });
});
