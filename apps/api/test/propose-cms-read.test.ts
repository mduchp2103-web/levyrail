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
});
