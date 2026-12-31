// REAL POSTGRES: `connectorAccountForTeam` checks the account row's own provider, not only the
// binding's (C4, #1967). A Teams binding row pointing at another provider's account (as only a
// bypassed guard could store) is none. Two tenants: B's own Teams team still resolves.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { connectConnectorBinding, connectorAccountForTeam, withOrg } from "../src/index.js";
import { connectFlow } from "./connector-flow-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const TENANT = "77777777-7777-4777-8777-777777777777";
const TEAM_A = "aaaaaaaa-1111-4111-8111-111111111111";
const TEAM_B = "bbbbbbbb-1111-4111-8111-111111111111";

describePg("connectorAccountForTeam: the account's own provider (real Postgres)", () => {
  let pgx: FreshPostgres;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  const find = (t: DelegatedTenant, team: string) =>
    withOrg(pgx.app, t.org, (tx) => connectorAccountForTeam(tx, t.org, team));

  beforeAll(async () => {
    pgx = await freshPostgres();
    a = await delegatedTenant(pgx, "TpA", 1_000_000n);
    b = await delegatedTenant(pgx, "TpB", 1_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("a Teams binding to a non-Teams account is none; B's real Teams binding resolves", async () => {
    const notion = crypto.randomUUID();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
            values (${notion}::uuid, ${a.org}::uuid, 'notion', 'N', null, ${`connector/${notion}`}, ${a.user}::uuid)`,
      );
      await tx.execute(
        sql`insert into connector_account_objects (account_id, org_id, provider, host, object_id)
            values (${notion}::uuid, ${a.org}::uuid, 'teams', ${TENANT}, ${TEAM_A})`,
      );
    });
    expect(await find(a, TEAM_A)).toBeNull();
    const r = await connectConnectorBinding(pgx.app, b.org, {
      stateHash: await connectFlow(pgx, b.org, b.user, "teams"),
      id: crypto.randomUUID(),
      userId: b.user,
      provider: "teams",
      label: "Bot",
      host: TENANT,
      objectIds: [TEAM_B],
    });
    expect((await find(b, TEAM_B))?.id).toBe(r?.id);
    expect(await find(a, TEAM_B)).toBeNull();
  });
});
