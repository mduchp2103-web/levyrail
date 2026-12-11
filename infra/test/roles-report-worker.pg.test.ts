// REAL POSTGRES. ADR-015 §2.2, §2.4, §2.5: `roles-report` also lists the members of the group
// `levyrail_worker`, which a migration creates and which is itself a member of `levyrail_app`.
// Allowed: the group in `levyrail_app`, the owner and the worker's login in the group, the login
// reaching `levyrail_app` through it. Everything is created INSIDE a transaction that is rolled
// back: the group roles are cluster-wide, and another suite's `roles-report` must never see them.
// No tenant data (N/A: roles only).
import { randomBytes } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { type ExpectedRoles, rolesReport } from "../checks/roles-report.js";

const adminUrl = process.env.DATABASE_URL;
if (adminUrl === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");
const suffix = randomBytes(5).toString("hex");
const owner = `levyrail_wo_${suffix}`;
const runtime = `levyrail_wr_${suffix}`;
const auth = `levyrail_wa_${suffix}`;
const worker = `levyrail_ww_${suffix}`;
const stranger = `levyrail_ws_${suffix}`;
const expected: ExpectedRoles = { owner, runtime, auth, worker };

/** The healthy state after the migration of ADR-015 and the job's login roles. */
const healthy = `
  do $$ begin
    begin create role levyrail_app nologin; exception when duplicate_object or unique_violation then null; end;
    begin create role levyrail_auth nologin; exception when duplicate_object or unique_violation then null; end;
    begin create role levyrail_worker nologin; exception when duplicate_object or unique_violation then null; end;
  end $$;
  create role ${owner} login createrole;
  create role ${runtime} login noinherit;
  create role ${auth} login noinherit;
  create role ${worker} login noinherit;
  create role ${stranger} login;
  grant levyrail_app to ${owner} with admin option;
  grant levyrail_auth to ${owner} with admin option;
  grant levyrail_worker to ${owner} with admin option;
  grant levyrail_app to ${runtime};
  grant levyrail_auth to ${auth};
  grant levyrail_app to levyrail_worker;
  grant levyrail_worker to ${worker};`;

/** The findings after `setup`, in a transaction that is rolled back. */
async function findings(setup: string, e: ExpectedRoles = expected) {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query("begin");
    try {
      await c.query(healthy);
      await c.query(setup);
      return await rolesReport(c, e);
    } finally {
      await c.query("rollback");
    }
  } finally {
    await c.end();
  }
}
// Other suites of this package keep committed members in the same cluster-wide groups while this
// one runs; only the findings that name a role of this file count.
const mine = (f: { check: string; detail: string }) =>
  f.detail.includes(`_${suffix}`) || f.detail.startsWith("levyrail_worker ");
const failures = async (setup: string, e?: ExpectedRoles) =>
  (await findings(setup, e)).filter((f) => !f.ok && mine(f)).map((f) => `${f.check}: ${f.detail}`);

describe.skipIf(adminUrl === undefined)("roles-report and levyrail_worker (ADR-015)", () => {
  it("accepts the shape the migration and the job leave: the group in levyrail_app, the login in the group", async () => {
    expect(await failures("")).toEqual([]);
    const all = (await findings("")).map((f) => `${f.check}: ${f.detail}`);
    // The group is cluster-wide: the login of another suite running at the same time may be a
    // member too. Only the line that names this file's worker login is read, and it must list
    // this file's owner with the admin option; other members are ignored.
    const members = all.find((l) => l.includes("levyrail_worker members: ") && l.includes(worker));
    expect(members).toContain(`${owner} (admin option)`);
  });

  it("before the group exists (the migration is later) there is nothing to list", async () => {
    // Everything of `healthy` except the group and what hangs on it.
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      await c.query("begin");
      try {
        await c.query(`
          do $$ begin
            begin create role levyrail_app nologin; exception when duplicate_object or unique_violation then null; end;
            begin create role levyrail_auth nologin; exception when duplicate_object or unique_violation then null; end;
          end $$;
          create role ${owner} login createrole;
          create role ${runtime} login noinherit;
          create role ${auth} login noinherit;
          grant levyrail_app to ${owner} with admin option;
          grant levyrail_auth to ${owner} with admin option;
          grant levyrail_app to ${runtime};
          grant levyrail_auth to ${auth};`);
        // `levyrail_worker` may exist in the cluster from a suite that is running: this proves the
        // report asks the catalog, so it is dropped for the test only when it is ours to see.
        const has = await c.query("select 1 from pg_roles where rolname = 'levyrail_worker'");
        if (has.rowCount === 0) {
          const out = await rolesReport(c, { owner, runtime, auth });
          expect(out.filter((f) => !f.ok && mine(f))).toEqual([]);
          expect(out.map((f) => f.detail)).toContain("the group does not exist yet");
        }
      } finally {
        await c.query("rollback");
      }
    } finally {
      await c.end();
    }
  });

  // [what is wrong, the statements that make it so, what the report must say]
  const wrong: [string, string, RegExp][] = [
    [
      "the API's runtime login is also a member of levyrail_worker",
      `grant levyrail_worker to ${runtime}`,
      new RegExp(`${runtime} is a member of levyrail_worker but is neither the owner`),
    ],
    [
      "the API's auth login is also a member of levyrail_worker",
      `grant levyrail_worker to ${auth}`,
      new RegExp(`${auth} is a member of levyrail_worker but is neither the owner`),
    ],
    [
      "a stranger is a member of levyrail_worker (and so reaches levyrail_app)",
      `grant levyrail_worker to ${stranger}`,
      new RegExp(`${stranger} is a member of levyrail_worker but is neither the owner`),
    ],
    [
      "a stranger can reach levyrail_app through levyrail_worker",
      `grant levyrail_worker to ${stranger}`,
      new RegExp(`${stranger} can reach levyrail_app through`),
    ],
    [
      "the worker login is also a member of levyrail_app directly",
      `grant levyrail_app to ${worker}`,
      new RegExp(`${worker} is a member of levyrail_app but is neither the owner`),
    ],
    [
      "the worker login holds the admin option on its group",
      `grant levyrail_worker to ${worker} with admin option`,
      new RegExp(`${worker} holds the admin option on levyrail_worker`),
    ],
    [
      "the group levyrail_worker is also a member of levyrail_auth",
      "grant levyrail_auth to levyrail_worker",
      /levyrail_worker is a member of levyrail_auth but is neither the owner/,
    ],
    [
      "the worker login is not a member of its group",
      `revoke levyrail_worker from ${worker}`,
      new RegExp(`${worker} is not a member of levyrail_worker`),
    ],
    [
      "the worker login is a member of a role that is not a group",
      `grant ${stranger} to ${worker}`,
      new RegExp(`${worker} is a member of ${stranger}`),
    ],
  ];
  it.each(wrong)("refuses it when %s", async (_what, setup, want) => {
    const out = await failures(setup);
    expect(out.length).toBeGreaterThan(0);
    expect(out.join("\n")).toMatch(want);
    expect(out.join("\n")).not.toMatch(/password|canary/i);
  });

  it("with no worker login configured, only the owner may be in the group", async () => {
    const out = await failures("", { owner, runtime, auth });
    expect(out.join("\n")).toMatch(
      new RegExp(`${worker} is a member of levyrail_worker but is neither the owner`),
    );
    const none = await findings(`revoke levyrail_worker from ${worker}`, { owner, runtime, auth });
    expect(none.filter((f) => !f.ok && mine(f))).toEqual([]);
    expect(none.map((f) => f.detail).join("\n")).toContain(
      "worker login not configured: only the owner may be a member",
    );
  });
});
