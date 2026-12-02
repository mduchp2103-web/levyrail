// REAL POSTGRES (LEV-012 A6, issue #453): the key that proposed an action is stored with it, so a
// kill switch of that key can stop its work (ADR-008 §2.5; migration 0037 `actions.api_key_id`).
// Two tenants (A, B), two keys in A, one in B.
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actions,
  apiKeys,
  claimJobs,
  decideApproval,
  openWorkflow,
  proposeAction,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

type K = "A" | "B";
const cms: CmsReader = {
  readPost: (): Promise<CmsPost> =>
    Promise.resolve({
      postId: "",
      status: "draft",
      version: "v1",
      title: "",
      content: "",
      link: "",
    }),
};

describePg("the key of a proposal (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  const keys = {} as Record<"A1" | "A2" | "B1", string>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 20, org));
    }
    for (const name of ["A1", "A2", "B1"] as const) {
      const t = ten[name.charAt(0) as K];
      const [row] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: t.org,
          prefix: `lr_test_pk0000${name.toLowerCase()}`,
          secretHash: hex(name),
          scopes: ["actions:write"],
          agentId: t.agent,
        })
        .returning({ id: apiKeys.id });
      keys[name] = row?.id ?? "";
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const propose = (k: K, apiKeyId?: string | null, key = `k-${String(++n)}`) =>
    withOrg(app, ten[k].org, async (tx) => {
      const p = { orgId: ten[k].org, agentId: ten[k].agent };
      const w = await openWorkflow(tx, p, { idempotencyKey: `w-${key}`, siteId: ten[k].site }, T0);
      return proposeAction(
        tx,
        cms,
        p,
        {
          idempotencyKey: key,
          workflowId: w.workflowId,
          title: "t",
          content: key,
          expiresAt: new Date(T0.getTime() + 3_600_000),
          ...(apiKeyId === undefined ? {} : { apiKeyId }),
        },
        T0,
      );
    });
  const keyOf = async (id: string) =>
    (await pgx.admin.select({ k: actions.apiKeyId }).from(actions).where(eq(actions.id, id)))[0]?.k;

  it("the key that proposed is stored; without one the column stays null; a replay changes nothing", async () => {
    const withKey = await propose("A", keys.A1, "same");
    expect(await keyOf(withKey.actionId)).toBe(keys.A1);
    const none = await propose("A");
    expect(await keyOf(none.actionId)).toBeNull();
    const again = await propose("A", keys.A2, "same"); // a replay by another key: the stored action
    expect(again.created).toBe(false);
    expect(again.actionId).toBe(withKey.actionId);
    expect(await keyOf(withKey.actionId)).toBe(keys.A1);
  });

  it("another org's key is refused and nothing is written (the database's same-org rule)", async () => {
    const before = await pgx.admin.select().from(actions);
    await expectDbError(propose("A", keys.B1), /api key|organization|org/i);
    expect((await pgx.admin.select().from(actions)).length).toBe(before.length);
  });

  it("a switch of the key stops that key's work only: its approved action is not claimed, its sibling's is", async () => {
    const [mine, sibling, other] = [
      await propose("A", keys.A1),
      await propose("A", keys.A2),
      await propose("B", keys.B1),
    ];
    for (const [k, p] of [
      ["A", mine],
      ["A", sibling],
      ["B", other],
    ] as const)
      await withOrg(app, ten[k].org, (tx) =>
        decideApproval(
          tx,
          { orgId: ten[k].org, userId: ten[k].user },
          p.actionId,
          { decision: "approve", snapshotHash: p.snapshotHash },
          T0,
        ),
      );
    await withOrg(app, ten.A.org, (tx) =>
      tx.execute(
        sql`select id from set_kill_switch('api_key', ${keys.A1}::uuid, 'on', ${ten.A.user}::uuid, 'key leaked')`,
      ),
    );
    const claimed = (await claimJobs(app, new Date(T0.getTime() + 1000), 60, 50, ["dispatch"])).map(
      (j) => j.actionId,
    );
    expect(claimed).not.toContain(mine.actionId);
    expect(claimed).toContain(sibling.actionId);
    expect(claimed).toContain(other.actionId);
  });
});
