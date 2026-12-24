// Same world as tests/adversarial/api-fixture.ts (kept unchanged), plus the app itself and the
// parent agency, which the critical route sweep needs.
import { OpenWorkflowResponse, ProposeActionResponse, type CmsReader } from "@levyrail/contracts";
import { actionAgents, createApiKey, people, type ApiKeyScope, type Db } from "@levyrail/db";
import { afterEach, beforeEach, expect } from "vitest";
import { createApp } from "../../apps/api/src/index.js";
import { T0, tenant } from "../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { freshPostgres } from "../../packages/db/test/pg.js";
import { deps as quoteDeps } from "../../packages/quote-service/test/harness.js";
import { at } from "../adversarial/fixture.js";
import { loadTokenKeys } from "../../packages/actions-core/src/index.js";

const pepper = "fixture-pepper".repeat(3);
const writeScopes = ["workflows:write", "actions:write"] as const;
/** One signing key for execution tokens (ADR-007 §2.3), so the delegated routes are live. */
export const tokenKeys = loadTokenKeys({
  LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 7).toString("base64url")}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
});
export const missingId = "0190f5d2-0000-7000-8000-000000000001";
export const json = async (response: Response): Promise<unknown> => response.json();

/** A person for a fixture user (the admin connection): without one the user reads as `viewer`. */
export async function personFor(pg: { admin: Db }, name: string): Promise<string | undefined> {
  const [row] = await pg.admin
    .insert(people)
    .values({ email: `approver-${name.toLowerCase()}@example.com` })
    .returning({ id: people.id });
  return row?.id;
}

async function setup(persons: boolean) {
  const pg = await freshPostgres();
  try {
    // Each approver has a person: a user without one reads as `viewer` (0109, ADR-017 §2.2), and the
    // kill-switch, policy and resolution routes need `admin`.
    const personOf = (name: string) => (persons ? personFor(pg, name) : Promise.resolve(undefined));
    const parent = await tenant(pg.admin, "Parent", 2, undefined, await personOf("parent"));
    const child = await createOrg(pg.admin, "Client A", "seller", parent.org);
    const A = await tenant(pg.admin, "A", 4, child, await personOf("a"));
    const B = await tenant(pg.admin, "B", 4, undefined, await personOf("b"));
    const [secondAgent] = await pg.admin
      .insert(actionAgents)
      .values({ orgId: A.org, name: "second writer" })
      .returning();
    if (!secondAgent) throw new Error("Second agent missing");

    const cmsReader: CmsReader = {
      readPost: (site, postId) =>
        Promise.resolve({
          postId,
          status: "draft",
          version: "2027-03-04T09:00:00",
          title: "Draft",
          content: "Original content",
          link: site.baseUrl,
        }),
    };
    let now = T0;
    const deps = {
      db: pg.app,
      quote: await quoteDeps(pg.app),
      apiKey: { pepper },
      webhookSecrets: { secretsFor: () => Promise.resolve([]) },
      cmsReader,
      tokenKeys,
      now: () => now,
    };
    const app = createApp(deps);
    /** The same app with another time budget per request (#230). */
    const appWith = (timeoutMs: number) => createApp({ ...deps, timeoutMs });
    const key = async (
      org: string,
      scopes: readonly ApiKeyScope[],
      principal: { agentId?: string; userId?: string; sandbox?: boolean } = {},
    ) => (await createApiKey(pg.admin, org, scopes, { pepper, ...principal })).key;
    const agent = (side: typeof A, agentId = side.agent) => key(side.org, writeScopes, { agentId });
    const human = (side: typeof A) => key(side.org, ["approvals:decide"], { userId: side.user });
    const keys = {
      agentA: await agent(A),
      secondAgentA: await agent(A, secondAgent.id),
      agentB: await agent(B),
      humanA: await human(A),
      humanB: await human(B),
      parent: await human(parent),
    };

    const post = (path: string, bearer: string, body: unknown, idempotencyKey?: string) =>
      app.request(path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
          ...(idempotencyKey === undefined ? {} : { "Idempotency-Key": `"${idempotencyKey}"` }),
        },
        body: JSON.stringify(body),
      });
    const open = (bearer: string, siteId: string, idem: string) =>
      post("/v1/workflows", bearer, { site_id: siteId }, idem);
    const proposalBody = (workflowId: string) => ({
      workflow_id: workflowId,
      title: "Proposed title",
      content: "Proposed content",
      expires_at: at(60).toISOString(),
    });
    const propose = (bearer: string, workflowId: string, idem: string) =>
      post("/v1/actions", bearer, proposalBody(workflowId), idem);
    const prepare = async (side: "A" | "B") => {
      const owner = side === "A" ? keys.agentA : keys.agentB;
      const w = await open(owner, side === "A" ? A.site : B.site, "workflow");
      expect(w.status).toBe(201);
      const workflow = OpenWorkflowResponse.parse(await json(w));
      const response = await propose(owner, workflow.workflow_id, "proposal");
      expect(response.status).toBe(201);
      return ProposeActionResponse.parse(await json(response));
    };
    const decide = (bearer: string, id: string, hash: string) =>
      post(`/v1/approvals/${id}/decision`, bearer, { decision: "approve", snapshot_hash: hash });
    const cancel = (bearer: string, id: string) =>
      post(`/v1/actions/${id}/cancel`, bearer, { reason: "Operator cancelled" });
    return {
      pg,
      app,
      appWith,
      A,
      B,
      parentOrg: parent.org,
      parentUser: parent.user,
      keys,
      key,
      post,
      open,
      proposalBody,
      prepare,
      decide,
      cancel,
      setNow: (value: Date) => {
        now = value;
      },
    };
  } catch (error) {
    await pg.close();
    throw error;
  }
}

/**
 * `persons: false` leaves the approvers without a person, as before: a test that erases an org
 * through `erase_account` refuses an org whose user belongs to another person (`refused_shared_account`).
 */
export function useApiFixture(options: { persons?: boolean } = {}) {
  let fixture: Awaited<ReturnType<typeof setup>> | undefined;
  beforeEach(async () => {
    fixture = await setup(options.persons ?? true);
  });
  afterEach(async () => {
    await fixture?.pg.close();
    fixture = undefined;
  });
  return () => {
    if (!fixture) throw new Error("API fixture unavailable");
    return fixture;
  };
}
