// REAL POSTGRES: `connectorAccountForTeam` (ADR-030 §2.4, ADR-032 §3.4): the live Teams account a
// team is bound to, under the caller's org only. Two tenants, A and B, two Microsoft tenants.
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  connectConnectorBinding,
  connectorAccountForTeam,
  revokeConnectorAccount,
  withOrg,
} from "../src/index.js";
import { connectFlow } from "./connector-flow-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const TENANT = {
  x: "11111111-1111-4111-8111-111111111111",
  y: "22222222-2222-4222-8222-222222222222",
  z: "33333333-3333-4333-8333-333333333333",
  w: "44444444-4444-4444-8444-444444444444",
};
const TEAM = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;

describePg("connectorAccountForTeam (real Postgres)", () => {
  let pgx: FreshPostgres;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  const bind = async (t: DelegatedTenant, host: string, objectIds: readonly string[]) => {
    const r = await connectConnectorBinding(pgx.app, t.org, {
      stateHash: await connectFlow(pgx, t.org, t.user, "teams"),
      id: crypto.randomUUID(),
      userId: t.user,
      provider: "teams",
      label: "Bot",
      host,
      objectIds,
    });
    if (r === null) throw new Error("no account");
    return r;
  };
  const find = (t: DelegatedTenant, team: string) =>
    withOrg(pgx.app, t.org, (tx) => connectorAccountForTeam(tx, t.org, team));

  beforeAll(async () => {
    pgx = await freshPostgres();
    a = await delegatedTenant(pgx, "TfA", 1_000_000n);
    b = await delegatedTenant(pgx, "TfB", 1_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("each org finds its own team's account, and only its own", async () => {
    const ax = await bind(a, TENANT.x, [TEAM(1), TEAM(2)]);
    const ay = await bind(a, TENANT.y, [TEAM(3)]);
    const by = await bind(b, TENANT.y, [TEAM(4)]);
    expect((await find(a, TEAM(1)))?.id).toBe(ax.id);
    expect((await find(a, TEAM(2)))?.id).toBe(ax.id);
    expect((await find(a, TEAM(3)))?.id).toBe(ay.id);
    expect((await find(b, TEAM(4)))?.id).toBe(by.id);
    expect((await find(a, TEAM(1)))?.host).toBe(TENANT.x);
    // Another org's team, or a team bound nowhere: none.
    expect(await find(a, TEAM(4))).toBeNull();
    expect(await find(b, TEAM(1))).toBeNull();
    expect(await find(a, TEAM(99))).toBeNull();
    // The org argument is no way around the session's org.
    expect(await withOrg(pgx.app, b.org, (tx) => connectorAccountForTeam(tx, a.org, TEAM(1)))).toBeNull(); // prettier-ignore
  });

  it("a revoked account, or a team that moved to another org, is none for the old org", async () => {
    const az = await bind(a, TENANT.z, [TEAM(11)]);
    const aw = await bind(a, TENANT.w, [TEAM(12), TEAM(13)]);
    expect((await find(a, TEAM(11)))?.id).toBe(az.id);
    await revokeConnectorAccount(pgx.app, a.org, { userId: a.user, accountId: az.id });
    expect(await find(a, TEAM(11))).toBeNull();
    // B binds A's team 12: it moves, released under A, whose account stays live for team 13.
    const bm = await bind(b, TENANT.w, [TEAM(12)]);
    expect(await find(a, TEAM(12))).toBeNull();
    expect((await find(a, TEAM(13)))?.id).toBe(aw.id);
    expect((await find(b, TEAM(12)))?.id).toBe(bm.id);
  });
  it("the same team live under two tenants of one org: none, never one picked", async () => {
    const v = "55555555-5555-4555-8555-555555555555";
    const u = "66666666-6666-4666-8666-666666666666";
    await bind(a, v, [TEAM(21)]);
    expect(await find(a, TEAM(21))).not.toBeNull();
    await bind(a, u, [TEAM(21)]);
    expect(await find(a, TEAM(21))).toBeNull();
    // B's own team is unaffected.
    const bt = await bind(b, v, [TEAM(22)]);
    expect((await find(b, TEAM(22)))?.id).toBe(bt.id);
  });
});
