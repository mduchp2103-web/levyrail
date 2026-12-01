// REAL POSTGRES. ADR-005a §2.5 and issue #286 (the limit of the migration job): the job checks the
// two configured login roles; this lists EVERY member of `levyrail_app` and `levyrail_auth` and
// refuses a member that is neither the owner nor the configured login of that group, an admin
// option held by anybody but the owner, and a group that has members of the other kind. A finding
// names roles only. No tenant data (N/A: roles only).
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main, rolesReport } from "../checks/roles-report.js";

const adminUrl = process.env.DATABASE_URL;
if (adminUrl === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");
const suffix = randomBytes(5).toString("hex");
const owner = `levyrail_ro_${suffix}`;
const runtime = `levyrail_rr_${suffix}`;
const auth = `levyrail_ra_${suffix}`;
const stranger = `levyrail_rs_${suffix}`;
const OWNER_PASSWORD = `own-canary-${randomBytes(12).toString("hex")}`;
const asUrl = (user: string, password: string) => {
  const u = new URL(adminUrl ?? "postgres://x@localhost/x");
  u.username = user;
  u.password = password;
  return u.toString();
};
const expected = { owner, runtime, auth };

async function admin<T>(f: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    return await f(c);
  } finally {
    await c.end();
  }
}
const failures = async (e = expected) =>
  (await admin((c) => rolesReport(c, e)))
    .filter((f) => !f.ok)
    .map((f) => `${f.check}: ${f.detail}`);

/**
 * The findings with `setup` applied inside a transaction that is rolled back. Membership of the
 * two group roles is cluster-wide: a `GRANT ... TO levyrail_auth` that another connection can see,
 * even for a few milliseconds, fails the job checks of suites running at the same time
 * (`role levyrail_auth is a member of another role`, #278 of 1/12 03:12). Inside a transaction
 * only this connection sees it, and nothing is left behind if the test fails.
 */
const failuresIn = async (setup: string, during?: () => Promise<void>) =>
  admin(async (c) => {
    await c.query("begin");
    try {
      await c.query(setup);
      await during?.();
      return (await rolesReport(c, expected))
        .filter((f) => !f.ok)
        .map((f) => `${f.check}: ${f.detail}`);
    } finally {
      await c.query("rollback");
    }
  });

