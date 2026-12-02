// REAL POSTGRES: #323, docs/lev-008/spec-propose-cms-read.md. The CMS read of a managed proposal
// is made between two short transactions, never inside one: prepare (replay, kill switch, input
// checks, workflow and site) → read the draft (no transaction) → commit (replay again, the
// workflow and site again, policy, quota, insert). Tenants A and B, two sites for A.
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ActionError,
  type Db,
  type ProposedAction,
  actions,
  cmsDrafts,
  cmsSites,
  commitProposal,
  prepareProposal,
  proposeAction,
  readProposalDraft,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

/** A reader that answers when told to, and counts its calls. */
class Gate implements CmsReader {
  calls = 0;
  private waiting: Array<() => void> = [];
  held = false;
  readPost(_site: { id: string }, postId: string): Promise<CmsPost> {
    this.calls++;
    const post: CmsPost = {
      postId,
      status: "draft",
      version: "2027-03-04T09:00:00",
      title: "",
      content: "",
      link: `https://site.example/?p=${postId}`,
    };
    if (!this.held) return Promise.resolve(post);
    return new Promise((resolve) => {
      this.waiting.push(() => {
        resolve(post);
      });
    });
  }
  release(): void {
    this.held = false;
    for (const w of this.waiting.splice(0)) w();
  }
  /** Resolves when `n` reads are waiting. */
  async until(n: number): Promise<void> {
    for (let i = 0; i < 200 && this.waiting.length < n; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(this.waiting.length).toBeGreaterThanOrEqual(n);
  }
}

describePg(
  "a managed proposal reads the CMS between two short transactions (#323, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let app: Db;
    const ten = {} as Record<"A" | "B", Tenant>;
    let siteA2 = "";
    let n = 0;

    beforeAll(async () => {
      pgx = await freshPostgres();
      app = pgx.app;
      for (const k of ["A", "B"] as const) {
        const org = await createOrg(pgx.admin, k);
        ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 30, org));
      }
      siteA2 = await withOrg(app, ten.A.org, async (tx) => {
        const [s] = await tx
          .insert(cmsSites)
          .values({
            orgId: ten.A.org,
            kind: "wordpress",
            baseUrl: "https://second.example/blog",
            credentialRef: "WP_DEMO",
          })
          .returning();
        for (let i = 0; i < 4; i++)
          await tx
            .insert(cmsDrafts)
            .values({ orgId: ten.A.org, siteId: s?.id ?? "", postId: String(900 + i) });
        return s?.id ?? "";
      });
    });
    afterAll(async () => {
      await pgx.close();
    });

    type K = "A" | "B";
    const newWorkflow = (k: K) =>
      withOrg(app, ten[k].org, (tx) => workflow(tx, ten[k], `w${String(++n)}`));
    const input = (workflowId: string, key: string) => ({
      idempotencyKey: key,
      workflowId,
      title: "Title",
      content: "Body",
      expiresAt: new Date(T0.getTime() + 3_600_000),
    });
    /** The route's way: prepare, read outside any transaction, commit. */
    const split = async (
      k: K,
      workflowId: string,
      key: string,
      cms: CmsReader,
    ): Promise<ProposedAction> => {
      const p = { orgId: ten[k].org, agentId: ten[k].agent };
      const prepared = await withOrg(app, ten[k].org, (tx) =>
        prepareProposal(tx, p, input(workflowId, key), T0),
      );
      if (prepared.kind === "replay") return prepared.proposed;
      const draft = await readProposalDraft(cms, prepared);
      return withOrg(app, ten[k].org, (tx) =>
        commitProposal(tx, p, input(workflowId, key), T0, prepared, draft),
      );
    };
    /** Connections of this database that sit in a transaction doing nothing (a read in flight). */
    const idleInTransaction = async () =>
      Number(
        (
          await queryRows<{ n: string }>(
            pgx.admin,
            sql`select count(*)::text as n from pg_stat_activity
              where datname = current_database() and state like 'idle in transaction%'`,
          )
        )[0]?.n,
      );
    const rows = async (k: K) =>
      (await pgx.admin.select().from(actions).where(eq(actions.orgId, ten[k].org))).length;

    it("a reader that hangs holds no connection and no transaction", async () => {
      const cms = new Gate();
      cms.held = true;
      const w = await newWorkflow("A");
      const pending = split("A", w.id, "hang", cms);
      await cms.until(1);
      expect(await idleInTransaction()).toBe(0);
      cms.release();
      expect((await pending).created).toBe(true);
    });

    it("tenant B proposes while tenant A's reads hang, and A's finish when the site answers", async () => {
      const cms = new Gate();
      cms.held = true;
      const hanging = [];
      for (const site of [0, 1]) {
        const w =
          site === 0
            ? await newWorkflow("A")
            : await withOrg(app, ten.A.org, (tx) =>
                workflow(tx, { ...ten.A, site: siteA2 }, `ws${String(++n)}`),
              );
        hanging.push(split("A", w.id, `a-hang-${String(site)}`, cms));
      }
      await cms.until(2);
      const open = new Gate();
      const b = await newWorkflow("B");
      expect((await split("B", b.id, "b-free", open)).created).toBe(true);
      expect(await idleInTransaction()).toBe(0);
      cms.release();
      expect((await Promise.all(hanging)).map((r) => r.created)).toEqual([true, true]);
    });

    it("a replay never calls the CMS, and a raced replay answers with the action that won", async () => {
      const cms = new Gate();
      const w = await newWorkflow("A");
      const first = await split("A", w.id, "same", cms);
      expect([first.created, cms.calls]).toEqual([true, 1]);
      expect(await split("A", w.id, "same", cms)).toMatchObject({
        actionId: first.actionId,
        created: false,
      });
      expect(cms.calls).toBe(1);
      // Two requests with one key, both past prepare before either commits.
      const raced = new Gate();
      raced.held = true;
      const w2 = await newWorkflow("A");
      const before = await rows("A");
      const both = [split("A", w2.id, "raced", raced), split("A", w2.id, "raced", raced)];
      await raced.until(2);
      raced.release();
      const [x, y] = await Promise.all(both);
      expect(x?.actionId).toBe(y?.actionId);
      expect([x?.created, y?.created].sort()).toEqual([false, true]);
      expect(await rows("A")).toBe(before + 1);
    });

    it("a workflow's site changed between the read and the commit is not found, and nothing is written", async () => {
      const cms = new Gate();
      cms.held = true;
      const w = await newWorkflow("A");
      const before = await rows("A");
      const pending = split("A", w.id, "moved", cms).catch((e: unknown) => e);
      await cms.until(1);
      // Sites are append-only; only the owner, with the table's triggers off, can change one.
      const tamper = (ref: string) =>
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`alter table cms_sites disable trigger user`);
          await tx.execute(
            sql`update cms_sites set credential_ref = ${ref} where id = ${ten.A.site}::uuid`,
          );
          await tx.execute(sql`alter table cms_sites enable trigger user`);
        });
      await tamper("WP_OTHER");
      cms.release();
      const result = await pending;
      expect(result).toBeInstanceOf(ActionError);
      expect((result as ActionError).code).toBe("not_found");
      expect(await rows("A")).toBe(before);
      await tamper("WP_DEMO");
    });

    it("proposeAction, in one transaction, decides exactly as the three steps do", async () => {
      const cms = new Gate();
      const w1 = await newWorkflow("B");
      const w2 = await newWorkflow("B");
      const viaSteps = await split("B", w1.id, "steps", cms);
      const whole = await withOrg(app, ten.B.org, (tx) =>
        proposeAction(
          tx,
          cms,
          { orgId: ten.B.org, agentId: ten.B.agent },
          input(w2.id, "whole"),
          T0,
        ),
      );
      expect([viaSteps.created, viaSteps.decision]).toEqual([whole.created, whole.decision]);
    });
  },
);
