// F16-42 (ADR-008 §2.2, "the active version at that moment"): a proposal and a publish of the same
// org happen one after the other. Before, the check of the version took no lock, so an action decided
// under the old policy could be committed after the new one was live. Two orgs, real Postgres.
import type { CmsReader } from "@levyrail/contracts";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, actions, insertPolicyVersion, openWorkflow, proposeAction, withOrg } from "../src/index.js"; // prettier-ignore
import { T0, type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const cms: CmsReader = {
  readPost: () => Promise.resolve({ postId: "", status: "draft", version: "v1", title: "", content: "", link: "" }), // prettier-ignore
};
const ALLOW = [{ id: "allow-cms", effect: "ALLOW", when: { action_type: ["cms.*"] } }];
const DENY = [{ id: "deny-all", effect: "DENY" }];

describePg("a proposal and a publish of one org, in order (F16-42, real Postgres)", () => {
  let pgx: FreshPostgres;
  let a: Tenant;
  let b: Tenant;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
    const make = async (label: string) => {
      const org = await createOrg(pgx.admin, label);
      return withOrg(pgx.app, org, (tx) => tenant(tx, label, 6, org));
    };
    a = await make("A");
    b = await make("B");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const publishIn = (tx: Db, t: Tenant, rules: object[]) =>
    insertPolicyVersion(tx, {
      orgId: t.org,
      document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules },
      documentHash: hex(`order-${String(++n)}`),
      createdByUserId: t.user,
    });
  const publish = (t: Tenant, rules: object[]) =>
    withOrg(pgx.app, t.org, (tx) => publishIn(tx, t, rules));
  const proposeIn = async (tx: Db, t: Tenant) => {
    const key = `order-${String(++n)}`;
    const p = { orgId: t.org, agentId: t.agent };
    const w = await openWorkflow(tx, p, { idempotencyKey: `w-${key}`, siteId: t.site }, T0);
    const expiresAt = new Date(T0.getTime() + 3_600_000);
    const input = { idempotencyKey: key, workflowId: w.workflowId, title: "t", content: key, expiresAt }; // prettier-ignore
    return proposeAction(tx, cms, p, input, T0);
  };
  /** Backends of this database that wait for a lock now. */
  const waiting = async () =>
    (await queryRows<{ c: number }>(pgx.admin, sql`select count(*)::int as c from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`))[0]?.c ?? 0; // prettier-ignore
  /** True once that many backends wait; false when `other` finished first. */
  const waits = async (other: Promise<unknown>, backends = 1) => {
    const at = { done: false };
    void other.finally(() => (at.done = true)).catch(() => undefined);
    for (;;) {
      if ((await waiting()) >= backends) return true;
      if (at.done) return false;
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const version = async (id: string) =>
    (await pgx.admin.select().from(actions).where(eq(actions.id, id)))[0]?.policyVersion;

  it("a publish waits for a proposal under way in its org, and for no other org's", async () => {
    await publish(a, ALLOW);
    await publish(b, ALLOW);
    let late: Promise<unknown> = Promise.resolve();
    const r = await withOrg(pgx.app, a.org, async (tx) => {
      const out = await proposeIn(tx, a);
      await publish(b, DENY); // another org's publish goes through at once
      late = publish(a, DENY);
      expect(await waits(late)).toBe(true);
      return out;
    });
    await late;
    expect([r.decision, await version(r.actionId)]).toEqual(["ALLOW", 1]);
    const next = await withOrg(pgx.app, a.org, (tx) => proposeIn(tx, a));
    expect([next.decision, await version(next.actionId)]).toEqual(["DENY", 2]);
  });

  it("a proposal waits for a publish under way, and is decided under the new policy", async () => {
    await publish(a, ALLOW);
    let late: ReturnType<typeof proposeIn> | undefined;
    const v = await withOrg(pgx.app, a.org, async (tx) => {
      const p = await publishIn(tx, a, DENY);
      late = withOrg(pgx.app, a.org, (inner) => proposeIn(inner, a));
      expect(await waits(late)).toBe(true);
      return p.version;
    });
    const r = await late;
    expect([r?.decision, await version(r?.actionId ?? "")]).toEqual(["DENY", v]);
  });

  it("a proposal that comes later does not overtake a publish that waits", async () => {
    await publish(a, ALLOW);
    let late: Promise<unknown> = Promise.resolve();
    let after: ReturnType<typeof proposeIn> | undefined;
    await withOrg(pgx.app, a.org, async (tx) => {
      await proposeIn(tx, a);
      late = publish(a, DENY);
      expect(await waits(late)).toBe(true);
      after = withOrg(pgx.app, a.org, (inner) => proposeIn(inner, a));
      // It waits behind the publish: were it let through, a busy agent could hold a new policy off.
      expect(await waits(after, 2)).toBe(true);
    });
    await late;
    expect((await after)?.decision).toBe("DENY");
  });
});
