// REAL POSTGRES: migration 0040 (LEV-014, issue #526; ADR-008 §2.2 as amended 1/12). The ids of
// the rules that matched at propose are stored on the action row itself: well formed, set at
// insert, never changed, and tenant-scoped like the rest of the row. Tenants A and B.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, actions, withOrg } from "../src/index.js";
import { T0, type Tenant, hex, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";

describePg("the matched rule ids of an action (0040, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 40, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A cms_post action of tenant `k`; `rules` undefined leaves the column out. */
  const insertAction = (k: K, rules?: Array<string | null>) =>
    withOrg(app, ten[k].org, async (tx) => {
      const key = `m${String(++n)}`;
      const w = await workflow(tx, ten[k], key);
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: ten[k].org,
          workflowId: w.id,
          type: "cms.publish_post",
          agentId: ten[k].agent,
          idempotencyKey: key,
          fingerprint: hex(key),
          siteId: ten[k].site,
          postId: w.postId,
          draftVersion: "2027-03-04T09:00:00",
          sourceDraftDigest: hex("draft"),
          snapshotSchema: "levyrail.cms_publish.v1",
          snapshotHash: hex(`body-${key}`),
          expiresAt: new Date(T0.getTime() + 3_600_000),
          // The type is string[]; a NULL element is the point of one case, hence the cast.
          ...(rules === undefined ? {} : { policyMatchedRules: rules as string[] }),
        })
        .returning();
      if (a === undefined) throw new Error("no action row");
      return a;
    });

  it("a row that names no rules holds an empty array, never null", async () => {
    const a = await insertAction("A");
    expect(a.policyMatchedRules).toEqual([]);
    expect(await insertAction("B", [])).toMatchObject({ policyMatchedRules: [] });
  });

  it("the ids are kept in the order given, up to 100 of them", async () => {
    expect(
      (await insertAction("A", ["z-last-in-name", "a-first-in-name"])).policyMatchedRules,
    ).toEqual(["z-last-in-name", "a-first-in-name"]);
    const hundred = Array.from({ length: 100 }, (_, i) => `rule-${String(i)}`);
    expect((await insertAction("A", hundred)).policyMatchedRules).toEqual(hundred);
    await expectDbError(
      insertAction(
        "A",
        Array.from({ length: 101 }, (_, i) => `rule-${String(i)}`),
      ),
      /actions_policy_matched_rules_valid/,
    );
  });

  it("an id is a rule id of the contract, never null, never two ids in one", async () => {
    for (const rules of [
      ["Upper"],
      ["has space"],
      [""],
      ["-leading-dash"],
      ["a".repeat(65)],
      ["ok", "bad id"],
      // A comma inside one id is not a separator between two valid ids.
      ["a,b"],
      ["ok", "x,y"],
      ["ok", null],
    ])
      await expectDbError(insertAction("A", rules), /actions_policy_matched_rules_valid/);
    expect((await insertAction("A", ["a".repeat(64), "0-9_x"])).policyMatchedRules).toHaveLength(2);
  });

  it("the ids never change once the action exists", async () => {
    const a = await insertAction("A", ["allow-cms"]);
    for (const q of [
      sql`update actions set policy_matched_rules = array['other'] where id = ${a.id}`,
      sql`update actions set policy_matched_rules = '{}' where id = ${a.id}`,
    ]) {
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.execute(q)),
        /permission denied|state changes only through action_events/,
      );
      // Not even the owner, and not with the event trigger's own switch set for this action.
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`select set_config('levyrail.action_apply', ${a.id}, true)`);
          await tx.execute(q);
        }),
        /state changes only through action_events/,
      );
    }
    expect(
      await queryRows(pgx.admin, sql`select policy_matched_rules from actions where id = ${a.id}`),
    ).toEqual([{ policy_matched_rules: ["allow-cms"] }]);
  });

  it("another tenant reads none of them", async () => {
    const a = await insertAction("A", ["only-a"]);
    const b = await insertAction("B", ["only-b"]);
    const seenBy = (k: K) =>
      withOrg(app, ten[k].org, (tx) =>
        queryRows<{ id: string; policy_matched_rules: string[] }>(
          tx,
          sql`select id, policy_matched_rules from actions where id in (${a.id}, ${b.id})`,
        ),
      );
    expect(await seenBy("A")).toEqual([{ id: a.id, policy_matched_rules: ["only-a"] }]);
    expect(await seenBy("B")).toEqual([{ id: b.id, policy_matched_rules: ["only-b"] }]);
  });
});
