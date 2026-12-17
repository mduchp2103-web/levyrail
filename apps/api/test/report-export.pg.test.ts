// REAL POSTGRES, docs/api-spec-v1.md §4.12b and ADR-027 §2.7: the audit export over
// `dbReportExportStore` (readReportWindow, record_report_export) under role levyrail_app. Two
// tenants (A, B), each with two sites and its own actions. What is proved: the file holds the
// session org's actions and no other's, the export is recorded as the session's user and org with
// the file's row count before the answer, a viewer is refused with nothing recorded, and a month
// with no action is a file with its header only.
import { randomUUID } from "node:crypto";
import { cmsSites } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
  startDelegated,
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
import { dbReportExportStore } from "../src/db-report-export-store.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);

interface Person {
  cookie: string;
  csrf: string;
  user: string;
  org: string;
}

describePg("audit export route (§4.12b, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    // The database's month, as the actions' created_at will read it, so a run across a UTC month
    // boundary does not split the actions from the month asked for.
    MONTH =
      (
        await queryRows<{ m: string }>(
          pgx.admin,
          sql`select to_char(now() at time zone 'UTC', 'YYYY-MM') as m`,
        )
      )[0]?.m ?? "";
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      reportExport: dbReportExportStore(pgx.app),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant, role: string): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`x-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${t.org}::uuid, ${role}, ${personId}::uuid, ${role})`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
      user,
      org: t.org,
    };
  };
  /** A tenant with a second site (hard rule 16) and two actions. */
  const tenantWithActions = async (name: string) => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    await pgx.admin.insert(cmsSites).values({
      orgId: t.org,
      kind: "wordpress",
      baseUrl: `https://${name.toLowerCase()}-2.example`,
      credentialRef: "WP_DEMO",
    });
    const first = await startDelegated(pgx.app, t, t.keys[0]);
    const second = await startDelegated(pgx.app, t, t.keys[1]);
    // One action on each of the tenant's two sites: the target of an action is the site's host.
    const hosts = [`one.${name.toLowerCase()}.example`, `two.${name.toLowerCase()}.example`];
    for (const [i, id] of [first.action, second.action].entries())
      await pgx.admin.execute(sql`
        insert into action_snapshots (id, org_id, action_id, schema_version, content, hash)
        values (gen_random_uuid(), ${t.org}::uuid, ${id}::uuid, 'levyrail.action.v1',
                ${JSON.stringify({ target: { host: hosts[i] } })}::jsonb, ${"ab".repeat(32)})`);
    return { t, actions: [first.action, second.action], hosts };
  };
  const tenants = async () => {
    const k = String(++n);
    const a = await tenantWithActions(`ExA${k}`);
    const b = await tenantWithActions(`ExB${k}`);
    return { a, b };
  };
  let MONTH = "";
  const exportOf = (p: Person, month = MONTH) =>
    app.request(`/v1/report/export?month=${month}`, {
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf },
    });
  const events = (org: string) =>
    queryRows<{ user_id: string; month: string; rows: number }>(
      pgx.admin,
      sql`select user_id::text, month, rows from report_export_events where org_id = ${org}::uuid order by created_at`,
    );

  it("A's admin gets A's actions and none of B's, and the export is recorded as A's", async () => {
    const { a, b } = await tenants();
    const pa = await signIn(a.t, "admin");
    const r = await exportOf(pa);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/csv");
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await r.arrayBuffer());
    for (const id of a.actions) expect(text).toContain(id);
    for (const id of b.actions) expect(text).not.toContain(id);
    for (const h of a.hosts) expect(text).toContain(h);
    for (const h of b.hosts) expect(text).not.toContain(h);
    const lines = text.trimEnd().split("\r\n");
    expect(lines.length).toBe(1 + a.actions.length);
    expect(await events(a.t.org)).toEqual([
      { user_id: pa.user, month: MONTH, rows: a.actions.length },
    ]);
    expect(await events(b.t.org)).toEqual([]);
  });

  it("B's owner gets only B's actions, and A's record is unchanged", async () => {
    const { a, b } = await tenants();
    const pa = await signIn(a.t, "owner");
    const pb = await signIn(b.t, "owner");
    expect((await exportOf(pa)).status).toBe(200);
    const r = await exportOf(pb);
    expect(r.status).toBe(200);
    const text = await r.text();
    for (const id of b.actions) expect(text).toContain(id);
    for (const id of a.actions) expect(text).not.toContain(id);
    for (const h of b.hosts) expect(text).toContain(h);
    for (const h of a.hosts) expect(text).not.toContain(h);
    expect(await events(a.t.org)).toHaveLength(1);
    expect(await events(b.t.org)).toEqual([
      { user_id: pb.user, month: MONTH, rows: b.actions.length },
    ]);
  });

  it("a viewer and an approver of A are 403 and nothing is recorded", async () => {
    const { a } = await tenants();
    for (const role of ["viewer", "approver"]) {
      const r = await exportOf(await signIn(a.t, role));
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ code: "insufficient_role", required_role: "admin" });
    }
    expect(await events(a.t.org)).toEqual([]);
  });

  it("a month with no action is the header line only, recorded with 0 rows", async () => {
    const { a } = await tenants();
    const pa = await signIn(a.t, "admin");
    const r = await exportOf(pa, "2001-01");
    expect(r.status).toBe(200);
    expect((await r.text()).trimEnd().split("\r\n")).toHaveLength(1);
    expect(await events(a.t.org)).toEqual([{ user_id: pa.user, month: "2001-01", rows: 0 }]);
  });

  it("a HEAD request records nothing and sends no file", async () => {
    const { a } = await tenants();
    const pa = await signIn(a.t, "admin");
    const r = await app.request(`/v1/report/export?month=${MONTH}`, {
      method: "HEAD",
      headers: { Cookie: pa.cookie, "X-CSRF-Token": pa.csrf },
    });
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("GET");
    expect(await events(a.t.org)).toEqual([]);
  });
});
