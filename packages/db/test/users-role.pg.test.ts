// REAL POSTGRES: migration 0109 (ADR-017 §2.1, slice 1a). The role column, the guard that only
// the table owner sets it, and the role read with each credential (session and key) on every
// request. Two orgs, each with a person user, a session, a person key and an agent key.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  MEMBER_ROLES,
  MIGRATIONS_FOLDER,
  createApiKey,
  memberRole,
  resolveSession,
  verifyApiKey,
} from "../src/index.js";
import { MEMBER_ROLES as CONTRACT_ROLES } from "@levyrail/contracts/api";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const pepper = "test-pepper-test-pepper-test-pepper-0123";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));

interface Member {
  org: string;
  user: string;
  session: { id: string; secretHash: string };
  personKey: string;
  agentKey: string;
}

it("an unreadable role is read as the least role, never a guess upward", () => {
  for (const v of [null, undefined, "", "Owner", "superadmin", 1, {}])
    expect(memberRole(v)).toBe("viewer");
  for (const r of MEMBER_ROLES) expect(memberRole(r)).toBe(r);
});

it("the database's role list is the API contract's", () => {
  expect([...MEMBER_ROLES]).toEqual([...CONTRACT_ROLES]);
});

describePg("users.role (0109, real Postgres)", () => {
  let pgx: FreshPostgres;
  let A: Member;
  let B: Member;
  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const roleOf = async (user: string) =>
    (await admin<{ role: string }>(sql`select role from users where id = ${user}::uuid`))[0]?.role;
  const setRole = (user: string, role: string) =>
    admin(sql`update users set role = ${role} where id = ${user}::uuid`);

  /** An org with a person user (no role given: the default), a session, a person and an agent key. */
  const member = async (tag: string): Promise<Member> => {
    const secretHash = fresh();
    const orgId = await createOrg(pgx.admin, `Org ${tag}`, "seller");
    const [r] = await admin<{ org: string; user: string; session: string; agent: string }>(
      sql`with o as (select ${orgId}::uuid as id),
               p as (insert into people (id, email) values (gen_random_uuid(), ${`${tag.toLowerCase()}-${fresh().slice(0, 8)}@example.com`}) returning id),
               u as (insert into users (id, org_id, display_name, person_id)
                     select gen_random_uuid(), o.id, ${tag}, p.id from o, p returning id, org_id, person_id),
               s as (insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
                     select gen_random_uuid(), u.org_id, u.id, u.person_id, ${secretHash}, ${hash("ip")}, x.at, x.at + interval '1 hour'
                       from u, (select clock_timestamp() as at) x returning id),
               g as (insert into action_agents (id, org_id, name) select gen_random_uuid(), o.id, ${`agent ${tag}`} from o returning id)
          select o.id as org, u.id as "user", s.id as session, g.id as agent from o, u, s, g`,
    );
    if (r === undefined) throw new Error("no member");
    const personKey = await createApiKey(pgx.admin, r.org, ["approvals:decide"], { pepper, userId: r.user }); // prettier-ignore
    const agentKey = await createApiKey(pgx.admin, r.org, ["actions:write"], { pepper, agentId: r.agent }); // prettier-ignore
    return {
      org: r.org,
      user: r.user,
      session: { id: r.session, secretHash },
      personKey: personKey.key,
      agentKey: agentKey.key,
    };
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    A = await member("A");
    B = await member("B");
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("a user inserted with no role is an owner (today's meaning)", async () => {
    expect(await roleOf(A.user)).toBe("owner");
    expect(await roleOf(B.user)).toBe("owner");
  });

  it("the column accepts only the four roles", async () => {
    await expectDbError(setRole(A.user, "superadmin"), /users_role_known/);
    await expectDbError(setRole(A.user, "Owner"), /users_role_known/);
  });

  it("the runtime role cannot change a role, even after setting any session variable", async () => {
    await expectDbError(
      pgx.app.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', ${A.org}, true)`);
        await tx.execute(sql`select set_config('levyrail.action_apply', 'x', true)`);
        await tx.execute(sql`update users set role = 'viewer' where id = ${A.user}::uuid`);
      }),
      /role is set only by the owner's functions|permission denied/,
    );
    expect(await roleOf(A.user)).toBe("owner");
  });

  it("the guard refuses a role change by a non-owner role that has UPDATE and bypasses RLS", async () => {
    // levyrail_app has no UPDATE on users, so the guard's UPDATE branch is tested with a role
    // that has it: only users_role_guard can refuse here.
    const probe = `role_probe_${randomBytes(4).toString("hex")}`;
    await admin(sql.raw(`create role ${probe} nologin bypassrls`));
    await admin(sql.raw(`grant select, update on users to ${probe}`));
    try {
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql.raw(`set local role ${probe}`));
          await tx.execute(sql`update users set role = 'viewer' where id = ${A.user}::uuid`);
        }),
        /role is set only by the owner's functions/,
      );
      // A no-op update is still refused by append-only: the exception is only for a real change.
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql.raw(`set local role ${probe}`));
          await tx.execute(sql`update users set role = role where id = ${A.user}::uuid`);
        }),
        /table users is append-only: UPDATE/,
      );
    } finally {
      await admin(sql.raw(`revoke all on users from ${probe}`));
      await admin(sql.raw(`drop role ${probe}`));
    }
    expect(await roleOf(A.user)).toBe("owner");
  });

  it("the runtime role may insert a user only with the default owner role, and that user has no person", async () => {
    await expectDbError(
      pgx.app.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', ${A.org}, true)`);
        await tx.execute(
          sql`insert into users (id, org_id, display_name, role) values (gen_random_uuid(), ${A.org}::uuid, 'v', 'viewer')`,
        );
      }),
      /role is set only by the owner's functions/,
    );
    await expectDbError(
      pgx.app.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', ${A.org}, true)`);
        await tx.execute(
          sql`insert into users (id, org_id, display_name, person_id) select gen_random_uuid(), ${A.org}::uuid, 'p', person_id from users where id = ${A.user}::uuid`,
        );
      }),
      /person_id is set only by account provisioning/,
    );
  });

  it("users stays append-only for every column but role, also for the owner", async () => {
    await expectDbError(
      admin(sql`update users set display_name = 'x' where id = ${A.user}::uuid`),
      /table users is append-only: UPDATE/,
    );
    await expectDbError(
      admin(sql`update users set role = 'viewer', display_name = 'x' where id = ${A.user}::uuid`),
      /table users is append-only: UPDATE/,
    );
    await expectDbError(
      admin(sql`delete from users where id = ${A.user}::uuid`),
      /table users is append-only: DELETE/,
    );
    expect(await roleOf(A.user)).toBe("owner");
  });

  it("the session carries its user's role, read again on every request, per org", async () => {
    const before = await resolveSession(pgx.app, A.session.id, A.session.secretHash);
    expect(before?.role).toBe("owner");
    await setRole(A.user, "viewer");
    try {
      expect((await resolveSession(pgx.app, A.session.id, A.session.secretHash))?.role).toBe("viewer"); // prettier-ignore
      // Org B is untouched.
      expect((await resolveSession(pgx.app, B.session.id, B.session.secretHash))?.role).toBe("owner"); // prettier-ignore
      // A's secret with B's session id answers nothing.
      expect(await resolveSession(pgx.app, B.session.id, A.session.secretHash)).toBeNull();
    } finally {
      await setRole(A.user, "owner");
    }
  });

  it("a person key carries its user's role, read again on every request; an agent key has none", async () => {
    const k = await verifyApiKey(pgx.app, A.personKey, { pepper });
    expect(k.userId).toBe(A.user);
    expect(k.role).toBe("owner");
    await setRole(A.user, "approver");
    try {
      expect((await verifyApiKey(pgx.app, A.personKey, { pepper })).role).toBe("approver");
      expect((await verifyApiKey(pgx.app, B.personKey, { pepper })).role).toBe("owner");
    } finally {
      await setRole(A.user, "owner");
    }
    const agent = await verifyApiKey(pgx.app, A.agentKey, { pepper });
    expect(agent.agentId).toBeDefined();
    expect(agent).not.toHaveProperty("role");
    expect(agent).not.toHaveProperty("userId");
  });

  it("a person key of a user with no person (insertable by the runtime role) reads as viewer, in either org", async () => {
    // C4 7661669893: the runtime role may insert a user with the default `owner` and no person
    // (0027). A key of such a user must never carry `owner`.
    const lone: Record<string, string> = {};
    for (const m of [A, B]) {
      const id = crypto.randomUUID();
      await pgx.app.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', ${m.org}, true)`);
        await tx.execute(
          sql`insert into users (id, org_id, display_name) values (${id}::uuid, ${m.org}::uuid, 'No person')`,
        );
      });
      expect(await roleOf(id)).toBe("owner");
      lone[m.org] = (await createApiKey(pgx.admin, m.org, ["approvals:decide"], { pepper, userId: id })).key; // prettier-ignore
    }
    for (const m of [A, B]) {
      const k = await verifyApiKey(pgx.app, lone[m.org] ?? "", { pepper });
      expect(k.orgId).toBe(m.org);
      expect(k.role).toBe("viewer");
      // The org's signed-in user keeps its role.
      expect((await verifyApiKey(pgx.app, m.personKey, { pepper })).role).toBe("owner");
    }
  });

  it("the migration stops when a user exists in an account org (a database seeded with one)", async () => {
    const p = { parent: await createOrg(pgx.admin, "Account", "platform") };
    await admin(
      sql`update organizations set parent_org_id = ${p.parent}::uuid where id = ${B.org}::uuid`,
    );
    const check = readFileSync(join(MIGRATIONS_FOLDER, "0109_users_role.sql"), "utf8")
      .split("--> statement-breakpoint")
      .find((s) => s.includes("a user exists in an account org"));
    if (check === undefined) throw new Error("the check is not in 0109");
    // No user in the account org yet: the check passes.
    await pgx.admin.execute(sql.raw(check));
    await admin(
      sql`insert into users (id, org_id, display_name) values (gen_random_uuid(), ${p.parent}::uuid, 'Agency user')`,
    );
    await expectDbError(pgx.admin.execute(sql.raw(check)), /a user exists in an account org/);
  });

  it("a person key of a parent-org user (the open parent exception) reads as viewer, keeping its user", async () => {
    const parent = await createOrg(pgx.admin, "Agency", "platform");
    const child = await createOrg(pgx.admin, "Client", "seller", parent);
    const [u] = await admin<{ id: string }>(
      sql`insert into users (id, org_id, display_name) values (gen_random_uuid(), ${parent}::uuid, 'Agency approver') returning id`,
    );
    if (u === undefined) throw new Error("no agency user");
    const key = await createApiKey(pgx.admin, child, ["approvals:decide"], {
      pepper,
      userId: u.id,
    });
    const k = await verifyApiKey(pgx.app, key.key, { pepper });
    expect(k.orgId).toBe(child);
    expect(k.userId).toBe(u.id);
    expect(k.role).toBe("viewer");
    // Org A's own key is unaffected.
    expect((await verifyApiKey(pgx.app, A.personKey, { pepper })).role).toBe("owner");
  });
});
