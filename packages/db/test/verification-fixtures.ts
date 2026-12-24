// The two-tenant world of the verify-only function tests (ADR-032): orgs with Notion and Slack
// accounts, people with roles, keys, the app's create in the credential's session, and the
// worker's claim. Shared by the tests of migrations 0153 and 0154.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { apiKeys, withOrg } from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, queryRows } from "./pg.js";

export const H = "a".repeat(64);
export const H2 = "b".repeat(64);

export interface Org extends DelegatedTenant {
  notion: string;
  slack: string;
}

export interface Call {
  org: string;
  agent: string | null;
  key: string | null;
  user: string | null;
  account: string | null;
  since: string;
  idem: string;
  sha: string;
  provider: string;
  tier: string;
}

let serial = 0;

export function verificationWorld(pgx: FreshPostgres, label: string) {
  const app = pgx.app;
  let n = 0;
  const account = async (t: DelegatedTenant, provider: string): Promise<string> => {
    const id = randomUUID();
    await queryRows(
      pgx.admin,
      sql`insert into connector_accounts (id, org_id, provider, label, credential_ref, created_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, ${provider}, 'Main', ${`connector/${id}`}, ${t.user}::uuid)`,
    );
    return id;
  };
  const pair = async (): Promise<[Org, Org]> => {
    const k = String(++n);
    const out: Org[] = [];
    for (const name of [`${label}A${k}`, `${label}B${k}`]) {
      const t = await delegatedTenant(pgx, name, 1_000_000n);
      out.push({ ...t, notion: await account(t, "notion"), slack: await account(t, "slack") });
    }
    return [out[0] as Org, out[1] as Org];
  };
  /** A person of `t` with `role`, signed in (a user row with a person). */
  const person = async (t: DelegatedTenant, role: string): Promise<string> => {
    const [p] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into people (id, email) values (gen_random_uuid(), ${`p-${randomUUID()}@example.test`})
          returning id`,
    );
    const [u] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into users (id, org_id, display_name, person_id, role)
          values (gen_random_uuid(), ${t.org}::uuid, 'Person', ${p?.id ?? ""}::uuid, ${role}) returning id`,
    );
    return u?.id ?? "";
  };
  const key = async (
    t: DelegatedTenant,
    o: { agent?: string; user?: string; sandbox?: boolean },
  ) => {
    const tag = (0xd0000000 + ++serial).toString(16);
    const [k] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: t.org,
        prefix: `lr_test_${tag}`,
        secretHash: hex(`verification-functions:${tag}`),
        scopes: ["actions:write"],
        ...(o.agent === undefined ? {} : { agentId: o.agent }),
        ...(o.user === undefined ? {} : { userId: o.user }),
        ...(o.sandbox === true ? { sandbox: true } : {}),
      })
      .returning({ id: apiKeys.id });
    return k?.id ?? "";
  };

  /** create_verification in the session of `session` (the credential's org), as the app. */
  const create = async (session: Org, over: Partial<Call> = {}) => {
    const c: Call = {
      org: session.org,
      agent: session.agent,
      key: session.keys[0],
      user: null,
      account: session.notion,
      since: new Date(Date.now() - 60_000).toISOString(),
      idem: `k-${randomUUID()}`,
      sha: H,
      provider: "notion",
      tier: "lite",
      ...over,
    };
    const [r] = await withOrg(app, session.org, (tx) =>
      queryRows<{ verification_id: string; replay: boolean }>(
        tx,
        sql`select * from create_verification(gen_random_uuid(), ${c.org}::uuid, ${c.agent}::uuid,
              ${c.key}::uuid, ${c.user}::uuid, 'notion.create_page', ${c.provider}, ${c.account}::uuid,
              'obj-1', ${c.since}::timestamptz, ${c.tier}, 'sync', '{"source":"n8n"}'::jsonb, ${c.idem},
              ${c.sha}, ${H}, '{"title":"Launch notes"}'::jsonb, 1000000)`,
      ),
    );
    return { id: r?.verification_id ?? "", replay: r?.replay, idem: c.idem };
  };
  const rows = (table: string, v: string) =>
    queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select * from `.append(sql.raw(table)).append(sql` where verification_id = ${v}::uuid`),
    );
  const verification = async (v: string) =>
    (
      await queryRows<Record<string, unknown>>(
        pgx.admin,
        sql`select * from verifications where id = ${v}::uuid`,
      )
    )[0];
  const claim = (limit = 100, lease = 60) =>
    queryRows<{
      job_id: string;
      claim_token: string;
      claims: number;
      verification_id: string;
      org_id: string;
      payload: unknown;
      since: string;
    }>(pgx.worker, sql`select * from claim_verification_job(${limit}, ${lease})`);
  /** Ends the lease of every claimed job of `v` (triggers off: only the clock would do it). */
  const expire = (v: string) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update verification_jobs set lease_until = now() - interval '1 second'
            where verification_id = ${v}::uuid and status = 'claimed'`,
      );
    });
  return { pair, person, key, create, rows, verification, claim, expire };
}
