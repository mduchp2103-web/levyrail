// ADR-028 §2.1 and §2.5, step 3 (first half), migration 0124: who creates and switches an
// endpoint, the caps, the state `unknown` and the closed error codes. Two orgs (rules 2 and 16).
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Db,
  enqueueEvent,
  kekFromBytes,
  registerWebhookEndpoint,
  setWebhookEndpointActive,
  storePii,
  uuidv7,
  withOrg,
} from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
const NOW = new Date("2026-12-17T10:00:00Z");

/** Resolves once some session waits on an advisory lock: the other side reached the lock. */
async function lockWaiter(db: Db): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const [w] = await queryRows<{ n: number }>(
      db,
      sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`,
    );
    if ((w?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("no session waited on the lock");
}

/** The SQLSTATE of a refused statement, from anywhere in Drizzle's cause chain. */
async function sqlState(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    for (let e: unknown = err; e instanceof Error; e = e.cause) {
      const code = (e as { code?: unknown }).code;
      if (typeof code === "string") return code;
    }
    throw err;
  }
  throw new Error("expected the statement to be refused");
}

describePg("webhook endpoints: people, caps and closed codes (0124, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const org = { A: "", B: "" };
  const user = { A: "", B: "" };

  const register = (o: "A" | "B", u: string, n: number | string) =>
    withOrg(app, org[o], (tx) =>
      registerWebhookEndpoint(
        tx,
        kek,
        org[o],
        `https://hooks-${String(n)}.example/h`,
        ["action.execution"],
        u,
      ),
    );
  const setActive = (o: "A" | "B", id: string, u: string, active: boolean) =>
    withOrg(app, org[o], (tx) => setWebhookEndpointActive(tx, id, u, active));
  const activeCount = async (o: "A" | "B") =>
    (
      await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from webhook_endpoints where org_id = ${org[o]}::uuid and active`,
      )
    )[0]?.n;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const o of ["A", "B"] as const) {
      org[o] = await createOrg(pgx.admin, o);
      user[o] = await createUser(pgx.admin, org[o]);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  describe("creating", () => {
    it("stores the endpoint and its `created` event with the person and the database's time", async () => {
      const before = new Date();
      const e = await register("B", user.B, "b-created");
      const [ev] = await queryRows<{ kind: string; user_id: string; occurred_at: Date }>(
        pgx.admin,
        sql`select kind, user_id, occurred_at from webhook_endpoint_events where endpoint_id = ${e.id}::uuid`,
      );
      expect(ev?.kind).toBe("created");
      expect(ev?.user_id).toBe(user.B);
      expect(new Date(ev?.occurred_at ?? 0).getTime()).toBeGreaterThanOrEqual(
        before.getTime() - 5_000,
      );
      expect(e.secret).toMatch(/^whsec_/);
    });

    it("the app role cannot insert an endpoint past the function", async () => {
      const pii = await withOrg(app, org.A, (tx) =>
        storePii(tx, kek, org.A, "webhook:direct", "webhook_secret", "whsec_x"),
      );
      await expectDbError(
        withOrg(app, org.A, (tx) =>
          tx.execute(
            sql`insert into webhook_endpoints (id, org_id, url, secret_pii_id, event_types)
                values (gen_random_uuid(), ${org.A}::uuid, 'https://direct.example/h', ${pii}::uuid, '{action.execution}')`,
          ),
        ),
        /permission denied/,
      );
    });

    it("a user of another org is refused as the author, on create and on switch", async () => {
      expect(await sqlState(register("A", user.B, "a-foreign-user"))).toBe("23503");
      const e = await register("A", user.A, "a-own");
      expect(await sqlState(setActive("A", e.id, user.B, false))).toBe("23503");
      // Also when nothing would change: the person is checked before the state is.
      expect(await sqlState(setActive("A", e.id, user.B, true))).toBe("23503");
      // Org B cannot switch org A's endpoint, even naming A's user.
      expect(await sqlState(setActive("B", e.id, user.A, false))).toBe("P0002");
      expect(await activeCount("A")).toBe("1");
    });

    it("only a person with role admin or owner creates or switches, in either org (§2.1 Who)", async () => {
      for (const o of ["A", "B"] as const) {
        const before = await activeCount(o);
        const own = await register(o, user[o], `${o}-who-own`);
        const admin = await createUser(pgx.admin, org[o], "admin", { role: "admin" });
        const refused = [
          await createUser(pgx.admin, org[o], "viewer", { role: "viewer" }),
          await createUser(pgx.admin, org[o], "approver", { role: "approver" }),
          await createUser(pgx.admin, org[o], "no person", { person: false }),
        ];
        for (const [i, u] of refused.entries()) {
          expect(await sqlState(register(o, u, `${o}-who-${String(i)}`))).toBe("42501");
          expect(await sqlState(setActive(o, own.id, u, false))).toBe("42501");
          // Also when nothing would change.
          expect(await sqlState(setActive(o, own.id, u, true))).toBe("42501");
        }
        const byAdmin = await register(o, admin, `${o}-who-admin`);
        expect(await setActive(o, byAdmin.id, admin, false)).toBe(true);
        expect(await setActive(o, own.id, admin, false)).toBe(true);
        expect(await activeCount(o)).toBe(before);
      }
    });

    it("the org comes from the caller: creating for another org is not found", async () => {
      const id = uuidv7();
      const state = await sqlState(
        withOrg(app, org.B, async (tx) => {
          const pii = await storePii(tx, kek, org.B, `webhook:${id}`, "webhook_secret", "whsec_y");
          await tx.execute(
            sql`select create_webhook_endpoint(${id}::uuid, ${org.A}::uuid, ${user.A}::uuid,
                  'https://cross.example/h', '{action.execution}', ${pii}::uuid)`,
          );
        }),
      );
      expect(state).toBe("P0002");
    });

    it("the secret must be this endpoint's own vault value", async () => {
      const id = uuidv7();
      const other = await register("A", user.A, "a-secret-owner");
      const [owned] = await queryRows<{ secret_pii_id: string }>(
        pgx.admin,
        sql`select secret_pii_id from webhook_endpoints where id = ${other.id}::uuid`,
      );
      const create = (pii: string) =>
        withOrg(app, org.A, (tx) =>
          tx.execute(
            sql`select create_webhook_endpoint(${id}::uuid, ${org.A}::uuid, ${user.A}::uuid,
                  'https://reuse.example/h', '{action.execution}', ${pii}::uuid)`,
          ),
        );
      // Another endpoint's secret.
      expect(await sqlState(create(owned?.secret_pii_id ?? ""))).toBe("23514");
      // A value of the right subject but another kind.
      const wrongKind = await withOrg(app, org.A, (tx) =>
        storePii(tx, kek, org.A, `webhook:${id}`, "email", "x@example.test"),
      );
      expect(await sqlState(create(wrongKind))).toBe("23514");
      // Another org's value of the right subject and kind.
      const foreign = await withOrg(app, org.B, (tx) =>
        storePii(tx, kek, org.B, `webhook:${id}`, "webhook_secret", "whsec_z"),
      );
      expect(await sqlState(create(foreign))).toBe("23514");
    });

    it("a URL over 2048 characters is refused by the table", async () => {
      const long = `https://long.example/${"a".repeat(2030)}`;
      const state = await sqlState(
        withOrg(app, org.B, (tx) =>
          registerWebhookEndpoint(tx, kek, org.B, long, ["action.execution"], user.B),
        ),
      );
      expect(state).toBe("23514");
    });
  });

  describe("the caps (§2.1)", () => {
    let C = "";
    let U = "";
    beforeAll(async () => {
      C = await createOrg(pgx.admin, "Caps");
      U = await createUser(pgx.admin, C);
    });
    const make = (n: number) =>
      withOrg(app, C, (tx) =>
        registerWebhookEndpoint(
          tx,
          kek,
          C,
          `https://cap-${String(n)}.example/h`,
          ["action.execution"],
          U,
        ),
      );
    const toggle = (id: string, active: boolean) =>
      withOrg(app, C, (tx) => setWebhookEndpointActive(tx, id, U, active));

    it("a sixth active endpoint is refused on create and on switching on; two at once give one", async () => {
      const made = [];
      for (let i = 0; i < 4; i++) made.push(await make(i));
      // Two concurrent creates at four active: the lock on the org lets exactly one through.
      const both = await Promise.all([
        sqlState(make(100)).catch(() => "ok"),
        sqlState(make(101)).catch(() => "ok"),
      ]);
      expect(both.sort()).toEqual(["LRO01", "ok"]);
      expect(await sqlState(make(5))).toBe("LRO01");
      const first = made[0];
      if (first === undefined) throw new Error("no endpoint");
      expect(await toggle(first.id, false)).toBe(true);
      const sixth = await make(6);
      expect(await sqlState(toggle(first.id, true))).toBe("LRO01");
      expect(await toggle(sixth.id, false)).toBe(true);
      expect(await toggle(first.id, true)).toBe(true);
      // The refused attempts wrote nothing: one `created` per endpoint, no orphan secret.
      const [n] = await queryRows<{ endpoints: string; created: string; secrets: string }>(
        pgx.admin,
        sql`select (select count(*) from webhook_endpoints where org_id = ${C}::uuid)::text as endpoints,
                   (select count(*) from webhook_endpoint_events where org_id = ${C}::uuid and kind = 'created')::text as created,
                   (select count(*) from pii_values where org_id = ${C}::uuid and kind = 'webhook_secret')::text as secrets`,
      );
      expect(n).toEqual({ endpoints: "6", created: "6", secrets: "6" });
    });

    it("the count waits for a create that has not committed yet (the lock on the org)", async () => {
      const D = await createOrg(pgx.admin, "Lock");
      const V = await createUser(pgx.admin, D);
      const mk = (tx: Db, n: number) =>
        registerWebhookEndpoint(
          tx,
          kek,
          D,
          `https://lock-${String(n)}.example/h`,
          ["action.execution"],
          V,
        );
      for (let i = 0; i < 4; i++) await withOrg(app, D, (tx) => mk(tx, i));
      let release = (): void => undefined;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let fifthDone = (): void => undefined;
      const fifthMade = new Promise<void>((r) => {
        fifthDone = r;
      });
      // The fifth is created and its transaction stays open; the sixth runs meanwhile.
      const fifth = withOrg(app, D, async (tx) => {
        await mk(tx, 4);
        fifthDone();
        await gate;
      });
      await fifthMade;
      const sixth = sqlState(withOrg(app, D, (tx) => mk(tx, 5)));
      await lockWaiter(pgx.admin);
      release();
      await fifth;
      expect(await sixth).toBe("LRO01");
      const [n] = await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from webhook_endpoints where org_id = ${D}::uuid and active`,
      );
      expect(n?.n).toBe("5");
    });

    it("two concurrent switch-ons at four active give one (the lock on the org)", async () => {
      const S = await createOrg(pgx.admin, "Switch");
      const W = await createUser(pgx.admin, S);
      const ids: string[] = [];
      for (let i = 0; i < 6; i++) {
        const e = await withOrg(app, S, (tx) =>
          registerWebhookEndpoint(
            tx,
            kek,
            S,
            `https://sw-${String(i)}.example/h`,
            ["action.execution"],
            W,
          ),
        );
        ids.push(e.id);
        // Four stay on; the fifth and sixth are switched off as they are made.
        if (i >= 4) await withOrg(app, S, (tx) => setWebhookEndpointActive(tx, e.id, W, false));
      }
      let release = (): void => undefined;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let firstDone = (): void => undefined;
      const firstOn = new Promise<void>((r) => {
        firstDone = r;
      });
      const first = withOrg(app, S, async (tx) => {
        await setWebhookEndpointActive(tx, ids[4] ?? "", W, true);
        firstDone();
        await gate;
      });
      await firstOn;
      const second = sqlState(
        withOrg(app, S, (tx) => setWebhookEndpointActive(tx, ids[5] ?? "", W, true)),
      );
      await lockWaiter(pgx.admin);
      release();
      await first;
      expect(await second).toBe("LRO01");
    });

    it("the 51st row is refused, active or not", async () => {
      // Every endpoint off, so only the count of rows can refuse.
      const on = await queryRows<{ id: string }>(
        pgx.admin,
        sql`select id from webhook_endpoints where org_id = ${C}::uuid and active`,
      );
      for (const e of on) expect(await toggle(e.id, false)).toBe(true);
      const [row] = await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from webhook_endpoints where org_id = ${C}::uuid`,
      );
      for (let i = row?.n ?? 0; i < 50; i++) {
        const e = await make(1000 + i);
        expect(await toggle(e.id, false)).toBe(true);
      }
      expect(await sqlState(make(2000))).toBe("LRO01");
      // Org A is not affected by org C's count.
      await expect(register("A", user.A, "a-after-caps")).resolves.toMatchObject({});
    });
  });

  it("an erased org's endpoint is not switched on again", async () => {
    const E = await createOrg(pgx.admin, "Erased");
    const U = await createUser(pgx.admin, E);
    const e = await withOrg(app, E, (tx) =>
      registerWebhookEndpoint(tx, kek, E, "https://erased-org.example/h", ["action.execution"], U),
    );
    expect(await withOrg(app, E, (tx) => setWebhookEndpointActive(tx, e.id, U, false))).toBe(true);
    await pgx.admin.execute(
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'erased-org@example.test') returning id),
               r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                     select gen_random_uuid(), p.id, array[${E}::uuid], repeat('a', 64), 'test', 'test', '{}'::jsonb from p returning id)
          insert into org_content_erasures (org_id, erased_at, erasure_request_id) select ${E}::uuid, now(), r.id from r`,
    );
    expect(
      await sqlState(withOrg(app, E, (tx) => setWebhookEndpointActive(tx, e.id, U, true))),
    ).toBe("P0002");
  });

  describe("the table rules", () => {
    const pair = async (o: "A" | "B") => {
      const e = await register(o, user[o], `${o}-pair-${uuidv7()}`);
      await withOrg(app, org[o], (tx) =>
        enqueueEvent(tx, org[o], { id: `execution:${uuidv7()}`, type: "action.execution" }, NOW),
      );
      const [d] = await queryRows<{ outbox_event_id: string }>(
        pgx.admin,
        sql`select outbox_event_id from outbox_deliveries where endpoint_id = ${e.id}::uuid and seq = 0`,
      );
      return { endpoint: e.id, event: d?.outbox_event_id ?? "" };
    };
    const append = (
      o: "A" | "B",
      p: { endpoint: string; event: string },
      seq: number,
      cols: { status: string; error?: string | null; attempt?: number; resentBy?: string | null },
    ) =>
      withOrg(app, org[o], (tx) =>
        tx.execute(
          sql`insert into outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, error, next_attempt_at, resent_by_user_id)
              values (gen_random_uuid(), ${org[o]}::uuid, ${p.event}::uuid, ${p.endpoint}::uuid, ${seq}, ${cols.attempt ?? 1},
                      ${cols.status}, ${cols.error ?? null},
                      ${cols.status === "pending" || cols.status === "retry" ? NOW.toISOString() : null}::timestamptz,
                      ${cols.resentBy ?? null}::uuid)`,
        ),
      );

    it("an error is one of the closed codes, `erased` included; free text is refused", async () => {
      const p = await pair("A");
      expect(await sqlState(append("A", p, 1, { status: "failed", error: "HTTP 500" }))).toBe(
        "23514",
      );
      const codes = [
        "blocked_host",
        "blocked_address",
        "dns",
        "connect",
        "tls",
        "timeout",
        "too_large",
        "redirect",
        "http",
        "lease_lost",
        "endpoint_inactive",
        "erased",
      ];
      for (const [i, code] of codes.entries()) {
        await append("A", p, i + 1, { status: "failed", error: code });
      }
    });

    it("`unknown` is a state with no due time", async () => {
      const p = await pair("B");
      await append("B", p, 1, { status: "unknown", error: "lease_lost" });
      const [row] = await queryRows<{ status: string; next_attempt_at: Date | null }>(
        pgx.admin,
        sql`select status, next_attempt_at from outbox_deliveries where endpoint_id = ${p.endpoint}::uuid and seq = 1`,
      );
      expect(row).toEqual({ status: "unknown", next_attempt_at: null });
    });

    it("a resend names a user of the same org, on a `pending` row with attempt 0 only", async () => {
      const p = await pair("A");
      await append("A", p, 1, { status: "unknown", error: "lease_lost" });
      expect(
        await sqlState(append("A", p, 2, { status: "pending", attempt: 0, resentBy: user.B })),
      ).toBe("23503");
      expect(
        await sqlState(append("A", p, 2, { status: "retry", attempt: 0, resentBy: user.A })),
      ).toBe("23514");
      expect(
        await sqlState(append("A", p, 2, { status: "pending", attempt: 1, resentBy: user.A })),
      ).toBe("23514");
      await append("A", p, 2, { status: "pending", attempt: 0, resentBy: user.A });
    });

    it("the first row of a pair is never a resend", async () => {
      const e = await register("B", user.B, "b-first");
      const [ev] = await queryRows<{ id: string }>(
        pgx.admin,
        sql`insert into outbox_events (id, org_id, event) values (gen_random_uuid(), ${org.B}::uuid,
              ${JSON.stringify({ id: `execution:${uuidv7()}`, type: "action.execution" })}::jsonb) returning id`,
      );
      const state = await sqlState(
        pgx.admin.execute(
          sql`insert into outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, next_attempt_at, resent_by_user_id)
              values (gen_random_uuid(), ${org.B}::uuid, ${ev?.id ?? ""}::uuid, ${e.id}::uuid, 0, 0, 'pending', now(), ${user.B}::uuid)`,
        ),
      );
      expect(state).toBe("23514");
    });

    it("an endpoint event names a person, except `auto_deactivated`; never another org's", async () => {
      const e = await register("B", user.B, "b-events");
      const add = (kind: string, u: string | null) =>
        pgx.admin.execute(
          sql`insert into webhook_endpoint_events (id, org_id, endpoint_id, kind, occurred_at, user_id)
              values (gen_random_uuid(), ${org.B}::uuid, ${e.id}::uuid, ${kind}, now(), ${u}::uuid)`,
        );
      expect(await sqlState(add("created", null))).toBe("23514");
      expect(await sqlState(add("deactivated", null))).toBe("23514");
      expect(await sqlState(add("auto_deactivated", user.B))).toBe("23514");
      expect(await sqlState(add("deactivated", user.A))).toBe("23503");
      await add("auto_deactivated", null);
    });

    it("the two checks of 0124 that rows written before may break are NOT VALID; the others are validated", async () => {
      const rows = await queryRows<{ conname: string; convalidated: boolean }>(
        pgx.admin,
        sql`select conname, convalidated from pg_constraint
            where conname in ('outbox_deliveries_error_known', 'webhook_endpoint_events_user',
                              'webhook_endpoints_url_length', 'outbox_deliveries_resent_by')
            order by conname`,
      );
      expect(rows).toEqual([
        { conname: "outbox_deliveries_error_known", convalidated: false },
        { conname: "outbox_deliveries_resent_by", convalidated: true },
        { conname: "webhook_endpoint_events_user", convalidated: false },
        { conname: "webhook_endpoints_url_length", convalidated: true },
      ]);
    });
  });

  it("only READ COMMITTED: a snapshot older than the lock would miss a committed endpoint", async () => {
    const pool = new pg.Pool({ ...pgx.adminPool.options, max: 2 });
    pool.on("connect", (c) => {
      void c.query("set role levyrail_app");
    });
    const c = await pool.connect();
    const run = async (q: string, args: unknown[]) => {
      await c.query("begin isolation level repeatable read");
      await c.query("select set_config('app.org_id', $1, true)", [org.A]);
      try {
        return await sqlState(c.query(q, args));
      } finally {
        await c.query("rollback");
      }
    };
    try {
      expect(
        await run(
          "select create_webhook_endpoint($1::uuid, $2::uuid, $3::uuid, 'https://rr.example/h', '{action.execution}', $1::uuid)",
          [uuidv7(), org.A, user.A],
        ),
      ).toBe("25000");
      const R = await createOrg(pgx.admin, "Repeatable");
      const V = await createUser(pgx.admin, R);
      const e = await withOrg(app, R, (tx) =>
        registerWebhookEndpoint(tx, kek, R, "https://rr.example/h", ["action.execution"], V),
      );
      expect(
        await run("select set_webhook_endpoint_active($1::uuid, $2::uuid, false)", [e.id, V]),
      ).toBe("25000");
    } finally {
      c.release();
      await pool.end();
    }
  });

  it("a temporary table of the caller does not shadow the functions' reads", async () => {
    const c = new pg.Client({ connectionString: pgx.adminPool.options.connectionString });
    await c.connect();
    try {
      await c.query("set role levyrail_app");
      // A fake `users` in which org B's user is a user of org A.
      await c.query("create temp table users (id uuid, org_id uuid)");
      await c.query("insert into pg_temp.users values ($1, $2)", [user.B, org.A]);
      await c.query("begin");
      await c.query("select set_config('app.org_id', $1, true)", [org.A]);
      const state = await sqlState(
        c.query(
          "select create_webhook_endpoint($1::uuid, $2::uuid, $3::uuid, 'https://tmp.example/h', '{action.execution}', $1::uuid)",
          [uuidv7(), org.A, user.B],
        ),
      );
      await c.query("rollback");
      expect(state).toBe("23503");
    } finally {
      await c.end();
    }
  });

  it("the functions: the old switch is gone; the app may call the two new ones, PUBLIC neither", async () => {
    const rows = await queryRows<{ sig: string; app: boolean; pub: boolean; definer: boolean }>(
      pgx.admin,
      sql`select p.oid::regprocedure::text as sig,
                 has_function_privilege('levyrail_app', p.oid, 'execute') as app,
                 coalesce(bool_or(a.grantee = 0), false) as pub,
                 p.prosecdef as definer
          from pg_proc p left join lateral aclexplode(p.proacl) a on true
          where p.proname in ('create_webhook_endpoint', 'set_webhook_endpoint_active')
          group by p.oid order by 1`,
    );
    expect(rows).toEqual([
      {
        sig: "create_webhook_endpoint(uuid,uuid,uuid,text,text[],uuid)",
        app: true,
        pub: false,
        definer: true,
      },
      {
        sig: "set_webhook_endpoint_active(uuid,uuid,boolean)",
        app: true,
        pub: false,
        definer: true,
      },
    ]);
  });
});
