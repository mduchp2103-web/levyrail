// REAL POSTGRES: the report branding (migration 0079, F3 spec §3, api-spec §4.12a, issue #963)
// under role levyrail_app. Two tenants, two users each, and a client org of tenant A.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, readReportBranding, setReportBranding, users, withOrg } from "../src/index.js";
import { type Tenant, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
type Value = Omit<Parameters<typeof setReportBranding>[1], "userId">;

describePg("report branding (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { second: string }>;
  let clientOfA = "";

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 1, org));
      const [u] = await pgx.admin
        .insert(users)
        .values({ orgId: org, displayName: "Second" })
        .returning();
      ten[k] = { ...t, second: u?.id ?? "" };
    }
    clientOfA = await createOrg(pgx.admin, "A client", "seller", ten.A.org);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const full = (k: K): Value => ({
    displayName: `Agency ${k}`,
    logoUrl: `https://cdn.${k.toLowerCase()}.example/logo.png`,
    accentColor: k === "A" ? "#0a1b2c" : "#ffeedd",
    footerText: `Footer of ${k}\nsecond line`,
  });
  const read = (k: K) => withOrg(app, ten[k].org, (tx) => readReportBranding(tx));
  const set = (k: K, v: Value, userId = ten[k].user) =>
    withOrg(app, ten[k].org, (tx) => setReportBranding(tx, { userId, ...v }));
  const events = (org: string) =>
    queryRows<{ actor: string; logo: boolean; accent: boolean; footer: boolean }>(
      pgx.admin,
      sql`select actor_user_id::text as actor, has_logo as logo, has_accent_color as accent,
                 has_footer as footer
            from report_branding_events where org_id = ${org}::uuid order by recorded_at, id`,
    );
  const asOrg = (k: K, q: ReturnType<typeof sql>) =>
    withOrg(app, ten[k].org, (tx) => tx.execute(q));

  it("nothing is stored until the first save; each tenant then reads its own row only", async () => {
    expect(await read("A")).toBeNull();
    expect(await read("B")).toBeNull();
    const a = await set("A", full("A"));
    expect(a).toMatchObject(full("A"));
    expect(a.updatedAt).toBeInstanceOf(Date);
    expect(await read("B")).toBeNull();
    expect(await events(ten.A.org)).toEqual([
      { actor: ten.A.user, logo: true, accent: true, footer: true },
    ]);
    await set("B", full("B"));
    expect(await read("A")).toEqual(a);
    expect(await read("B")).toMatchObject(full("B"));
    // Through SQL too: a tenant sees one row and one org's events.
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, (tx) =>
        queryRows<{ t: string; org: string }>(
          tx,
          sql`select 'row' as t, org_id::text as org from report_branding
              union select 'event', org_id::text from report_branding_events order by 1`,
        ),
      );
      expect(seen).toEqual([
        { t: "event", org: ten[k].org },
        { t: "row", org: ten[k].org },
      ]);
    }
  });

  it("a save replaces the whole row and appends one event every time, also when nothing changed", async () => {
    const before = (await events(ten.A.org)).length;
    const bBefore = await events(ten.B.org);
    const lean: Value = { displayName: "Lean", logoUrl: null, accentColor: null, footerText: null };
    const first = await set("A", lean, ten.A.second);
    expect(first).toMatchObject(lean);
    expect(
      await queryRows<{ by: string }>(
        pgx.admin,
        sql`select updated_by::text as by from report_branding where org_id = ${ten.A.org}::uuid`,
      ),
    ).toEqual([{ by: ten.A.second }]);
    const again = await set("A", lean, ten.A.second);
    expect(again.updatedAt.getTime()).toBeGreaterThanOrEqual(first.updatedAt.getTime());
    await set("A", { ...lean, accentColor: "#123abc" });
    expect(await read("A")).toMatchObject({ ...lean, accentColor: "#123abc" });
    expect((await events(ten.A.org)).slice(before)).toEqual([
      { actor: ten.A.second, logo: false, accent: false, footer: false },
      { actor: ten.A.second, logo: false, accent: false, footer: false },
      { actor: ten.A.user, logo: false, accent: true, footer: false },
    ]);
    const [row] = await queryRows<{ by: string; n: string }>(
      pgx.admin,
      sql`select updated_by::text as by, (select count(*) from report_branding)::text as n
            from report_branding where org_id = ${ten.A.org}::uuid`,
    );
    expect(row).toEqual({ by: ten.A.user, n: "2" });
    // Tenant B is untouched.
    expect(await read("B")).toMatchObject(full("B"));
    expect(await events(ten.B.org)).toEqual(bBefore);
  });

  it("the actor must be a user of the session's own org; an agency does not write or read its client's row", async () => {
    const before = await events(ten.A.org);
    await expectDbError(set("A", full("A"), ten.B.user), /not a user of the organization/);
    await expectDbError(
      withOrg(app, clientOfA, (tx) => setReportBranding(tx, { userId: ten.A.user, ...full("A") })),
      /not a user of the organization/,
    );
    expect(await withOrg(app, clientOfA, (tx) => readReportBranding(tx))).toBeNull();
    // No org in the session: refused, nothing written.
    await expectDbError(
      app.execute(
        sql`select * from set_report_branding(${ten.A.user}::uuid, 'X', null, null, null)`,
      ),
      /not a user of the organization|app\.org_id|organization/,
    );
    expect(await events(ten.A.org)).toEqual(before);
    expect(await read("B")).toMatchObject(full("B"));
  });

  it("the tenant role writes only through the function", async () => {
    await expectDbError(
      asOrg("A", sql`update report_branding set display_name = 'x'`),
      /permission denied/,
    );
    await expectDbError(asOrg("A", sql`delete from report_branding`), /permission denied/);
    await expectDbError(
      asOrg(
        "A",
        sql`insert into report_branding (org_id, display_name, updated_at, updated_by)
            values (${ten.A.org}::uuid, 'x', now(), ${ten.A.user}::uuid)`,
      ),
      /permission denied/,
    );
    await expectDbError(
      asOrg(
        "A",
        sql`insert into report_branding_events (id, org_id, actor_user_id, has_logo, has_accent_color, has_footer)
            values (gen_random_uuid(), ${ten.A.org}::uuid, ${ten.A.user}::uuid, false, false, false)`,
      ),
      /permission denied/,
    );
  });

  it("the events are append-only even for the owner, and an event's actor is a user of its org", async () => {
    await expectDbError(
      pgx.admin.execute(sql`update report_branding_events set has_logo = true`),
      /append-only/,
    );
    await expectDbError(pgx.admin.execute(sql`delete from report_branding_events`), /append-only/);
    await expectDbError(pgx.admin.execute(sql`truncate report_branding_events`), /append-only/);
    await expectDbError(
      pgx.admin.execute(
        sql`insert into report_branding_events (id, org_id, actor_user_id, has_logo, has_accent_color, has_footer)
            values (gen_random_uuid(), ${ten.A.org}::uuid, ${ten.B.user}::uuid, false, false, false)`,
      ),
      /actor_user_id/,
    );
    await expectDbError(
      pgx.admin.execute(
        sql`update report_branding set updated_by = ${ten.B.user}::uuid where org_id = ${ten.A.org}::uuid`,
      ),
      /updated_by/,
    );
  });

  it("the database's floor: what the CHECKs refuse is stored by no path", async () => {
    const ok = full("A");
    const bad: [string, Value][] = [
      ["empty name", { ...ok, displayName: "" }],
      ["name of 81", { ...ok, displayName: "x".repeat(81) }],
      ["name with a line feed", { ...ok, displayName: "a\nb" }],
      ["name with a carriage return", { ...ok, displayName: "a\rb" }],
      ["name with a tab", { ...ok, displayName: "a\tb" }],
      ["http logo", { ...ok, logoUrl: "http://cdn.a.example/l.png" }],
      ["logo with a space", { ...ok, logoUrl: "https://cdn.a.example/l o.png" }],
      ["logo with a line feed", { ...ok, logoUrl: "https://cdn.a.example/\nx" }],
      ["logo of 501", { ...ok, logoUrl: `https://a.example/${"x".repeat(483)}` }],
      ["upper-case colour", { ...ok, accentColor: "#ABCDEF" }],
      ["short colour", { ...ok, accentColor: "#abc" }],
      ["colour with a tail", { ...ok, accentColor: "#abcdef\n" }],
      ["footer of 301", { ...ok, footerText: "x".repeat(301) }],
      ["footer with a tab", { ...ok, footerText: "a\tb" }],
      ["footer with a carriage return", { ...ok, footerText: "a\r\nb" }],
    ];
    const before = await read("A");
    const count = (await events(ten.A.org)).length;
    for (const [what, v] of bad)
      await expectDbError(set("A", v), /report_branding_/).catch((e: unknown) => {
        throw new Error(`${what}: ${String(e)}`);
      });
    expect(await read("A")).toEqual(before);
    expect((await events(ten.A.org)).length).toBe(count);
    // The edges that are allowed.
    const edge: Value = {
      displayName: "é".repeat(80),
      logoUrl: `https://a.example/${"x".repeat(482)}`,
      accentColor: "#000000",
      footerText: `${"y".repeat(299)}\n`,
    };
    expect(edge.logoUrl?.length).toBe(500);
    expect(await set("A", edge)).toMatchObject(edge);
  });
});
