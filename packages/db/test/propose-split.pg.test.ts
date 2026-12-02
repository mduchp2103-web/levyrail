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
  KillSwitchActive,
  type ProposedAction,
  actions,
  cmsDrafts,
  cmsSites,
  commitProposal,
  prepareProposal,
  proposeAction,
  readProposalDraft,
  setKillSwitch,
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

    /** The owner changes a row with the table's triggers off (these tables are append-only). */
    const tamper = (table: string, set: ReturnType<typeof sql>, where: ReturnType<typeof sql>) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql.raw(`alter table ${table} disable trigger user`));
        await tx.execute(sql`update ${sql.raw(table)} set ${set} where ${where}`);
        await tx.execute(sql.raw(`alter table ${table} enable trigger user`));
      });
    const events = async (k: K) =>
      Number(
        (
          await queryRows<{ n: string }>(
            pgx.admin,
            sql`select count(*)::text as n from action_events where org_id = ${ten[k].org}::uuid`,
          )
        )[0]?.n,
      );
    // What the read used (site, post, base URL, credential reference) must be what the commit
    // finds: any one changed is `not_found`, and nothing, no action and no event, is written.
    it.each([
      [
        "the credential reference of its site",
        "cms_sites",
        sql`credential_ref = 'WP_OTHER'`,
        "site",
      ],
      ["the base URL of its site", "cms_sites", sql`base_url = 'https://moved.example/'`, "site"],
      ["the post of its draft", "cms_drafts", sql`post_id = '999999'`, "draft"],
      ["its site", "workflows", () => sql`site_id = ${siteA2}::uuid`, "workflow"],
    ] as const)(
      "%s changed between the read and the commit is not found, and nothing is written",
      async (_name, table, change, what) => {
        const cms = new Gate();
        cms.held = true;
        const w = await newWorkflow("A");
        const rowId = what === "site" ? ten.A.site : what === "draft" ? w.draft : w.id;
        const columns =
          what === "site"
            ? "credential_ref, base_url"
            : what === "draft"
              ? "post_id"
              : "site_id::text as site_id";
        const [original] = await queryRows<Record<string, string>>(
          pgx.admin,
          sql`select ${sql.raw(columns)} from ${sql.raw(table)} where id = ${rowId}::uuid`,
        );
        const restore =
          what === "site"
            ? sql`credential_ref = ${original?.credential_ref ?? ""}, base_url = ${original?.base_url ?? ""}`
            : what === "draft"
              ? sql`post_id = ${original?.post_id ?? ""}`
              : sql`site_id = ${original?.site_id ?? ""}::uuid`;
        const where = sql`id = ${rowId}::uuid`;
        const [before, eventsBefore] = [await rows("A"), await events("A")];
        const pending = split("A", w.id, `moved-${what}-${String(++n)}`, cms).catch(
          (e: unknown) => e,
        );
        await cms.until(1);
        await tamper(table, typeof change === "function" ? change() : change, where);
        cms.release();
        const result = await pending;
        await tamper(table, restore, where);
        expect(result).toBeInstanceOf(ActionError);
        expect((result as ActionError).code).toBe("not_found");
        expect([await rows("A"), await events("A")]).toEqual([before, eventsBefore]);
      },
    );

    it("a kill switch turned on during the read refuses the proposal at the commit", async () => {
      const cms = new Gate();
      cms.held = true;
      const w = await newWorkflow("A");
      const before = await rows("A");
      const p = { orgId: ten.A.org, agentId: ten.A.agent };
      const refusing = { ...input(w.id, "switched"), refuseUnderKillSwitch: true };
      const prepared = await withOrg(app, ten.A.org, (tx) => prepareProposal(tx, p, refusing, T0));
      if (prepared.kind !== "ready") throw new Error("expected a new proposal");
      const reading = readProposalDraft(cms, prepared);
      await cms.until(1);
      await setKillSwitch(app, ten.A.org, {
        userId: ten.A.user,
        scope: "org",
        apiKeyId: null,
        state: "on",
        reason: "during the read",
      });
      try {
        cms.release();
        const draft = await reading;
        const result = await withOrg(app, ten.A.org, (tx) =>
          commitProposal(tx, p, refusing, T0, prepared, draft),
        ).catch((e: unknown) => e);
        expect(result).toBeInstanceOf(KillSwitchActive);
        expect(await rows("A")).toBe(before);
      } finally {
        await setKillSwitch(app, ten.A.org, {
          userId: ten.A.user,
          scope: "org",
          apiKeyId: null,
          state: "off",
          reason: "over",
        });
      }
    });

    it("a replay is never refused by a kill switch that came on during the read (review of #602, S1)", async () => {
      // Y has passed prepare (no action yet) and is reading; X, with the same key, commits; then a
      // switch comes on; Y's commit answers with X's action, as a replay does in prepare.
      const slow = new Gate();
      slow.held = true;
      const w = await newWorkflow("A");
      const p = { orgId: ten.A.org, agentId: ten.A.agent };
      const refusing = { ...input(w.id, "overtaken"), refuseUnderKillSwitch: true };
      const preparedY = await withOrg(app, ten.A.org, (tx) => prepareProposal(tx, p, refusing, T0));
      if (preparedY.kind !== "ready") throw new Error("expected a new proposal");
      const readingY = readProposalDraft(slow, preparedY);
      await slow.until(1);
      const x = await split("A", w.id, "overtaken", new Gate());
      expect(x.created).toBe(true);
      await setKillSwitch(app, ten.A.org, {
        userId: ten.A.user,
        scope: "org",
        apiKeyId: null,
        state: "on",
        reason: "after the winner",
      });
      try {
        slow.release();
        const draft = await readingY;
        const y = await withOrg(app, ten.A.org, (tx) =>
          commitProposal(tx, p, refusing, T0, preparedY, draft),
        );
        expect(y).toMatchObject({ actionId: x.actionId, created: false });
      } finally {
        await setKillSwitch(app, ten.A.org, {
          userId: ten.A.user,
          scope: "org",
          apiKeyId: null,
          state: "off",
          reason: "over",
        });
      }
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
