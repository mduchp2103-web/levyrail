// REAL POSTGRES, docs/api-spec-v1.md §4.12a and F3 spec §3: the report branding routes over
// `dbBrandingStore` (migration 0079) under role levyrail_app. Two tenants (A, B), each with two
// people and two sites. What is proved: the org is the session's (never the body's), a tenant
// never reads nor changes another's row, every PUT appends one event row that holds no text,
// and only a signed-in person with the CSRF header writes.
import { randomUUID } from "node:crypto";
import { ReportBranding, ReportBrandingResponse } from "@levyrail/contracts/api";
import { cmsSites, createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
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
import { dbBrandingStore } from "../src/db-branding-store.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const PATH = "/v1/report/branding";
const BRANDING = {
  display_name: "Agency Ann",
  logo_url: "https://cdn.example.com/logo.png",
  accent_color: "#1a2b3c",
  footer_text: "Secret footer line",
};

interface Person {
  cookie: string;
  csrf: string;
  user: string;
  org: string;
}

describePg("report branding routes (§4.12a, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      branding: dbBrandingStore(pgx.app),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`b-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid)`,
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
  /** A tenant with a second site (hard rule 16). */
  const withTwoSites = async (name: string) => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    await pgx.admin.insert(cmsSites).values({
      orgId: t.org,
      kind: "wordpress",
      baseUrl: `https://${name.toLowerCase()}-2.example`,
      credentialRef: "WP_DEMO",
    });
    return t;
  };
  const tenants = async () => {
    const k = String(++n);
    const a = await withTwoSites(`BrA${k}`);
    const b = await withTwoSites(`BrB${k}`);
    return { a, b, pa: await signIn(a), pa2: await signIn(a), pb: await signIn(b) };
  };
  const put = (p: Person, body: unknown, csrf = true) =>
    app.request(PATH, {
      method: "PUT",
      headers: {
        Cookie: p.cookie,
        ...(csrf ? { "X-CSRF-Token": p.csrf } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const get = async (p: Person) => {
    const r = await app.request(PATH, { headers: { Cookie: p.cookie } });
    expect(r.status).toBe(200);
    return ReportBrandingResponse.parse(await r.json()).branding;
  };
  const code = async (r: Response) => ((await r.json()) as { code?: string }).code;
  const rows = (org: string) =>
    queryRows<{ display_name: string; updated_by: string }>(
      pgx.admin,
      sql`select display_name, updated_by::text from report_branding where org_id = ${org}::uuid`,
    );
  const events = (org: string) =>
    queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select * from report_branding_events where org_id = ${org}::uuid order by recorded_at`,
    );

  it("A's PUT is stored as A's and read back by A; B reads null and its PUT leaves A's row", async () => {
    const { a, b, pa, pa2, pb } = await tenants();
    expect(await get(pa)).toBeNull();
    const r = await put(pa, BRANDING);
    expect(r.status).toBe(200);
    const saved = ReportBranding.parse(await r.json());
    expect(saved).toMatchObject(BRANDING);
    expect(await get(pa)).toEqual(saved);
    expect(await get(pa2)).toEqual(saved);
    expect(await get(pb)).toBeNull();
    expect(await rows(a.org)).toEqual([{ display_name: "Agency Ann", updated_by: pa.user }]);

    const own = await put(pb, { ...BRANDING, display_name: "Bee" });
    expect(own.status).toBe(200);
    expect(await get(pa)).toEqual(saved);
    expect((await get(pb))?.display_name).toBe("Bee");
    expect(await rows(a.org)).toEqual([{ display_name: "Agency Ann", updated_by: pa.user }]);
    expect(await rows(b.org)).toEqual([{ display_name: "Bee", updated_by: pb.user }]);
    expect(await events(a.org)).toHaveLength(1);
    expect(await events(b.org)).toHaveLength(1);
  });

  it("a body that names an org or a user is refused and stores nothing anywhere", async () => {
    const { a, b, pb } = await tenants();
    for (const extra of [{ org_id: a.org }, { user_id: a.user }, { updated_by: a.user }]) {
      const r = await put(pb, { ...BRANDING, ...extra });
      expect([r.status, await code(r)]).toEqual([400, "validation_failed"]);
    }
    expect(await rows(a.org)).toEqual([]);
    expect(await rows(b.org)).toEqual([]);
    expect(await events(a.org)).toEqual([]);
    expect(await events(b.org)).toEqual([]);
  });

  it("two identical PUTs append two event rows, by the session's user, holding no text", async () => {
    const { a, pa, pa2 } = await tenants();
    expect((await put(pa, BRANDING)).status).toBe(200);
    expect((await put(pa2, BRANDING)).status).toBe(200);
    const ev = await events(a.org);
    expect(ev.map((e) => e.actor_user_id)).toEqual([pa.user, pa2.user]);
    for (const e of ev) {
      expect(e).toMatchObject({ has_logo: true, has_accent_color: true, has_footer: true });
      const text = JSON.stringify(e);
      for (const v of Object.values(BRANDING)) expect(text).not.toContain(v);
    }
    expect(await rows(a.org)).toEqual([{ display_name: "Agency Ann", updated_by: pa2.user }]);
  });

  it("a key, a missing session or a missing CSRF header is refused and stores nothing", async () => {
    const { a, pa } = await tenants();
    const agent = (
      await createApiKey(pgx.admin, a.org, ["actions:write", "actions:read"], {
        pepper: PEPPER,
        agentId: a.agent,
      })
    ).key;
    for (const method of ["GET", "PUT"]) {
      const r = await app.request(PATH, {
        method,
        headers: { Authorization: `Bearer ${agent}`, "Content-Type": "application/json" },
        ...(method === "PUT" ? { body: JSON.stringify(BRANDING) } : {}),
      });
      expect([method, r.status, await code(r)]).toEqual([method, 403, "wrong_principal_kind"]);
      expect((await app.request(PATH, { method })).status).toBe(401);
    }
    const r = await put(pa, BRANDING, false);
    expect([r.status, await code(r)]).toEqual([403, "csrf_failed"]);
    expect(await rows(a.org)).toEqual([]);
    expect(await events(a.org)).toEqual([]);
  });
});
