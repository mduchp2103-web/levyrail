// C4, risk (3) of the review of #602 (#323, docs/lev-008/spec-propose-cms-read.md): `POST /v1/actions`
// reads the customer's CMS between two short transactions, so a site that hangs holds no connection
// of the pool every tenant shares. The API harness is PGlite (one connection, no pool); this file
// runs the route on real PostgreSQL with an application pool of TWO connections and THREE hanging
// reads of tenant A on two sites. Tenant B must still be answered, and while A's reads hang no
// application session may sit idle in a transaction. With the read inside a transaction (the shape
// before #602) the two pooled connections are held by A's first two reads, the third never starts
// and this file is red (checked by mutation; with a pool of four the in-transaction check is red).
import { ProposeActionResponse, OpenWorkflowResponse, type CmsReader } from "@levyrail/contracts";
import { actions, cmsDrafts, cmsSites, createApiKey } from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/index.js";
import { T0, tenant } from "../../packages/db/test/action-fixtures.js";
import { freshPostgres, queryRows, type FreshPostgres } from "../../packages/db/test/pg.js";
import * as schema from "../../packages/db/src/schema.js";
import { describePg } from "../adversarial/fixture.js";

const pepper = "fixture-pepper".repeat(3);
const POOL = 2;
/** How long the test waits for the reads to start; the pool's own wait limit stays below it. */
const START_WAIT_MS = 5000;
const POOL_WAIT_MS = START_WAIT_MS - 1000;

let base: FreshPostgres | undefined;
let small: pg.Pool | undefined;
/** Releases of the hanging reads; also called after a failure, so the pool can close. */
const waiting: Array<() => void> = [];
/** Requests still in flight; awaited after a failure before the pool closes. */
const inFlight: Array<Promise<Response>> = [];
beforeEach(async () => {
  base = await freshPostgres();
  const { connectionString } = base.adminPool.options;
  small = new pg.Pool({ connectionString, max: POOL, connectionTimeoutMillis: POOL_WAIT_MS });
  small.on("error", () => undefined);
  small.on("connect", (client) => {
    void client.query("set role levyrail_app");
  });
});
afterEach(async () => {
  for (const release of waiting.splice(0)) release();
  await Promise.allSettled(inFlight.splice(0));
  await small?.end();
  await base?.close();
  small = base = undefined;
});

describePg("a hanging CMS read under a small pool (real PostgreSQL)", () => {
  it("holds no pooled connection: tenant B is answered while three reads of A hang", async () => {
    if (!base || !small) throw new Error("fixture unavailable");
    const admin = base.admin;
    const A = await tenant(admin, "A", 2);
    const B = await tenant(admin, "B", 1);
    // A's second site, with one draft: two tenants, three sites (hard rule 16).
    const [site2] = await admin
      .insert(cmsSites)
      .values({
        orgId: A.org,
        kind: "wordpress",
        baseUrl: "https://a2.example",
        credentialRef: "WP_DEMO",
      })
      .returning();
    if (!site2) throw new Error("second site missing");
    await admin.insert(cmsDrafts).values({ orgId: A.org, siteId: site2.id, postId: "200" });

    const aSites = new Set([A.site, site2.id]);
    const cmsReader: CmsReader = {
      readPost: async (site, postId) => {
        if (aSites.has(site.id)) await new Promise<void>((resolve) => waiting.push(resolve));
        return {
          postId,
          status: "draft",
          version: "2027-03-04T09:00:00",
          title: "Draft",
          content: "Original content",
          link: site.baseUrl,
        };
      },
    };
    const app = createApp({
      db: drizzle(small, { schema }),
      apiKey: { pepper },
      logger: { error: () => undefined },
      now: () => T0,
      cmsReader,
    });
    const writes = ["workflows:write", "actions:write"] as const;
    const keyA = (await createApiKey(admin, A.org, writes, { pepper, agentId: A.agent })).key;
    const keyB = (await createApiKey(admin, B.org, writes, { pepper, agentId: B.agent })).key;
    const post = (bearer: string, path: string, body: unknown, idem: string) =>
      app.request(path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `"${idem}"`,
        },
        body: JSON.stringify(body),
      });
    const open = async (bearer: string, siteId: string, idem: string) => {
      const r = await post(bearer, "/v1/workflows", { site_id: siteId }, idem);
      expect(r.status).toBe(201);
      return OpenWorkflowResponse.parse(await r.json()).workflow_id;
    };
    const propose = (bearer: string, workflowId: string, idem: string) =>
      post(
        bearer,
        "/v1/actions",
        {
          workflow_id: workflowId,
          title: "Proposed title",
          content: idem,
          expires_at: new Date(T0.getTime() + 3_600_000).toISOString(),
        },
        idem,
      );

    // Workflows first (they need the database, not the CMS): two on A's first site, one on its second.
    const wA = [
      await open(keyA, A.site, "wa0"),
      await open(keyA, A.site, "wa1"),
      await open(keyA, site2.id, "wa2"),
    ];
    const wB = await open(keyB, B.site, "wb");

    // Three of A's proposals hang in the CMS read: one more than the pool has connections.
    // Promise.resolve: `app.request` is typed `Response | Promise<Response>`.
    const hanging = wA.map((w, i) => Promise.resolve(propose(keyA, w, `pa${i}`)));
    inFlight.push(...hanging);
    for (let i = 0; i < START_WAIT_MS / 10 && waiting.length < wA.length; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(waiting.length).toBe(wA.length);

    // While they hang, no application session is in a transaction (none holds a lock or a slot).
    const inTx = await queryRows<{ n: number }>(
      admin,
      sql`select count(*)::int as n from pg_stat_activity
          where datname = current_database() and usename = current_user
            and pid <> pg_backend_pid() and state like 'idle in transaction%'`,
    );
    expect(inTx[0]?.n).toBe(0);

    // Tenant B, on its own site, is answered within the pool's wait limit.
    const b = await propose(keyB, wB, "pb");
    expect(b.status).toBe(201);
    expect(ProposeActionResponse.parse(await b.json()).site_id).toBe(B.site);

    // A's sites answer; each of A's proposals is made once, on its own site.
    for (const release of waiting.splice(0)) release();
    const done = await Promise.all(hanging);
    expect(done.map((r) => r.status)).toEqual([201, 201, 201]);
    const sites = await Promise.all(
      done.map(async (r) => ProposeActionResponse.parse(await r.json()).site_id),
    );
    expect(sites).toEqual([A.site, A.site, site2.id]);
    const count = async (org: string) =>
      (await admin.select().from(actions).where(eq(actions.orgId, org))).length;
    expect([await count(A.org), await count(B.org)]).toEqual([3, 1]);
  });
});
