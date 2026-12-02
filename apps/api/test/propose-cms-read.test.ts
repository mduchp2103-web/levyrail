// #323, docs/lev-008/spec-propose-cms-read.md: `POST /v1/actions` reads the customer's CMS between
// two short transactions, never inside one. PGlite has one connection, so a read made while the
// route's transaction is open cannot use it: a reader that needs the database from inside its own
// call would wait for ever (here: for a second) in the old shape and answers at once in the new.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

describe("the CMS read of a proposal", () => {
  it("is made with no transaction open", async () => {
    let reads = 0;
    const app = createApp({
      db: t.db,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
      now: () => T0,
      cmsReader: {
        readPost: async (site, postId) => {
          reads++;
          // Needs the one connection: waits for the route's transaction if it holds it.
          await Promise.race([
            t.client.query("select 1"),
            new Promise((_, reject) =>
              setTimeout(() => {
                reject(new Error("the read ran inside a transaction"));
              }, 1500),
            ),
          ]);
          return t.cms.readPost(site, postId);
        },
      },
    });
    const key = await t.agentKey(t.A);
    const w = (await (
      await call(app, "POST", "/v1/workflows", key, { site_id: t.A.sites[0] }, "w1")
    ).json()) as { workflow_id: string };
    const body = {
      workflow_id: w.workflow_id,
      title: "Title",
      content: "Body",
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    };
    const first = await call(app, "POST", "/v1/actions", key, body, "p1");
    expect(first.status).toBe(201);
    expect(reads).toBe(1);
    // A replay answers from the stored action and never calls the CMS.
    const again = await call(app, "POST", "/v1/actions", key, body, "p1");
    expect(again.status).toBe(200);
    expect(reads).toBe(1);
  });

  // Review of #602 (B1, hard rule 16): two tenants, two sites. Tenant A's reads hang, on both of
  // its sites; tenant B proposes meanwhile and is answered; A's finish when its sites answer.
  it("tenant B is answered while tenant A's reads hang, on two sites", async () => {
    const waiting: Array<() => void> = [];
    let started = 0;
    const app = createApp({
      db: t.db,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
      now: () => T0,
      cmsReader: {
        readPost: async (site, postId) => {
          // Tenant A's sites hang until released; tenant B's site answers at once.
          if (t.A.sites.includes(site.id)) {
            started++;
            await new Promise<void>((resolve) => waiting.push(resolve));
          }
          return t.cms.readPost(site, postId);
        },
      },
    });
    const propose = async (o: typeof t.A, siteIndex: number, key: string) => {
      const agent = await t.agentKey(o);
      const w = (await (
        await call(app, "POST", "/v1/workflows", agent, { site_id: o.sites[siteIndex] }, `w-${key}`)
      ).json()) as { workflow_id: string };
      return call(
        app,
        "POST",
        "/v1/actions",
        agent,
        {
          workflow_id: w.workflow_id,
          title: "Title",
          content: key,
          expires_at: new Date(T0.getTime() + HOUR).toISOString(),
        },
        key,
      );
    };
    const hanging = [propose(t.A, 0, "a-site0"), propose(t.A, 1, "a-site1")];
    for (let i = 0; i < 300 && started < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(started).toBe(2);
    // B (its own site, its own key) is answered while both of A's reads are still in flight.
    const b = await propose(t.B, 0, "b-free");
    expect(b.status).toBe(201);
    expect(((await b.json()) as { site_id: string }).site_id).toBe(t.B.sites[0]);
    for (const release of waiting.splice(0)) release();
    const done = await Promise.all(hanging);
    expect(done.map((r) => r.status)).toEqual([201, 201]);
    const sites = await Promise.all(
      done.map(async (r) => ((await r.json()) as { site_id: string }).site_id),
    );
    expect(sites).toEqual([t.A.sites[0], t.A.sites[1]]);
  });
});
