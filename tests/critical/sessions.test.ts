// C4 adversarial cases for migration 0030 (PR #252): sessions and auth events. Real PostgreSQL
// 17, two tenants (and an agency parent with its client).
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";

type Q = (s: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
const h = (s: string) => createHash("sha256").update(s).digest("hex");

describePg("0030 sessions and auth events — C4 adversarial cases", () => {
  let pg: FreshPostgres;
  const org: Record<"A" | "B" | "parent" | "child", string> = {
    A: "",
    B: "",
    parent: "",
    child: "",
  };
  const user: Record<string, string> = {};
  const person: Record<string, string> = {};

  async function as(
    role: string,
    o: string | null,
    f: (q: Q) => Promise<unknown>,
  ): Promise<string> {
    const c = await pg.adminPool.connect();
    try {
      await c.query("begin");
      await c.query(`set local role ${role}`);
      if (o !== null) await c.query("select set_config('app.org_id', $1, true)", [o]);
      await f((s, p) => c.query(s, p));
      await c.query("commit");
      return "ok";
    } catch (e) {
      await c.query("rollback").catch(() => undefined);
      return (e as { code?: string }).code ?? "error";
    } finally {
      c.release();
    }
  }
  const admin = (s: string, p?: unknown[]) => pg.adminPool.query<Record<string, unknown>>(s, p);
  const fails = (s: string, p?: unknown[]) =>
    admin(s, p).then(
      () => "ok",
      (e: unknown) => (e as { code?: string }).code ?? "error",
    );
  async function session(side: string, secret: string, hours = 8) {
    const id = randomUUID();
    await admin(
      `insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
       values ($1, $2, $3, $4, $5, $6, now(), now() + make_interval(hours => $7))`,
      [id, org[side as "A"], user[side], person[side], h(secret), h("ip"), hours],
    );
    return id;
  }
  const resolve = (role: string, id: string, secret: string) => {
    const out: { rows: Record<string, unknown>[] } = { rows: [] };
    return as(role, null, async (q) => {
      out.rows = (await q("select * from resolve_session($1, $2)", [id, h(secret)])).rows;
    }).then((code) => ({ code, rows: out.rows }));
  };

  beforeAll(async () => {
    pg = await freshPostgres();
    org.A = await createOrg(pg.admin, "A");
    org.B = await createOrg(pg.admin, "B");
    org.parent = await createOrg(pg.admin, "Agency", "platform");
    org.child = await createOrg(pg.admin, "Client", "seller", org.parent);
    for (const side of ["A", "B", "parent", "child"] as const) {
      const p = await admin(
        "insert into people (id, email) values (gen_random_uuid(), $1) returning id",
        [`${side.toLowerCase()}@example.com`],
      );
      person[side] = String(p.rows[0]?.id);
      const u = await admin(
        "insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), $1, $2, $3) returning id",
        [org[side], side, person[side]],
      );
      user[side] = String(u.rows[0]?.id);
    }
  });
  afterAll(async () => {
    await pg.close();
  });

  it("1. the runtime roles never touch the tables directly", async () => {
    const out: Record<string, string> = {};
    out.appReadSessions = await as("levyrail_app", org.A, (q) => q("select * from sessions"));
    out.appInsertEvent = await as("levyrail_app", org.A, (q) =>
      q(
        "insert into auth_events (id, org_id, kind, occurred_at) values (gen_random_uuid(), $1, 'account_created', now())",
        [org.A],
      ),
    );
    out.authReadSessions = await as("levyrail_auth", null, (q) => q("select * from sessions"));
    out.authResolve = await as("levyrail_auth", null, (q) =>
      q("select * from resolve_session(gen_random_uuid(), $1)", [h("x")]),
    );
    expect(out).toEqual({
      appReadSessions: "42501",
      appInsertEvent: "42501",
      authReadSessions: "42501",
      authResolve: "42501",
    });
  });

  it("2. resolve needs the id AND the secret; temp tables of the same names do not fool it", async () => {
    const id = await session("A", "secret-a");
    expect((await resolve("levyrail_app", id, "wrong")).rows).toEqual([]);
    expect((await resolve("levyrail_app", randomUUID(), "secret-a")).rows).toEqual([]);
    const right = await resolve("levyrail_app", id, "secret-a");
    expect(right.rows.map((r) => [r.org_id, r.user_id, r.active])).toEqual([[org.A, user.A, true]]);
    const shadow = await as("levyrail_app", null, async (q) => {
      await q(
        "create temp table sessions (id uuid, org_id uuid, user_id uuid, person_id uuid, secret_hash text, created_at timestamptz, expires_at timestamptz, revoked_at timestamptz) on commit drop",
      );
      await q(
        "insert into pg_temp.sessions values ($1, $2, $3, $4, $5, now(), now() + interval '1 hour', null)",
        [randomUUID(), org.B, user.B, person.B, h("planted")],
      );
      await q("create temp table people (id uuid, deleted_at timestamptz) on commit drop");
      await q("insert into pg_temp.people values ($1, now())", [person.A]);
      const r = await q("select active from resolve_session($1, $2)", [id, h("secret-a")]);
      const planted = await q(
        "select r.org_id from pg_temp.sessions t, lateral resolve_session(t.id, $1) r",
        [h("planted")],
      );
      if (r.rows[0]?.active !== true || planted.rows.length > 0)
        throw Object.assign(new Error("shadowed"), { code: "SHADOWED" });
    });
    expect(shadow).toBe("ok");
  });

  it("3. another tenant, or the agency parent, cannot end a session; two sign-outs at once end it once", async () => {
    const id = await session("child", "secret-child");
    const other: Record<string, boolean | string> = {};
    for (const side of ["B", "parent"] as const) {
      await as("levyrail_app", org[side], async (q) => {
        other[side] = (await q("select revoke_session($1) r", [id])).rows[0]?.r as boolean;
      });
    }
    expect(other).toEqual({ B: false, parent: false });
    expect((await resolve("levyrail_app", id, "secret-child")).rows[0]?.active).toBe(true);
    const both = await Promise.all(
      [1, 2].map(async () => {
        let r: unknown;
        await as("levyrail_app", org.child, async (q) => {
          r = (await q("select revoke_session($1) r", [id])).rows[0]?.r;
        });
        return r;
      }),
    );
    expect(both.sort()).toEqual([false, true]);
    const ev = await admin(
      "select org_id from auth_events where kind = 'signed_out' and user_id = $1",
      [user.child],
    );
    expect(ev.rows.map((r) => r.org_id)).toEqual([org.child]);
    expect((await resolve("levyrail_app", id, "secret-child")).rows[0]?.active).toBe(false);
  });

  it("4. the owner cannot forge or stretch a session, or move it to another org or person", async () => {
    const id = await session("A", "secret-a2");
    const out: Record<string, string> = {};
    out.otherOrg = await fails(
      `insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
       values (gen_random_uuid(), $1, $2, $3, $4, $4, now(), now() + interval '1 hour')`,
      [org.B, user.A, person.A, h("f")],
    );
    out.otherPerson = await fails(
      `insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
       values (gen_random_uuid(), $1, $2, $3, $4, $4, now(), now() + interval '1 hour')`,
      [org.A, user.A, person.B, h("f")],
    );
    out.nineHours = await session("A", "s9", 9).then(
      () => "ok",
      (e: unknown) => (e as { code?: string }).code ?? "error",
    );
    out.extend = await fails(
      "update sessions set expires_at = expires_at + interval '1 hour' where id = $1",
      [id],
    );
    out.move = await fails("update sessions set org_id = $2, revoked_at = now() where id = $1", [
      id,
      org.B,
    ]);
    out.newSecret = await fails(
      "update sessions set secret_hash = $2, revoked_at = now() where id = $1",
      [id, h("n")],
    );
    out.unrevoke = await fails("update sessions set revoked_at = now() where id = $1", [id]).then(
      () => fails("update sessions set revoked_at = null where id = $1", [id]),
    );
    out.truncate = await fails("truncate sessions");
    expect(out).toEqual({
      otherOrg: "23000",
      otherPerson: "23000",
      nineHours: "23514",
      extend: "42501",
      move: "42501",
      newSecret: "42501",
      unrevoke: "42501",
      truncate: out.truncate === "ok" ? "REFUSED" : out.truncate,
    });
  });

  it("5. a deleted person's session is not active; auth events stay append-only and same-org", async () => {
    const id = await session("B", "secret-b");
    // Its own valid row, so the update/delete below hit a row and do not depend on case 3.
    await admin(
      "insert into auth_events (id, org_id, kind, user_id, occurred_at) values (gen_random_uuid(), $1, 'signed_in', $2, now())",
      [org.B, user.B],
    );
    const count = async () =>
      Number((await admin("select count(*) n from auth_events")).rows[0]?.n);
    const rowsBefore = await count();
    expect(rowsBefore).toBeGreaterThan(0);
    await admin("update people set deleted_at = now() where id = $1", [person.B]);
    expect((await resolve("levyrail_app", id, "secret-b")).rows[0]?.active).toBe(false);
    const out: Record<string, string> = {};
    out.crossOrgUser = await fails(
      "insert into auth_events (id, org_id, kind, user_id, occurred_at) values (gen_random_uuid(), $1, 'signed_in', $2, now())",
      [org.A, user.B],
    );
    out.update = await fails("update auth_events set kind = 'signed_in'");
    out.delete = await fails("delete from auth_events");
    out.truncate = await fails("truncate auth_events");
    expect(Object.values(out).every((c) => c !== "ok")).toBe(true);
    expect(await count()).toBe(rowsBefore);
    let seen = -1;
    await as("levyrail_app", org.A, async (q) => {
      seen = Number((await q("select count(*) n from auth_events")).rows[0]?.n);
    });
    expect(seen).toBe(0);
  });

  it("6. session_email (0032): only id + secret of a live session give the address; temp tables change nothing", async () => {
    const id = await session("parent", "secret-p");
    const email = (role: string, sid: string, secret: string) => {
      let out: unknown = "unset";
      return as(role, null, async (q) => {
        out = (await q("select session_email($1, $2) e", [sid, h(secret)])).rows[0]?.e;
      }).then((code) => (code === "ok" ? out : code));
    };
    const shadow = await as("levyrail_app", null, async (q) => {
      await q(
        "create temp table people (id uuid, email text, deleted_at timestamptz) on commit drop",
      );
      await q("insert into pg_temp.people values ($1, 'evil@example.com', null)", [person.parent]);
      const r = await q("select session_email($1, $2) e", [id, h("secret-p")]);
      if (r.rows[0]?.e !== "parent@example.com")
        throw Object.assign(new Error("shadowed"), { code: "SHADOWED" });
    });
    const out = {
      right: await email("levyrail_app", id, "secret-p"),
      wrongSecret: await email("levyrail_app", id, "secret-x"),
      auth: await email("levyrail_auth", id, "secret-p"),
      shadow,
    };
    await admin("update sessions set revoked_at = now() where id = $1", [id]);
    expect({ ...out, revoked: await email("levyrail_app", id, "secret-p") }).toEqual({
      right: "parent@example.com",
      wrongSecret: null,
      auth: "42501",
      shadow: "ok",
      revoked: null,
    });
  });
});
