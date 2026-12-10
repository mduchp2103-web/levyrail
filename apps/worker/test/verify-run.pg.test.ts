// REAL POSTGRES: the verify job end to end on two tenants and two sites (LEV-003 spec §1.3):
// dispatch through wordpress-fake (HTTP), then rest_readback + public_url through an HTTPS front.
import { startWordPressFake } from "@levyrail/wordpress-fake";
import {
  type ClaimedJob,
  type Db,
  claimJobs,
  decideApproval,
  openWorkflow,
  proposeAction,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runDispatch } from "../src/index.js";
import { runVerify } from "../src/verify/index.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { fakeHttpCms } from "./fake-http.js";
import { startHttpsSite, testLookup } from "./https-site.js";

describePg("verify job (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let fake: Awaited<ReturnType<typeof startWordPressFake>>;
  let front: Awaited<ReturnType<typeof startHttpsSite>>;
  let cms: ReturnType<typeof fakeHttpCms>;
  let n = 0;
  const now = () => new Date(T0.getTime() + 60_000);

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 6, org));
    }
    // Fixture drafts have post ids 100…105 on both sites.
    const posts = [100, 101, 102, 103, 104, 105].map((id) => ({ id }));
    fake = await startWordPressFake({
      sites: [
        { id: "a", username: "tech-a", applicationPassword: "pwa", posts },
        { id: "b", username: "tech-b", applicationPassword: "pwb", posts },
      ],
    });
    front = await startHttpsSite(fake.siteUrl("a").replace(/\/a$/, ""), {
      "a.example": "a",
      "b.example": "b",
    });
    cms = fakeHttpCms(
      fake,
      {
        [ten.A.site]: { siteId: "a", host: "a.example", username: "tech-a", password: "pwa" },
        [ten.B.site]: { siteId: "b", host: "b.example", username: "tech-b", password: "pwb" },
      },
      front.url,
    );
  });
  afterAll(async () => {
    await front.close();
    await fake.close();
    await pgx.close();
  });

  const deps = () => ({
    db: pgx.worker,
    reader: cms,
    now,
    publicCheck: {
      devPrivateHosts: new Set(["a.example", "b.example"]),
      ca: front.ca,
      lookup: testLookup,
      env: { LEVYRAIL_ENV: "development" },
    },
  });

  /** Proposes, approves and dispatches one action of tenant t; returns it and its verify job. */
  async function published(t: Tenant): Promise<{ id: string; verify: ClaimedJob }> {
    const key = `k${String(n++)}`;
    const id = await withOrg(app, t.org, async (tx) => {
      const w = await openWorkflow(
        tx,
        { orgId: t.org, agentId: t.agent },
        { idempotencyKey: key, siteId: t.site },
        T0,
      );
      const p = await proposeAction(
        tx,
        cms,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: key,
          workflowId: w.workflowId,
          title: `Title ${key}`,
          content: `Body ${key}`,
          expiresAt: new Date(T0.getTime() + 3_600_000),
        },
        T0,
      );
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        p.actionId,
        { decision: "approve", snapshotHash: p.snapshotHash },
        T0,
      );
      return p.actionId;
    });
    const [dispatch] = (await claimJobs(app, now(), 60, 50, ["dispatch"])).filter(
      (j) => j.actionId === id,
    );
    if (dispatch === undefined) throw new Error("no dispatch job");
    expect(await runDispatch({ db: app, reader: cms, writer: cms, now }, dispatch)).toBe(
      "published",
    );
    const [verify] = (await claimJobs(app, now(), 60, 50, ["verify"])).filter(
      (j) => j.actionId === id,
    );
    if (verify === undefined) throw new Error("no verify job");
    return { id, verify };
  }
  const state = async (id: string) =>
    (
      await queryRows<{ e: string; v: string }>(
        pgx.admin,
        sql`select execution_status as e, verification_status as v from actions where id = ${id}`,
      )
    )[0];

  it("both checks pass on two sites → VERIFIED with two stored rows cited by the event", async () => {
    for (const t of [ten.A, ten.B]) {
      const writesBefore = fake.writeCount(t === ten.A ? "a" : "b");
      const { id, verify } = await published(t);
      expect(await runVerify(deps(), verify)).toBe("VERIFIED");
      expect(await state(id)).toEqual({ e: "SUCCEEDED", v: "VERIFIED" });
      const rows = await withOrg(app, t.org, (tx) =>
        tx
          .select()
          .from(verificationResults)
          .where(sql`${verificationResults.actionId} = ${id}`),
      );
      expect(rows.map((r) => `${r.check}:${r.result}:${String(r.addressClass)}`).sort()).toEqual([
        "public_url:pass:dev_allowed",
        "rest_readback:pass:null",
      ]);
      const [ev] = await queryRows<{ data: { results: string[] } }>(
        pgx.admin,
        sql`select data from action_events where action_id = ${id} and axis = 'verification'`,
      );
      expect(new Set(ev?.data.results)).toEqual(new Set(rows.map((r) => r.id)));
      expect(fake.writeCount(t === ten.A ? "a" : "b")).toBe(writesBefore + 1); // verifying wrote nothing
    }
  });

  it("query-routed permalink on two sites → VERIFIED; stored evidence has no query", async () => {
    for (const [t, host] of [
      [ten.A, "a.example"],
      [ten.B, "b.example"],
    ] as const) {
      const { id, verify } = await published(t);
      // The CMS reports a "plain" permalink (?p=) with an extra sensitive parameter.
      const reader = {
        readPost: async (site: Parameters<typeof cms.readPost>[0], postId: string) => {
          const post = await cms.readPost(site, postId);
          const q = `/?p=${postId}&t=${encodeURIComponent(post.title)}&preview_token=s3cret`;
          return { ...post, link: front.url(host, q) };
        },
      };
      expect(await runVerify({ ...deps(), reader }, verify)).toBe("VERIFIED");
      const rows = await queryRows<{ e: unknown }>(
        pgx.admin,
        sql`select evidence as e from verification_results where action_id = ${id}`,
      );
      expect(rows).toHaveLength(2);
      const stored = JSON.stringify(rows);
      for (const secret of ["s3cret", "p=", "?"]) expect(stored).not.toContain(secret);
    }
  });

  it("public page without the marker → verification UNKNOWN, execution stays SUCCEEDED", async () => {
    const { id, verify } = await published(ten.A);
    fake.setPublicMode("a", "missing-marker");
    try {
      expect(await runVerify(deps(), verify)).toBe("UNKNOWN");
    } finally {
      fake.setPublicMode("a", "normal");
    }
    expect(await state(id)).toEqual({ e: "SUCCEEDED", v: "UNKNOWN" });
  });

  it("content changed after publish (proven by the read-back) → FAILED; tenant A cannot see B's rows", async () => {
    const { id, verify } = await published(ten.B);
    const postId =
      (
        await queryRows<{ p: string }>(
          pgx.admin,
          sql`select post_id as p from actions where id = ${id}`,
        )
      )[0]?.p ?? "";
    await cms.publishPost(
      { id: ten.B.site, baseUrl: "https://b.example", credentialRef: "x" },
      { postId, title: "Edited", content: "Edited" },
    );
    expect(await runVerify(deps(), verify)).toBe("FAILED");
    expect(await state(id)).toEqual({ e: "SUCCEEDED", v: "FAILED" });
    const seenByA = await withOrg(app, ten.A.org, (tx) =>
      tx
        .select()
        .from(verificationResults)
        .where(sql`${verificationResults.actionId} = ${id}`),
    );
    expect(seenByA).toEqual([]);
  });

  it("a verify job whose lease was taken over writes nothing", async () => {
    const { id, verify } = await published(ten.A);
    const late = () => new Date(T0.getTime() + 10 * 60_000);
    await claimJobs(app, late(), 60, 50, ["verify"]); // another worker re-claims after the lease
    expect(await runVerify({ ...deps(), now: late }, verify)).toBe("claim_lost");
    expect(await state(id)).toEqual({ e: "SUCCEEDED", v: "NOT_CHECKED" });
  });
});
