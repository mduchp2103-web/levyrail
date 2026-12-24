// REAL POSTGRES: C2-F-ROLE-01 (ADR-017 §2.2), the migration after 0157. Connecting a connector is
// an `admin` action: a viewer or an approver can neither begin nor complete an OAuth connect or a
// Slack install, and a user demoted between the begin and the callback is refused at the
// callback (the flow is used up, nothing is stored). Two tenants, A and B, each with a user of
// every role and a live session per user.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type MemberRole,
  completeSlackInstall,
  oauthBeginConnect,
  oauthBeginSlackInstall,
  oauthCompleteConnect,
} from "../src/index.js";
import { delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const ROLES: readonly MemberRole[] = ["viewer", "approver", "admin", "owner"];
const sealed = {
  keyId: "k1",
  nonce: new Uint8Array(12).fill(7),
  ciphertext: new Uint8Array(40).fill(7),
};

interface Member {
  user: string;
  session: string;
}
interface Tenant {
  org: string;
  by: Record<MemberRole, Member>;
}

describePg("connecting needs owner or admin (C2-F-ROLE-01, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const member = async (org: string, name: string, role: MemberRole): Promise<Member> => {
    const [u] = await admin<{ id: string; person: string }>(
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`${name}-${role}@example.com`}) returning id)
          insert into users (id, org_id, display_name, person_id, role)
          select gen_random_uuid(), ${org}::uuid, ${`${name} ${role}`}, p.id, ${role} from p
          returning id, person_id as person`,
    );
    if (u === undefined) throw new Error("no user");
    const [s] = await admin<{ id: string }>(
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          select gen_random_uuid(), ${org}::uuid, ${u.id}::uuid, ${u.person}::uuid, ${fresh()}, ${hash(name)},
                 t.at, t.at + interval '1 hour' from (select clock_timestamp() as at) t
          returning id`,
    );
    if (s === undefined) throw new Error("no session");
    return { user: u.id, session: s.id };
  };
  const tenant = async (name: string): Promise<Tenant> => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const by = {} as Record<MemberRole, Member>;
    for (const r of ROLES) by[r] = await member(t.org, name.toLowerCase(), r);
    return { org: t.org, by };
  };
  const pair = async (): Promise<[Tenant, Tenant]> => {
    const k = String(++n);
    return [await tenant(`RoA${k}`), await tenant(`RoB${k}`)];
  };
  const beginNotion = (t: Tenant, m: Member, stateHash = fresh()) =>
    oauthBeginConnect(pgx.app, t.org, {
      userId: m.user,
      sessionId: m.session,
      provider: "notion",
      stateHash,
      host: null,
      ttlSeconds: 600,
    });
  const beginSlack = (t: Tenant, m: Member, stateHash = fresh()) =>
    oauthBeginSlackInstall(pgx.app, t.org, {
      userId: m.user,
      sessionId: m.session,
      stateHash,
      ttlSeconds: 600,
    });
  const flows = async (org: string) =>
    (
      await admin<{ n: string }>(
        sql`select count(*)::text as n from oauth_flows where org_id = ${org}::uuid`,
      )
    )[0]?.n;
  const stored = async (org: string) =>
    (
      await admin<{ a: string; s: string }>(
        sql`select (select count(*) from connector_accounts where org_id = ${org}::uuid)::text as a,
                   (select count(*) from slack_installations where org_id = ${org}::uuid)::text as s`,
      )
    )[0];
  const consumed = async (stateHash: string) =>
    (await admin<{ c: boolean }>(sql`select consumed_at is not null as c from oauth_flows where state_hash = ${stateHash}`))[0]?.c; // prettier-ignore
  const demote = (m: Member, role: MemberRole) =>
    admin(sql`update users set role = ${role} where id = ${m.user}::uuid`);

  it("begin: a viewer or an approver is not_allowed and nothing is stored; an admin and an owner begin, in each org", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      for (const r of ["viewer", "approver"] as const) {
        expect(await beginNotion(t, t.by[r])).toBe("not_allowed");
        expect(await beginSlack(t, t.by[r])).toBe("not_allowed");
      }
      expect(await flows(t.org)).toBe("0");
      expect(await beginNotion(t, t.by.admin)).toBe("begun");
      expect(await beginNotion(t, t.by.owner)).toBe("begun");
      expect(await beginSlack(t, t.by.admin)).toBe("begun");
      expect(await flows(t.org)).toBe("3");
    }
  });

  it("a Search Console (google) begin follows the same rule; a viewer promoted to admin may begin at once (the role is read live)", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const google = (m: Member) =>
        oauthBeginConnect(pgx.app, t.org, {
          userId: m.user,
          sessionId: m.session,
          provider: "google",
          stateHash: fresh(),
          host: "sc-domain:example.com",
          ttlSeconds: 600,
        });
      expect(await google(t.by.viewer)).toBe("not_allowed");
      expect(await google(t.by.approver)).toBe("not_allowed");
      expect(await google(t.by.admin)).toBe("begun");
      await admin(sql`update users set role = 'admin' where id = ${t.by.viewer.user}::uuid`);
      expect(await beginNotion(t, t.by.viewer)).toBe("begun");
    }
  });

  it("an admin of the other org is not an admin here: begin in A with B's admin and session is not_allowed", async () => {
    const [a, b] = await pair();
    expect(await beginNotion(a, b.by.admin)).toBe("not_allowed");
    expect(await beginSlack(a, b.by.owner)).toBe("not_allowed");
    expect(await flows(a.org)).toBe("0");
  });

  it("callback: an admin demoted to viewer or approver after the begin is not_allowed; the flow is used up and nothing is stored", async () => {
    const [a, b] = await pair();
    for (const [t, to] of [
      [a, "viewer"],
      [b, "approver"],
    ] as const) {
      const notion = fresh();
      const slack = fresh();
      expect(await beginNotion(t, t.by.admin, notion)).toBe("begun");
      expect(await beginSlack(t, t.by.admin, slack)).toBe("begun");
      await demote(t.by.admin, to);
      expect(
        await oauthCompleteConnect(pgx.app, {
          stateHash: notion,
          provider: "notion",
          accountId: randomUUID(),
          orgId: t.org,
          label: "Main",
          host: null,
          sealed,
        }),
      ).toBe("not_allowed");
      expect(
        await completeSlackInstall(pgx.app, { stateHash: slack, id: randomUUID(), orgId: t.org, teamId: `T${t.org.slice(0, 8).toUpperCase()}`, sealed }), // prettier-ignore
      ).toBe("not_allowed");
      expect(await consumed(notion)).toBe(true);
      expect(await consumed(slack)).toBe(true);
      expect(await stored(t.org)).toEqual({ a: "0", s: "0" });
    }
  });

  it("callback: an admin who stays admin completes both, each in its own org", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const notion = fresh();
      const slack = fresh();
      expect(await beginNotion(t, t.by.admin, notion)).toBe("begun");
      expect(await beginSlack(t, t.by.admin, slack)).toBe("begun");
      expect(
        await oauthCompleteConnect(pgx.app, {
          stateHash: notion,
          provider: "notion",
          accountId: randomUUID(),
          orgId: t.org,
          label: "Main",
          host: null,
          sealed,
        }),
      ).toBe("connected");
      expect(
        await completeSlackInstall(pgx.app, { stateHash: slack, id: randomUUID(), orgId: t.org, teamId: `T${t.org.slice(0, 8).toUpperCase()}`, sealed }), // prettier-ignore
      ).toBe("installed");
      expect(await stored(t.org)).toEqual({ a: "1", s: "1" });
    }
  });
});
