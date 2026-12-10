// REAL POSTGRES. ADR-005a §2.2 and §2.5, issue #286: the job checks the PRIVILEGES of the four
// session roles on every release. `levyrail_auth` (and its login) runs the sign-in functions and
// nothing else; `levyrail_app` (and its login) may not run them; nobody may create objects or hand
// a privilege on. Each case breaks one thing on the migrated database as a superuser, expects the
// job to refuse with a fixed message naming the role and the object, undoes it, and expects the
// job to pass again (so a green result is not a check that never looks). A grant made straight to
// a LOGIN role is already refused by the role facts of the job ("has direct privileges", 3b), so
// those cases expect that message; a grant to PUBLIC reaches the login roles too and is found
// here. Two-tenant data: N/A, roles and privileges only.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MigrateError, loadMigrateConfig } from "../src/config.js";
import { runMigrations } from "../src/main.js";

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_priv_${suffix}`;
const owner = `levyrail_pown_${suffix}`;
const runtime = `levyrail_prt_${suffix}`;
const workerLogin = `levyrail_pwk_${suffix}`;
const WORKER_PASSWORD = `wk-canary-${randomBytes(12).toString("hex")}`;
const authLogin = `levyrail_pau_${suffix}`;
const OWNER_PASSWORD = `own-canary-${randomBytes(12).toString("hex")}`;
const RUNTIME_PASSWORD = `rt-canary-${randomBytes(12).toString("hex")}`;
const AUTH_PASSWORD = `au-canary-${randomBytes(12).toString("hex")}`;
const urlFor = (user: string | undefined, password: string | undefined, db: string) => {
  const u = new URL(admin ?? "postgres://x@localhost/x");
  u.pathname = `/${db}`;
  if (user !== undefined) u.username = user;
  if (password !== undefined) u.password = password;
  return u.toString();
};
async function withClient<T>(url: string, f: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await f(c);
  } finally {
    await c.end();
  }
}
/** A superuser on the cluster (default database). */
const asAdmin = <T>(f: (c: pg.Client) => Promise<T>) => withClient(admin ?? "", f);
/** A superuser on the database under test. */
const inDb = <T>(f: (c: pg.Client) => Promise<T>) =>
  withClient(urlFor(undefined, undefined, dbName), f);

const env = (over: Record<string, string | undefined> = {}) => ({
  LEVYRAIL_ENV: "production",
  MIGRATION_DATABASE_URL: urlFor(owner, OWNER_PASSWORD, dbName),
  LEVYRAIL_RUNTIME_ROLE: runtime,
  LEVYRAIL_RUNTIME_ROLE_PASSWORD: RUNTIME_PASSWORD,
  LEVYRAIL_WORKER_RUNTIME_ROLE: workerLogin,
  LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WORKER_PASSWORD,
  LEVYRAIL_AUTH_RUNTIME_ROLE: authLogin,
  LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: AUTH_PASSWORD,
  ...over,
});
/** The job with both logins configured, and the job with no auth variable at all. */
const full = () => loadMigrateConfig(env());
const noAuthVariables = () =>
  loadMigrateConfig(
    env({ LEVYRAIL_AUTH_RUNTIME_ROLE: undefined, LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: undefined }),
  );

const CREATE_MAGIC = "public.create_magic_link(text,text,text,interval,integer)";
// 0105 (#385): consume_magic_link is no longer a sign-in function of levyrail_auth; the second
// example is the sign-in step itself.
const SIGN_IN = "public.sign_in_with_magic_link(text,text,text,interval,integer,numeric,text,text)";

describe.skipIf(admin === undefined)("migration job: privilege checks (real PostgreSQL)", () => {
  let pgMajor = 0;
  /** `pg_get_functiondef` of both sign-in functions, to recreate them exactly as the migration did. */
  const defs: Record<string, string> = {};
  /** Drops both sign-in functions, recreates them as the owner and gives them back their ACL. */
  let restoreFunctions = "";

  beforeAll(async () => {
    await asAdmin(async (c) => {
      await c.query(
        `do $$ begin
           begin create role levyrail_app nologin nosuperuser nobypassrls;
           exception when duplicate_object or unique_violation then null; end;
           begin create role levyrail_auth nologin nosuperuser nobypassrls;
           exception when duplicate_object or unique_violation then null; end;
         end $$`,
      );
      await c.query(`create role ${owner} login createrole password '${OWNER_PASSWORD}'`);
      await c.query(`grant levyrail_app to ${owner} with admin option`);
      // The group is made by migration 0107 in the first database of the cluster; the owner of this
      // one needs ADMIN on it to make the worker login (ADR-003 check 1).
      await c.query(
        `do $$ begin if exists (select 1 from pg_roles where rolname = 'levyrail_worker') then execute format('grant levyrail_worker to %I with admin option', '${owner}'); end if; end $$`,
      );
      await c.query(`grant levyrail_auth to ${owner} with admin option`);
      await c.query(`create database ${dbName} owner ${owner}`);
    });
    await runMigrations(full());
    await inDb(async (c) => {
      pgMajor = Math.floor(
        Number(
          (await c.query<{ v: string }>("select current_setting('server_version_num') as v"))
            .rows[0]?.v,
        ) / 10_000,
      );
      for (const sig of [CREATE_MAGIC, SIGN_IN]) {
        const r = await c.query<{ d: string }>("select pg_get_functiondef($1::regprocedure) as d", [
          sig,
        ]);
        defs[sig] = r.rows[0]?.d ?? "";
        expect(defs[sig]).toMatch(/SECURITY DEFINER/);
      }
    });
    restoreFunctions = `set role ${owner};
      drop function if exists ${CREATE_MAGIC}; drop function if exists ${SIGN_IN};
      ${defs[CREATE_MAGIC]}; ${defs[SIGN_IN]};
      revoke all on function ${CREATE_MAGIC}, ${SIGN_IN} from public;
      grant execute on function ${CREATE_MAGIC}, ${SIGN_IN} to levyrail_auth;
      reset role;`;
  }, 120_000);
  afterAll(async () => {
    await asAdmin(async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      for (const r of [workerLogin, authLogin, runtime, owner])
        await c.query(`drop role if exists ${r}`);
    });
  });

  const failure = (config = full()) =>
    runMigrations(config).then(
      () => undefined,
      (e: unknown) => e,
    );
  /**
   * Breaks one thing, expects the job to refuse with `message` (a MigrateError that names no
   * password), undoes it and expects the job to pass again.
   */
  async function breaks(
    apply: string,
    undo: string,
    message: RegExp,
    config = full,
  ): Promise<string> {
    await inDb((c) => c.query(apply));
    let text: string;
    try {
      const e = await failure(config());
      expect(e).toBeInstanceOf(MigrateError);
      text = (e as Error).message;
      expect(text).toMatch(message);
      expect(text).not.toMatch(/canary/);
    } finally {
      await inDb((c) => c.query(undo));
    }
    await expect(runMigrations(config())).resolves.toBeDefined();
    return text;
  }

  it("passes on the migrated database, with and without the auth login variables", async () => {
    await expect(runMigrations(full())).resolves.toBeDefined();
    await expect(runMigrations(noAuthVariables())).resolves.toBeDefined();
  });

  // ---- 1. the reviewed list of sign-in functions (F1) -------------------------------------

  it("a sign-in function recreated without its REVOKE/GRANT (ACL NULL = PUBLIC EXECUTE) is refused", async () => {
    const text = await breaks(
      `set role ${owner};
       drop function ${SIGN_IN};
       ${defs[SIGN_IN]};
       reset role;`,
      restoreFunctions,
      /levyrail_app can execute sign-in function public\.sign_in_with_magic_link\([^)]*\)/,
    );
    expect(text).not.toMatch(/create_magic_link/);
  });

  it("a sign-in function levyrail_auth lost EXECUTE on is refused (the positive half)", async () => {
    await breaks(
      `revoke execute on function ${CREATE_MAGIC} from levyrail_auth`,
      `grant execute on function ${CREATE_MAGIC} to levyrail_auth`,
      /levyrail_auth cannot execute sign-in function public\.create_magic_link/,
    );
  });

  it("a sign-in function that no longer exists is refused", async () => {
    await breaks(
      `set role ${owner}; drop function ${SIGN_IN}; reset role;`,
      restoreFunctions,
      /sign-in function public\.sign_in_with_magic_link\([^)]*\) does not exist/,
    );
  });

  it("EXECUTE for PUBLIC, or straight to levyrail_app or to the runtime login, is refused", async () => {
    await breaks(
      `grant execute on function ${SIGN_IN} to public`,
      `revoke execute on function ${SIGN_IN} from public`,
      /levyrail_app can execute sign-in function public\.sign_in_with_magic_link\([^)]*\)/,
    );
    await breaks(
      `grant execute on function ${CREATE_MAGIC} to levyrail_app`,
      `revoke execute on function ${CREATE_MAGIC} from levyrail_app`,
      /levyrail_app can execute sign-in function public\.create_magic_link/,
    );
    await breaks(
      `grant execute on function ${CREATE_MAGIC} to ${runtime}`,
      `revoke execute on function ${CREATE_MAGIC} from ${runtime}`,
      new RegExp(`runtime role ${runtime} has direct privileges`),
    );
  });

  it("another SECURITY DEFINER function levyrail_auth can run is refused, however it got there", async () => {
    const make = `set role ${owner};
      create function public.zz_probe_${suffix}() returns int language sql security definer
        set search_path = pg_catalog as 'select 1';
      reset role;`;
    const drop = `drop function if exists public.zz_probe_${suffix}()`;
    // 1. through PUBLIC (the default ACL of a new function)
    await breaks(
      make,
      drop,
      new RegExp(`levyrail_auth can execute function public\\.zz_probe_${suffix}\\(\\)`),
    );
    // 2. by an explicit grant, with PUBLIC revoked
    await breaks(
      `${make} revoke all on function public.zz_probe_${suffix}() from public;
       grant execute on function public.zz_probe_${suffix}() to levyrail_auth`,
      drop,
      new RegExp(`levyrail_auth can execute function public\\.zz_probe_${suffix}\\(\\)`),
    );
    // 3. the auth login itself, by a direct grant (refused by the role facts first)
    await breaks(
      `${make} revoke all on function public.zz_probe_${suffix}() from public;
       grant execute on function public.zz_probe_${suffix}() to ${authLogin}`,
      drop,
      new RegExp(`auth runtime role ${authLogin} has direct privileges`),
    );
  });

  it("a plain (not SECURITY DEFINER) function with the default PUBLIC EXECUTE is not a finding", async () => {
    await inDb((c) =>
      c.query(
        `set role ${owner};
         create function public.zz_plain_${suffix}() returns int language sql as 'select 1';
         reset role;`,
      ),
    );
    try {
      await expect(runMigrations(full())).resolves.toBeDefined();
    } finally {
      await inDb((c) => c.query(`drop function public.zz_plain_${suffix}()`));
    }
  });

  it("an AGGREGATE granted to levyrail_auth is refused: it runs SECURITY DEFINER code (review of 3c)", async () => {
    const sf = `public.zz_sf_${suffix}`;
    const agg = `public.zz_agg_${suffix}`;
    await breaks(
      `set role ${owner};
       create function ${sf}(int, int) returns int language sql security definer
         set search_path = pg_catalog as 'select 1';
       revoke all on function ${sf}(int, int) from public;
       create aggregate ${agg}(int) (sfunc = ${sf}, stype = int);
       revoke all on function ${agg}(int) from public;
       grant execute on function ${agg}(int) to levyrail_auth;
       reset role;`,
      `drop aggregate ${agg}(int); drop function ${sf}(int, int)`,
      new RegExp(`levyrail_auth can execute function public\\.zz_agg_${suffix}\\(integer\\)`),
    );
  });

  it("a plain function with PUBLIC revoked and an EXPLICIT grant to levyrail_auth is refused (the grant branch alone)", async () => {
    const f = `public.zz_plain2_${suffix}`;
    await breaks(
      `set role ${owner};
       create function ${f}() returns int language sql as 'select 1';
       revoke all on function ${f}() from public;
       grant execute on function ${f}() to levyrail_auth;
       reset role;`,
      `drop function ${f}()`,
      new RegExp(`levyrail_auth can execute function public\\.zz_plain2_${suffix}\\(\\)`),
    );
  });

  // ---- 2. tables, columns, sequences, MAINTAIN (F2) ---------------------------------------

  it("a table grant to levyrail_auth, its login or PUBLIC is refused", async () => {
    await breaks(
      "grant select on people to levyrail_auth",
      "revoke select on people from levyrail_auth",
      /levyrail_auth has privileges on table public\.people/,
    );
    await breaks(
      `grant insert on magic_link_tokens to ${authLogin}`,
      `revoke insert on magic_link_tokens from ${authLogin}`,
      new RegExp(`auth runtime role ${authLogin} has direct privileges`),
    );
    await breaks(
      "grant select on people to public",
      "revoke select on people from public",
      /levyrail_auth has privileges on table public\.people/,
    );
  });

  it("a column grant to levyrail_auth, its login or PUBLIC is refused", async () => {
    await breaks(
      "grant select (email) on people to levyrail_auth",
      "revoke select (email) on people from levyrail_auth",
      /levyrail_auth has privileges on table public\.people/,
    );
    await breaks(
      `grant update (email) on people to ${authLogin}`,
      `revoke update (email) on people from ${authLogin}`,
      new RegExp(`auth runtime role ${authLogin} has direct privileges`),
    );
    await breaks(
      "grant select (email) on people to public",
      "revoke select (email) on people from public",
      /levyrail_auth has privileges on table public\.people/,
    );
  });

  it("a view or a sequence privilege is refused too", async () => {
    await inDb((c) =>
      c.query(
        `set role ${owner};
         create sequence public.zz_seq_${suffix};
         create view public.zz_view_${suffix} as select 1 as one;
         reset role;`,
      ),
    );
    try {
      await breaks(
        `grant usage on sequence public.zz_seq_${suffix} to levyrail_auth`,
        `revoke usage on sequence public.zz_seq_${suffix} from levyrail_auth`,
        new RegExp(`levyrail_auth has privileges on sequence public\\.zz_seq_${suffix}`),
      );
      await breaks(
        `grant select on public.zz_seq_${suffix} to ${authLogin}`,
        `revoke select on public.zz_seq_${suffix} from ${authLogin}`,
        new RegExp(`auth runtime role ${authLogin} has direct privileges`),
      );
      await breaks(
        `grant select on public.zz_view_${suffix} to public`,
        `revoke select on public.zz_view_${suffix} from public`,
        new RegExp(`levyrail_auth has privileges on table public\\.zz_view_${suffix}`),
      );
    } finally {
      await inDb((c) =>
        c.query(`drop view public.zz_view_${suffix}; drop sequence public.zz_seq_${suffix}`),
      );
    }
  });

  it("a materialized view or a partition of a partitioned table is a table here too (review of 3c)", async () => {
    const mv = `public.zz_mv_${suffix}`;
    const part = `public.zz_part_${suffix}`;
    await inDb((c) =>
      c.query(
        `set role ${owner};
         create materialized view ${mv} as select 1 as one;
         create table ${part} (a int) partition by range (a);
         create table ${part}_1 partition of ${part} for values from (0) to (10);
         reset role;`,
      ),
    );
    try {
      await breaks(
        `grant select on ${mv} to levyrail_auth`,
        `revoke select on ${mv} from levyrail_auth`,
        new RegExp(`levyrail_auth has privileges on table public\\.zz_mv_${suffix}`),
      );
      await breaks(
        `grant select on ${part} to levyrail_auth`,
        `revoke select on ${part} from levyrail_auth`,
        new RegExp(`levyrail_auth has privileges on table public\\.zz_part_${suffix}`),
      );
      await breaks(
        `grant select on ${part}_1 to public`,
        `revoke select on ${part}_1 from public`,
        new RegExp(`levyrail_auth has privileges on table public\\.zz_part_${suffix}_1`),
      );
    } finally {
      await inDb((c) => c.query(`drop materialized view ${mv}; drop table ${part}`));
    }
  });

  it("a large object readable by levyrail_auth or PUBLIC is refused, and so is a grant option on one (review of 3c)", async () => {
    const oid = await inDb(async (c) => {
      const r = await c.query<{ oid: string }>("select lo_create(0)::text as oid");
      return r.rows[0]?.oid ?? "0";
    });
    try {
      await breaks(
        `grant select on large object ${oid} to levyrail_auth`,
        `revoke select on large object ${oid} from levyrail_auth`,
        new RegExp(`levyrail_auth has privileges on large object ${oid}`),
      );
      await breaks(
        `grant select on large object ${oid} to public`,
        `revoke select on large object ${oid} from public`,
        new RegExp(`levyrail_auth has privileges on large object ${oid}`),
      );
      await breaks(
        `grant select on large object ${oid} to levyrail_app with grant option`,
        `revoke select on large object ${oid} from levyrail_app`,
        new RegExp(`levyrail_app holds a privilege with grant option on large object ${oid}`),
      );
    } finally {
      await inDb((c) => c.query(`select lo_unlink(${oid})`));
    }
  });

  it("MAINTAIN (PostgreSQL 17 and later) is refused", async (ctx) => {
    if (!(pgMajor >= 17)) return ctx.skip(); // the privilege does not exist below 17; CI runs 17
    await breaks(
      "grant maintain on people to levyrail_auth",
      "revoke maintain on people from levyrail_auth",
      /levyrail_auth has privileges on table public\.people/,
    );
  });

  // ---- 3. grant option (F3) ---------------------------------------------------------------

  it("WITH GRANT OPTION on a function, relation, column, schema or database is refused", async () => {
    const cases: [string, string, RegExp][] = [
      [
        `grant execute on function ${SIGN_IN} to levyrail_auth with grant option`,
        `revoke grant option for execute on function ${SIGN_IN} from levyrail_auth`,
        /levyrail_auth holds a privilege with grant option on function public\.sign_in_with_magic_link/,
      ],
      [
        "grant usage on schema public to levyrail_auth with grant option",
        "revoke grant option for usage on schema public from levyrail_auth",
        /levyrail_auth holds a privilege with grant option on schema public/,
      ],
      [
        `grant usage on schema public to ${authLogin} with grant option`,
        `revoke usage on schema public from ${authLogin}`,
        new RegExp(`auth runtime role ${authLogin} has direct privileges`),
      ],
      [
        "grant select (email) on people to levyrail_app with grant option",
        "revoke select (email) on people from levyrail_app",
        /levyrail_app holds a privilege with grant option on column public\.people\.email/,
      ],
      [
        "grant select on organizations to levyrail_app with grant option",
        "revoke grant option for select on organizations from levyrail_app",
        /levyrail_app holds a privilege with grant option on relation public\.organizations/,
      ],
      [
        `grant connect on database ${dbName} to levyrail_app with grant option`,
        `revoke connect on database ${dbName} from levyrail_app`,
        new RegExp(`levyrail_app holds a privilege with grant option on database ${dbName}`),
      ],
      [
        `grant connect on database ${dbName} to ${runtime} with grant option`,
        `revoke connect on database ${dbName} from ${runtime}`,
        new RegExp(`runtime role ${runtime} has direct privileges`),
      ],
    ];
    for (const [apply, undo, message] of cases) await breaks(apply, undo, message);
  });

  it("a grant option on a type is refused too (review of 3c)", async () => {
    const t = `public.zz_enum_${suffix}`;
    await inDb((c) => c.query(`set role ${owner}; create type ${t} as enum ('a'); reset role;`));
    try {
      await breaks(
        `grant usage on type ${t} to levyrail_app with grant option`,
        `revoke usage on type ${t} from levyrail_app`,
        new RegExp(
          `levyrail_app holds a privilege with grant option on type public\\.zz_enum_${suffix}`,
        ),
      );
    } finally {
      await inDb((c) => c.query(`drop type ${t}`));
    }
  });

  // ---- 4. CREATE (F5) ---------------------------------------------------------------------

  it("CREATE on a schema for any of the four roles or PUBLIC, or on the database, is refused", async () => {
    await breaks(
      "grant create on schema public to public",
      "revoke create on schema public from public",
      /levyrail_app can create objects in schema public/,
    );
    await breaks(
      "grant create on schema public to levyrail_auth",
      "revoke create on schema public from levyrail_auth",
      /levyrail_auth can create objects in schema public/,
    );
    await breaks(
      `grant create on schema public to ${authLogin}`,
      `revoke create on schema public from ${authLogin}`,
      new RegExp(`auth runtime role ${authLogin} has direct privileges`),
    );
    await breaks(
      `grant create on database ${dbName} to levyrail_app`,
      `revoke create on database ${dbName} from levyrail_app`,
      new RegExp(`levyrail_app can create schemas in database ${dbName}`),
    );
    await breaks(
      `grant create on database ${dbName} to ${runtime}`,
      `revoke create on database ${dbName} from ${runtime}`,
      new RegExp(`runtime role ${runtime} has direct privileges`),
    );
  });

  // ---- 5. the checks do not depend on the auth variables ----------------------------------

  it("the same findings are made when no auth login is configured", async () => {
    await breaks(
      "grant select (email) on people to levyrail_auth",
      "revoke select (email) on people from levyrail_auth",
      /levyrail_auth has privileges on table public\.people/,
      noAuthVariables,
    );
    await breaks(
      `grant execute on function ${SIGN_IN} to public`,
      `revoke execute on function ${SIGN_IN} from public`,
      /levyrail_app can execute sign-in function/,
      noAuthVariables,
    );
  });

  it("several findings are reported together, and a long list is cut after twenty", async () => {
    const names = ["people", "magic_link_tokens", "organizations"];
    const text = await breaks(
      names.map((t) => `grant select on ${t} to levyrail_auth`).join(";"),
      names.map((t) => `revoke select on ${t} from levyrail_auth`).join(";"),
      /public\.people/,
    );
    expect(text).toMatch(/public\.magic_link_tokens/);
    expect(text).toMatch(/public\.organizations/);

    const views = Array.from({ length: 25 }, (_, i) => `zz_many_${suffix}_${String(i)}`);
    await inDb((c) =>
      c.query(
        `set role ${owner}; ${views.map((v) => `create view public.${v} as select 1 as one`).join(";")}; reset role;`,
      ),
    );
    try {
      const long = await breaks(
        views.map((v) => `grant select on public.${v} to levyrail_auth`).join(";"),
        views.map((v) => `revoke select on public.${v} from levyrail_auth`).join(";"),
        /and 5 more/,
      );
      expect(long.match(/levyrail_auth has privileges/g)).toHaveLength(20);
    } finally {
      await inDb((c) => c.query(views.map((v) => `drop view public.${v}`).join(";")));
    }
  });
});
