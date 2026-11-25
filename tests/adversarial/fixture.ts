import type { CmsReader } from "@levyrail/contracts";
import { decideApproval, openWorkflow, proposeAction, withOrg } from "@levyrail/db";
import { afterEach, beforeEach } from "vitest";
import { T0, tenant } from "../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { freshPostgres } from "../../packages/db/test/pg.js";

export { describePg } from "../../packages/db/test/pg.js";
export const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
export type Side = "A" | "B";
const sides = ["A", "B"] as const;

async function setup() {
  const pg = await freshPostgres();
  try {
    const tenants = await Promise.all(
      sides.map(async (side) => {
        const org = await createOrg(pg.admin, side);
        return withOrg(pg.app, org, (tx) => tenant(tx, side, 4, org));
      }),
    );
    const [a, b] = tenants;
    if (!a || !b) throw new Error("Both tenants are required");
    const tenantsBySide = { A: a, B: b };
    const source = new Map([
      [a.site, "draft A"],
      [b.site, "draft B"],
    ]);
    const cms: CmsReader = {
      readPost: (site, postId) => {
        const content = source.get(site.id);
        if (content === undefined) throw new Error("Unexpected site");
        return Promise.resolve({
          postId,
          status: "draft",
          version: "2026-11-24T12:00:00",
          title: "Draft",
          content,
          link: site.baseUrl,
        });
      },
    };

    const agent = (side: Side) => {
      const t = tenantsBySide[side];
      return { orgId: t.org, agentId: t.agent };
    };
    const user = (side: Side) => {
      const t = tenantsBySide[side];
      return { orgId: t.org, userId: t.user };
    };
    const open = (side: Side, key: string) =>
      withOrg(pg.app, agent(side).orgId, (tx) =>
        openWorkflow(
          tx,
          agent(side),
          { idempotencyKey: key, siteId: tenantsBySide[side].site },
          at(0),
        ),
      );
    const propose = (side: Side, idempotencyKey: string, workflowId: string, content: string) =>
      withOrg(pg.app, agent(side).orgId, (tx) =>
        proposeAction(
          tx,
          cms,
          agent(side),
          { idempotencyKey, workflowId, title: "Title", content, expiresAt: at(600) },
          at(0),
        ),
      );
    const approve = (side: Side, actionId: string, snapshotHash: string) =>
      withOrg(pg.app, user(side).orgId, (tx) =>
        decideApproval(tx, user(side), actionId, { decision: "approve", snapshotHash }, at(0)),
      );
    const prepare = async (side: Side) => {
      const workflow = await open(side, "workflow");
      return propose(side, "proposal", workflow.workflowId, "approved content");
    };
    return {
      pg,
      cms,
      agent,
      user,
      open,
      propose,
      approve,
      prepare,
      source,
      tenants: tenantsBySide,
    };
  } catch (error) {
    await pg.close();
    throw error;
  }
}

export function useFixture() {
  let fixture: Awaited<ReturnType<typeof setup>> | undefined;
  beforeEach(async () => {
    fixture = await setup();
  });
  afterEach(async () => {
    await fixture?.pg.close();
    fixture = undefined;
  });
  return () => {
    if (!fixture) throw new Error("Fixture is unavailable");
    return fixture;
  };
}

/** A fenced attempt can return a domain skip or reject with PostgreSQL lock_not_available. */
export async function refusedDispatch(operation: Promise<{ outcome: string }>): Promise<boolean> {
  try {
    return (await operation).outcome === "skipped";
  } catch (error) {
    for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
      if ("code" in cause && cause.code === "55P03") return true;
    }
    throw error;
  }
}
