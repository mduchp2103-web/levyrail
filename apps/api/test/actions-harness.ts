// Fixture for the action routes: orgs A and B (two sites in total, one per org plus a second
// site in A), two agents in A, a human approver per org, and an agency org P whose child is A.
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import {
  type ApiKeyScope,
  type Db,
  actionAgents,
  cmsDrafts,
  cmsSites,
  createApiKey,
  people,
  users,
} from "@levyrail/db";
import { createApp } from "../src/index.js";
import { freshPglite, first } from "../../../packages/db/test/pglite.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";

export const PEPPER = "p".repeat(40);
export const T0 = new Date("2027-03-04T10:00:00Z");
export const HOUR = 3_600_000;

/** Drafts by post id; a test may change one to simulate an edit. Anything else is a fresh draft. */
export class FakeCms implements CmsReader {
  readonly posts = new Map<string, CmsPost>();
  fail = false;
  readPost(_site: { id: string }, postId: string): Promise<CmsPost> {
    if (this.fail) return Promise.reject(new Error("CMS down"));
    return Promise.resolve(
      this.posts.get(postId) ?? {
        postId,
        status: "draft",
        version: "2027-03-04T09:00:00",
        title: "",
        content: "",
        link: `https://site.example/?p=${postId}`,
      },
    );
  }
}

interface Org {
  org: string;
  agent: string;
  agent2: string;
  user: string;
  sites: [string, string];
}

async function org(db: Db, name: string, parent: string | null = null): Promise<Org> {
  const o = await createOrg(db, name, "seller", parent);
  const agent = first(await db.insert(actionAgents).values({ orgId: o, name: "a1" }).returning());
  const agent2 = first(await db.insert(actionAgents).values({ orgId: o, name: "a2" }).returning());
  // A user with a person: a user without one reads as `viewer` (0109), the least role.
  const person = first(
    await db
      .insert(people)
      .values({ email: `approver-${name.toLowerCase()}-${o.slice(0, 8)}@example.com` })
      .returning(),
  );
  const user = first(
    await db
      .insert(users)
      .values({ orgId: o, displayName: `Approver ${name}`, personId: person.id })
      .returning(),
  );
  const sites: string[] = [];
  for (const n of [1, 2]) {
    const site = first(
      await db
        .insert(cmsSites)
        .values({
          orgId: o,
          kind: "wordpress",
          baseUrl: `https://${name.toLowerCase()}${n}.example`,
          credentialRef: `WP_${name}_${n}`,
        })
        .returning(),
    ).id;
    for (let i = 0; i < 3; i++)
      await db.insert(cmsDrafts).values({ orgId: o, siteId: site, postId: String(100 + i) });
    sites.push(site);
  }
  return {
    org: o,
    agent: agent.id,
    agent2: agent2.id,
    user: user.id,
    sites: [first(sites.slice(0, 1)), first(sites.slice(1, 2))],
  };
}

export async function setupActions() {
  const { client, db } = await freshPglite();
  const P = await org(db, "P");
  const A = await org(db, "A", P.org);
  const B = await org(db, "B");
  const cms = new FakeCms();
  let now = T0;
  const app = createApp({
    db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    cmsReader: cms,
    now: () => now,
  });
  const key = async (
    o: string,
    scopes: ApiKeyScope[],
    principal: { agentId?: string; userId?: string } = {},
  ) => (await createApiKey(db, o, scopes, { pepper: PEPPER, ...principal })).key;
  const agentKey = (t: Org, agentId = t.agent) =>
    key(t.org, ["workflows:write", "actions:write", "actions:read", "receipts:read"], { agentId });
  const humanKey = (t: Org) =>
    key(t.org, ["approvals:decide", "actions:read", "receipts:read"], { userId: t.user });
  return {
    client,
    db,
    app,
    cms,
    P,
    A,
    B,
    key,
    agentKey,
    humanKey,
    setNow: (d: Date) => {
      now = d;
    },
  };
}

export const call = (
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  key: string,
  body?: unknown,
  idem?: string,
) =>
  app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(idem !== undefined ? { "Idempotency-Key": `"${idem}"` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