describe.skipIf(adminUrl === undefined)("roles-report (real PostgreSQL)", () => {
  beforeAll(async () => {
    await admin(async (c) => {
      await c.query(
        `do $$ begin
           begin create role levyrail_app nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end;
           begin create role levyrail_auth nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end;
         end $$`,
      );
      for (const r of [runtime, auth, stranger]) await c.query(`create role ${r} login`);
      await c.query(`create role ${owner} login password '${OWNER_PASSWORD}'`);
      await c.query(`grant levyrail_app to ${owner} with admin option`);
      await c.query(`grant levyrail_auth to ${owner} with admin option`);
      await c.query(`grant levyrail_app to ${runtime}`);
      await c.query(`grant levyrail_auth to ${auth}`);
    });
  });
  afterAll(async () => {
    await admin(async (c) => {
      for (const r of [owner, runtime, auth, stranger]) await c.query(`drop role if exists ${r}`);
    });
  });
  /** Other suites share the two group roles, so a finding that names a role of THIS suite only counts. */
  const mine = (lines: string[]) => lines.filter((l) => l.includes(suffix));

  it("the expected members only: no finding, and every group is listed", async () => {
    const r = await admin((c) => rolesReport(c, expected));
    expect(mine(r.filter((f) => !f.ok).map((f) => f.detail))).toEqual([]);
    const text = r.map((f) => `${f.check} ${f.detail}`).join("\n");
    expect(text).toContain(`levyrail_app members`);
    expect(text).toContain(`levyrail_auth members`);
    expect(text).toContain(runtime);
    expect(text).toContain(auth);
  });

  it("an extra member of levyrail_auth or levyrail_app is a finding naming the role", async () => {
    for (const group of ["levyrail_auth", "levyrail_app"]) {
      await admin((c) => c.query(`grant ${group} to ${stranger}`));
      try {
        const found = mine(await failures());
        expect(found.join("\n")).toMatch(new RegExp(`${stranger} is a member of ${group}`));
      } finally {
        await admin((c) => c.query(`revoke ${group} from ${stranger}`));
      }
    }
    expect(mine(await failures())).toEqual([]);
  });

  it("the runtime login in levyrail_auth, or the auth login in levyrail_app, is a finding", async () => {
    await admin((c) => c.query(`grant levyrail_auth to ${runtime}`));
    try {
      expect(mine(await failures()).join("\n")).toMatch(
        new RegExp(`${runtime} is a member of levyrail_auth`),
      );
    } finally {
      await admin((c) => c.query(`revoke levyrail_auth from ${runtime}`));
    }
    await admin((c) => c.query(`grant levyrail_app to ${auth}`));
    try {
      expect(mine(await failures()).join("\n")).toMatch(
        new RegExp(`${auth} is a member of levyrail_app`),
      );
    } finally {
      await admin((c) => c.query(`revoke levyrail_app from ${auth}`));
    }
  });

  it("an admin option held by anybody but the owner is a finding", async () => {
    await admin((c) => c.query(`grant levyrail_auth to ${auth} with admin option`));
    try {
      expect(mine(await failures()).join("\n")).toMatch(
        new RegExp(`${auth} holds the admin option on levyrail_auth`),
      );
    } finally {
      await admin(async (c) => {
        await c.query(`revoke levyrail_auth from ${auth}`);
        await c.query(`grant levyrail_auth to ${auth}`);
      });
    }
    expect(mine(await failures())).toEqual([]);
  });

  it("a configured login that is not a member of its group is a finding", async () => {
    await admin((c) => c.query(`revoke levyrail_auth from ${auth}`));
    try {
      expect(mine(await failures()).join("\n")).toMatch(
        new RegExp(`${auth} is not a member of levyrail_auth`),
      );
    } finally {
      await admin((c) => c.query(`grant levyrail_auth to ${auth}`));
    }
  });

  it("a group role as a member of the other group is a finding", async () => {
    expect((await failuresIn("grant levyrail_app to levyrail_auth")).join("\n")).toMatch(
      /levyrail_auth is a member of levyrail_app/,
    );
  });

  it("a group membership made for a test is invisible to other connections and gone afterwards (#278 1/12 03:12)", async () => {
    const seen = async () =>
      (
        await admin((c) =>
          c.query<{ n: string }>(
            "select count(*)::text as n from pg_auth_members where member = 'levyrail_auth'::regrole",
          ),
        )
      ).rows[0]?.n;
    let during: string | undefined;
    await failuresIn("grant levyrail_app to levyrail_auth", async () => {
      during = await seen();
    });
    expect(during).toBe("0"); // another connection never saw the membership
    expect(await seen()).toBe("0"); // and the rollback left nothing behind
  });

  it("a member of a LOGIN reaches the group through it (SET ROLE) and is a finding (review)", async () => {
    for (const [login, group] of [
      [runtime, "levyrail_app"],
      [auth, "levyrail_auth"],
    ] as const) {
      await admin((c) => c.query(`grant ${login} to ${stranger}`));
      try {
        expect(mine(await failures()).join("\n")).toMatch(
          new RegExp(`${stranger} can reach ${group} through ${login}`),
        );
      } finally {
        await admin((c) => c.query(`revoke ${login} from ${stranger}`));
      }
    }
    expect(mine(await failures())).toEqual([]);
  });

  it("whoever is a member of the owner reaches both groups through it and is a finding (review)", async () => {
    await admin((c) => c.query(`grant ${owner} to ${stranger}`));
    try {
      expect(mine(await failures()).join("\n")).toMatch(
        new RegExp(`${stranger} can reach levyrail_app through ${owner}`),
      );
    } finally {
      await admin((c) => c.query(`revoke ${owner} from ${stranger}`));
    }
  });

  it("a login that is a member of anything but its own group is a finding: the owner, a predefined role, the other login (review)", async () => {
    for (const [login, other] of [
      [runtime, owner],
      [auth, "pg_read_all_data"],
      [auth, runtime],
      [runtime, auth],
    ] as const) {
      await admin((c) => c.query(`grant ${other} to ${login}`));
      try {
        expect(mine(await failures()).join("\n")).toMatch(
          new RegExp(`${login} is a member of ${other}`),
        );
      } finally {
        await admin((c) => c.query(`revoke ${other} from ${login}`));
      }
    }
    expect(mine(await failures())).toEqual([]);
  });

  it("with no auth login configured (before the sign-in pool exists) its absence is no finding, but any member of levyrail_auth but the owner is", async () => {
    const none = { owner, runtime };
    // This suite's auth login is a member of levyrail_auth: with none configured, it is a stranger.
    const withLogin = await admin((c) => rolesReport(c, none));
    expect(mine(withLogin.filter((f) => !f.ok).map((f) => f.detail)).join("\n")).toMatch(
      new RegExp(`${auth} is a member of levyrail_auth`),
    );
    await admin((c) => c.query(`revoke levyrail_auth from ${auth}`));
    try {
      const r = await admin((c) => rolesReport(c, none));
      expect(mine(r.filter((f) => !f.ok).map((f) => f.detail))).toEqual([]);
      expect(r.map((f) => `${f.check} ${f.detail}`).join("\n")).toMatch(
        /auth login not configured/,
      );
      await admin((c) => c.query(`grant levyrail_auth to ${stranger}`));
      try {
        const bad = await admin((c) => rolesReport(c, none));
        expect(mine(bad.filter((f) => !f.ok).map((f) => f.detail)).join("\n")).toMatch(
          new RegExp(`${stranger} is a member of levyrail_auth`),
        );
      } finally {
        await admin((c) => c.query(`revoke levyrail_auth from ${stranger}`));
      }
    } finally {
      await admin((c) => c.query(`grant levyrail_auth to ${auth}`));
    }
  });

  it("the command leaves the auth login out when LEVYRAIL_AUTH_RUNTIME_ROLE is not set", async () => {
    const out = await main({
      MIGRATION_DATABASE_URL: asUrl(owner, OWNER_PASSWORD),
      LEVYRAIL_RUNTIME_ROLE: runtime,
    });
    expect(out.lines.join("\n")).toMatch(/auth login not configured/);
    expect(out.lines.join("\n")).not.toContain("levyrail_auth_runtime is not a member");
  });

  it("the command takes the owner from the connection when it runs inside the release job (MIGRATION_DATABASE_URL)", async () => {
    const out = await main({
      MIGRATION_DATABASE_URL: asUrl(owner, OWNER_PASSWORD),
      LEVYRAIL_RUNTIME_ROLE: runtime,
      LEVYRAIL_AUTH_RUNTIME_ROLE: auth,
    });
    const text = out.lines.join("\n");
    expect(text).toMatch(new RegExp(`levyrail_app members: .*${owner} \\(admin option\\)`));
    expect(text).toContain(runtime);
    expect(text).not.toContain(OWNER_PASSWORD);
    // The roles of THIS suite are all as configured; other suites share the cluster, so only theirs may be reported.
    expect(out.lines.filter((l) => l.startsWith("FAIL") && l.includes(suffix))).toEqual([]);
    // A stranger of this suite fails the command (exit 1) and names the role.
    await admin((c) => c.query(`grant levyrail_app to ${stranger}`));
    try {
      const bad = await main({
        MIGRATION_DATABASE_URL: asUrl(owner, OWNER_PASSWORD),
        LEVYRAIL_RUNTIME_ROLE: runtime,
        LEVYRAIL_AUTH_RUNTIME_ROLE: auth,
      });
      expect(bad.code).toBe(1);
      expect(bad.lines.join("\n")).toMatch(new RegExp(`${stranger} is a member of levyrail_app`));
    } finally {
      await admin((c) => c.query(`revoke levyrail_app from ${stranger}`));
    }
  });

  it("the command needs exactly one connection: the runtime URL with an owner name, or the release job's URL", async () => {
    expect((await main({})).code).toBe(2);
    expect((await main({ DATABASE_URL: "postgres://x@h/db" })).code).toBe(2); // no owner role given
    const both = await main({
      DATABASE_URL: "postgres://x@h/db",
      MIGRATION_DATABASE_URL: "postgres://y@h/db",
      LEVYRAIL_OWNER_ROLE: owner,
    });
    expect(both.code).toBe(2);
    expect(both.lines.join("\n")).not.toContain("postgres://");
  });

  it("a group that is itself a member of another role is a finding", async () => {
    expect(mine(await failuresIn(`grant ${stranger} to levyrail_auth`)).join("\n")).toMatch(
      new RegExp(`levyrail_auth is a member of ${stranger}`),
    );
  });
});
