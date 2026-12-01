// REAL POSTGRES: LEV-014, issue #526 (ADR-008 §2.2 as amended 1/12): proposeAction stores the
// ids of the rules that matched on the action row, for every decision, in evaluation order, and
// a replay does not touch them. Tenants A and B (B has no policy, then its own).
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actions,
  insertPolicyVersion,
  openWorkflow,
  policies,
  proposeAction,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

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
type K = "A" | "B";
type Rule = { id: string; effect: string; when?: Record<string, unknown> };
const CMS = { action_type: ["cms.*"] };

describePg("the matched rule ids stored at propose (0040, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 20, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const publish = (k: K, rules: Rule[], dflt = "REQUIRE_APPROVAL") =>
    withOrg(app, ten[k].org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: ten[k].org,
        document: { schema: "levyrail.policy.v1", default: dflt, rules },
        documentHash: hex(`doc-${String(++n)}`),
        createdByUserId: ten[k].user,
      }),
    );
  const propose = (k: K, key = `k-${String(++n)}`) =>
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
        },
        T0,
      );
    });
  const stored = async (id: string) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, id));
    return a?.policyMatchedRules;
  };

  it("every decision keeps the rules that matched, in the order of the document", async () => {
    // No policy: nothing matched.
    const none = await propose("B");
    expect([none.decision, await stored(none.actionId)]).toEqual(["REQUIRE_APPROVAL", []]);

    await publish("A", [
      { id: "allow-one", effect: "ALLOW", when: CMS },
      { id: "allow-two", effect: "ALLOW", when: CMS },
      { id: "not-cms", effect: "DENY", when: { action_type: ["http.request"] } },
    ]);
    const allowed = await propose("A");
    expect([allowed.decision, await stored(allowed.actionId)]).toEqual([
      "ALLOW",
      ["allow-one", "allow-two"],
    ]);

    // A REQUIRE_APPROVAL writes no event at propose: the row is the only record (#526).
    await publish("A", [
      { id: "needs-human", effect: "REQUIRE_APPROVAL", when: CMS },
      { id: "also-allow", effect: "ALLOW", when: CMS },
    ]);
    const pending = await propose("A");
    expect([pending.decision, await stored(pending.actionId)]).toEqual([
      "REQUIRE_APPROVAL",
      ["needs-human", "also-allow"],
    ]);

    await publish("A", [
      { id: "allow-late", effect: "ALLOW", when: CMS },
      { id: "deny-cms", effect: "DENY", when: CMS },
    ]);
    const denied = await propose("A");
    expect([denied.decision, await stored(denied.actionId)]).toEqual([
      "DENY",
      ["allow-late", "deny-cms"],
    ]);

    // No rule matches: the default decides and no rule is named.
    await publish(
      "A",
      [{ id: "not-cms", effect: "ALLOW", when: { action_type: ["http.*"] } }],
      "DENY",
    );
    const byDefault = await propose("A");
    expect([byDefault.decision, await stored(byDefault.actionId)]).toEqual(["DENY", []]);

    // An unreadable document denies and names nothing.
    await withOrg(pgx.admin, ten.A.org, (tx) =>
      tx.insert(policies).values({
        orgId: ten.A.org,
        document: { schema: "levyrail.policy.v9", anything: true },
        documentHash: hex("unreadable"),
        createdByUserId: ten.A.user,
      }),
    );
    const unreadable = await propose("A");
    expect([unreadable.decision, await stored(unreadable.actionId)]).toEqual(["DENY", []]);

    // Tenant B's own policy names B's rule; A's rows never show it and the reverse.
    await publish("B", [{ id: "b-needs-human", effect: "REQUIRE_APPROVAL", when: CMS }]);
    const b = await propose("B");
    expect([b.decision, await stored(b.actionId)]).toEqual(["REQUIRE_APPROVAL", ["b-needs-human"]]);
    expect(await stored(pending.actionId)).toEqual(["needs-human", "also-allow"]);
  });

  it("a replay with the same key answers the stored decision and leaves the rules alone", async () => {
    await publish("A", [{ id: "needs-human", effect: "REQUIRE_APPROVAL", when: CMS }]);
    const first = await propose("A", "replayed");
    expect(await stored(first.actionId)).toEqual(["needs-human"]);
    // The policy moves on; the same proposal is not decided again.
    await publish("A", [{ id: "other-rule", effect: "REQUIRE_APPROVAL", when: CMS }]);
    const again = await withOrg(app, ten.A.org, async (tx) => {
      const p = { orgId: ten.A.org, agentId: ten.A.agent };
      const [row] = await tx.select().from(actions).where(eq(actions.id, first.actionId));
      return proposeAction(
        tx,
        cms,
        p,
        {
          idempotencyKey: "replayed",
          workflowId: row?.workflowId ?? "",
          title: "t",
          content: "replayed",
          expiresAt: new Date(T0.getTime() + 3_600_000),
        },
        T0,
      );
    });
    expect(again).toMatchObject({ actionId: first.actionId, created: false });
    expect(await stored(first.actionId)).toEqual(["needs-human"]);
  });
});
