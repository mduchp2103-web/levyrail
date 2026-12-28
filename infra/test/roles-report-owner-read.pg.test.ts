// REAL POSTGRES. ADR-005 §18 point 7: `roles-report` also lists the members of the group of the
// owner's page, `levyrail_owner_read`: the owner and the page's login, nobody else. Everything is
// made inside a transaction that is rolled back (the group is cluster-wide). No tenant data (N/A).
import { randomBytes } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { loginRoleNames, rolesReport } from "../checks/roles-report.js";

const adminUrl = process.env.DATABASE_URL;
if (adminUrl === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");
const suffix = randomBytes(5).toString("hex");
const [owner, runtime, login, stranger] = ["oo", "or", "ol", "os"].map(
  (n) => `levyrail_${n}_${suffix}`,
) as [string, string, string, string];

/** The findings that name a role of this file, after `setup`. */
async function failures(setup: string, ownerRead: string | null = login): Promise<string[]> {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query("begin");
    await c.query(`
      do $$ begin
        begin create role levyrail_app nologin; exception when duplicate_object or unique_violation then null; end;
        begin create role levyrail_owner_read nologin; exception when duplicate_object or unique_violation then null; end;
      end $$;
      create role ${owner} login createrole;
      create role ${runtime} login noinherit;
      create role ${login} login noinherit;
      create role ${stranger} login;
      grant levyrail_app, levyrail_owner_read to ${owner} with admin option;
      grant levyrail_app to ${runtime};
      grant levyrail_owner_read to ${login};`);
    await c.query(setup);
    return (await rolesReport(c, { owner, runtime, ownerRead: ownerRead ?? undefined }))
      .filter((f) => !f.ok && f.detail.includes(suffix))
      .map((f) => f.detail);
  } finally {
    await c.query("rollback").catch(() => undefined);
    await c.end();
  }
}

describe.skipIf(adminUrl === undefined)(
  "roles-report and levyrail_owner_read (ADR-005 §18)",
  () => {
    it("accepts the owner and the page's login", async () => {
      expect(await failures("")).toEqual([]);
    });
    it.each([
      [
        `grant levyrail_owner_read to ${runtime}`,
        `${runtime} is a member of levyrail_owner_read but`,
      ],
      [
        `grant levyrail_owner_read to ${stranger}`,
        `${stranger} is a member of levyrail_owner_read but`,
      ],
      [
        `grant ${login} to ${stranger}`,
        `${stranger} can reach levyrail_owner_read through ${login}`,
      ],
      [`grant levyrail_app to ${login}`, `${login} is a member of levyrail_app but`],
      [`grant pg_read_all_data to ${login}`, `${login} is a member of pg_read_all_data`],
      [
        `revoke levyrail_owner_read from ${login}`,
        `${login} is not a member of levyrail_owner_read`,
      ],
    ])("refuses: %s", async (setup, want) => {
      expect((await failures(setup)).join("\n")).toContain(want);
    });
    it("with no login configured, a member that is not the owner is refused", async () => {
      const found = (await failures("", null)).join("\n");
      expect(found).toContain(`${login} is a member of levyrail_owner_read but`);
      expect(loginRoleNames({}).ownerRead).toBeUndefined();
    });
    it("knows the login by the name that the release job gives it", () => {
      const env = {
        MIGRATION_DATABASE_URL: "postgres://owner:ownerpassword0123456789ab@h/db",
        LEVYRAIL_OWNER_READ_RUNTIME_ROLE_PASSWORD: "a".repeat(24),
      };
      expect(loginRoleNames(env).ownerRead).toBe("levyrail_owner_read_runtime");
      expect(loadMigrateConfig(env).ownerReadRuntimeRole).toBe("levyrail_owner_read_runtime");
    });
  },
);
