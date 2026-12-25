// REAL POSTGRES: migration 0159 (ADR-037 §2, "withdraw the public links on revoke") under attack.
// connector-account-links.pg.test.ts holds the acceptance cases (counts, the host and provider
// gates, roles, two orgs, a withdrawal between the list and the loop). What it does not do, and
// this file does: several withdrawals at once; a role changed while a withdrawal waits; an owner who
// publishes again; many pages on one account beside pages of another account and another org; and
// the two internal functions, which no runtime role may call (they read the action of any org).
// Every case makes its own tenants A and B.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  connectorAccountPublicLinks,
  findPublicReceiptAction,
  jobs,
  setReceiptPublication,
  verificationResults,
  withOrg,
} from "../src/index.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js"; // prettier-ignore

const HOUR = 3_600_000;
const NOW = Date.now();
const at = (hours: number) => new Date(NOW + hours * HOUR);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describePg(
  "withdrawing the public links of a connector account under attack (0159, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let app: Db;
    let n = 0;
    beforeAll(async () => {
      pgx = await freshPostgres();
      app = pgx.app;
    });
    afterAll(async () => {
      await pgx.close();
    });

    const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
      const k = String(++n);
      return [
        await delegatedTenant(pgx, `AtkA${k}`, 1_000_000n),
        await delegatedTenant(pgx, `AtkB${k}`, 1_000_000n),
      ];
    };
    const account = async (
      t: DelegatedTenant,
      from: Date,
      until: Date | null = null,
      provider = "notion",
    ) => {
      const id = randomUUID();
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id, created_at, revoked_at, revoked_by_user_id)
            values (${id}::uuid, ${t.org}::uuid, ${provider}, 'Account', null, ${`connector/${id}`}, ${t.user}::uuid, ${from.toISOString()}::timestamptz,
                    ${until?.toISOString() ?? null}::timestamptz, ${until === null ? null : t.user}::uuid)`,
        );
      });
      return id;
    };
    /** A delegated Notion action whose one passed connector read names `accountId`, then made public. */
    const page = async (t: DelegatedTenant, accountId: string, readAt: Date = at(0)) => {
      const s = await startDelegated(app, t, t.keys[0], { plan: ["connector_read"], type: "notion.update_page" }); // prettier-ignore
      await reportDelegated(app, s, "succeeded");
      const id = s.action;
      await withOrg(pgx.admin, t.org, async (tx) => {
        const [job] = await tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId: id, runAfter: at(-48) }).returning(); // prettier-ignore
        const [a] = await tx.select().from(actions).where(eq(actions.id, id));
        const [r] = await tx
          .insert(verificationResults)
          .values({
            orgId: t.org,
            actionId: id,
            jobId: job?.id ?? "",
            check: "connector_read",
            result: "pass",
            evidence: { provider: "notion", object_id: `obj-${String(++n)}` },
            checkedAt: readAt,
            connectorAccountId: accountId,
          })
          .returning();
        await tx.insert(actionEvents).values({
          orgId: t.org,
          actionId: id,
          axis: "verification",
          fromStatus: a?.verificationStatus ?? "",
          toStatus: "VERIFIED",
          actorKind: "system",
          source: "verifier",
          data: { results: [r?.id] },
          occurredAt: at(0),
        });
        await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
      });
      return { id, publicId: await publish(t, id) };
    };
    const publish = async (t: DelegatedTenant, actionId: string, user = t.user) =>
    (await withOrg(app, t.org, (tx) => setReceiptPublication(tx, { actionId, userId: user, public: true }))).publicId ?? ""; // prettier-ignore
    const served = async (publicId: string) =>
      (await findPublicReceiptAction(app, publicId)) !== null;
    const links = (t: DelegatedTenant, accountId: string) =>
      withOrg(app, t.org, (tx) => connectorAccountPublicLinks(tx, accountId));
    const withdraw = async (t: DelegatedTenant, user: string, accountId: string) =>
      Number(
        (
          await withOrg(
            app,
            t.org,
            (tx) =>
          queryRows<{ n: number }>(tx, sql`select withdraw_connector_account_links(${user}::uuid, ${accountId}::uuid) as n`), // prettier-ignore
          )
        )[0]?.n,
      );
    const rowsOf = (actionId: string) =>
      queryRows<{ public: boolean }>(
        pgx.admin,
        sql`select public from receipt_publications where action_id = ${actionId}::uuid order by seq`,
      ).then((r) => r.map((x) => x.public));
    const admin = async (t: DelegatedTenant) =>
      (
        await queryRows<{ id: string }>(
          pgx.admin,
          sql`insert into users (id, org_id, display_name, role) values (gen_random_uuid(), ${t.org}::uuid, 'admin', 'admin') returning id`,
        )
      )[0]?.id ?? "";

    it("four withdrawals at once on twelve pages withdraw twelve in all, each page once: one withdrawal row each", async () => {
      const [a, b] = await pair();
      const acct = await account(a, at(-24));
      const mine = [];
      for (let i = 0; i < 12; i += 1) mine.push(await page(a, acct));
      const other = await page(b, await account(b, at(-24)));
      expect(await links(a, acct)).toBe(12);
      const done = await Promise.all([1, 2, 3, 4].map(() => withdraw(a, a.user, acct)));
      expect(done.reduce((x, y) => x + y, 0)).toBe(12);
      for (const p of mine) {
        expect(await rowsOf(p.id), p.id).toEqual([true, false]); // appended once, never twice
        expect(await served(p.publicId)).toBe(false);
      }
      expect(await links(a, acct)).toBe(0);
      expect(await served(other.publicId)).toBe(true); // the other org's page is untouched
      expect(await rowsOf(other.id)).toEqual([true]);
    }, 120_000);

    it("a role changed while a withdrawal waits: the withdrawal reads the new role and writes nothing", async () => {
      const [a] = await pair();
      const acct = await account(a, at(-24));
      const p = await page(a, acct);
      const who = await admin(a);
      expect(await links(a, acct)).toBe(1);
      let demoted!: () => void;
      const hold = new Promise<void>((r) => (demoted = r));
      let updated!: () => void;
      const ready = new Promise<void>((r) => (updated = r));
      const demoting = pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`update users set role = 'viewer' where id = ${who}::uuid`);
        updated();
        await hold; // not committed yet
      });
      await ready;
      let settled = false;
      const attempt = withdraw(a, who, acct);
      const mark = () => {
        settled = true;
      };
      attempt.then(mark, mark);
      await sleep(400);
      expect(settled, "the withdrawal waits for the role it reads").toBe(false);
      demoted();
      await demoting;
      await expectDbError(
        attempt,
        /^receipt publication: only an owner or admin of this org may withdraw/,
      );
      expect(await served(p.publicId)).toBe(true);
      expect(await rowsOf(p.id)).toEqual([true]);
    }, 60_000);

    it("an owner who publishes again after a withdrawal makes a new link, which counts and is withdrawn again", async () => {
      const [a] = await pair();
      const acct = await account(a, at(-24));
      const p = await page(a, acct);
      expect(await withdraw(a, a.user, acct)).toBe(1);
      expect(await served(p.publicId)).toBe(false);
      const again = await publish(a, p.id);
      expect(again).not.toBe("");
      expect(await served(again)).toBe(true);
      expect(await links(a, acct)).toBe(1);
      expect(await withdraw(a, a.user, acct)).toBe(1);
      expect(await served(again)).toBe(false);
      expect(await rowsOf(p.id)).toEqual([true, false, true, false]); // history kept, never edited
    });

    it("forty pages on one account beside forty on another account of the org and forty of another org: exactly the forty go", async () => {
      const [a, b] = await pair();
      const two = await account(a, at(-48), at(-1)); // the old account, revoked an hour ago
      const one = await account(a, at(-1)); // the current one
      const theirs = await account(b, at(-24));
      const mk = (t: DelegatedTenant, acct: string, readAt = at(0)) => Promise.all(Array.from({ length: 5 }, () => page(t, acct, readAt))); // prettier-ignore
      type Page = Awaited<ReturnType<typeof page>>;
      const pages: Record<"one" | "two" | "theirs", Page[]> = { one: [], two: [], theirs: [] }; // prettier-ignore
      for (let round = 0; round < 8; round += 1) {
        pages.one.push(...(await mk(a, one)));
        pages.two.push(...(await mk(a, two, at(-2))));
        pages.theirs.push(...(await mk(b, theirs)));
      }
      expect(await Promise.all([links(a, one), links(a, two), links(b, theirs)])).toEqual([
        40, 40, 40,
      ]);
      expect(await withdraw(a, a.user, one)).toBe(40);
      expect(await Promise.all([links(a, one), links(a, two), links(b, theirs)])).toEqual([
        0, 40, 40,
      ]);
      expect(await Promise.all(pages.two.slice(0, 5).map((p) => served(p.publicId)))).toEqual(Array(5).fill(true)); // prettier-ignore
      expect(await Promise.all(pages.theirs.slice(0, 5).map((p) => served(p.publicId)))).toEqual(Array(5).fill(true)); // prettier-ignore
      expect(await Promise.all(pages.one.slice(0, 5).map((p) => served(p.publicId)))).toEqual(Array(5).fill(false)); // prettier-ignore
    }, 240_000);

    it("the two internal functions are closed to every runtime role; the two public ones open only to the app role and the worker that inherits it", async () => {
      const internal = ["receipt_reading_accounts(uuid)", "connector_account_link_actions(uuid)"];
      const open = ["connector_account_public_links(uuid)", "withdraw_connector_account_links(uuid, uuid)"]; // prettier-ignore
      const roles = await queryRows<{ rolname: string }>(
        pgx.admin,
        sql`select rolname from pg_roles where rolname like 'levyrail\\_%' and not rolsuper and rolname not like 'levyrail\\_test\\_%'`, // prettier-ignore
      );
      expect(roles.map((r) => r.rolname)).toContain("levyrail_app");
      for (const { rolname } of roles) {
        for (const f of internal) {
          const [r] = await queryRows<{ ok: boolean }>(pgx.admin, sql`select has_function_privilege(${rolname}, ${f}, 'execute') as ok`); // prettier-ignore
          expect([rolname, f, r?.ok]).toEqual([rolname, f, false]);
        }
        for (const f of open) {
          const [r] = await queryRows<{ ok: boolean }>(pgx.admin, sql`select has_function_privilege(${rolname}, ${f}, 'execute') as ok`); // prettier-ignore
          // the worker role inherits the app role (0107), so it may call what the app role may
          expect([rolname, f, r?.ok]).toEqual([
            rolname,
            f,
            ["levyrail_app", "levyrail_worker"].includes(rolname),
          ]);
        }
      }
      // and the app role, in a session of org A, cannot read B's action through them
      const [a, b] = await pair();
      const theirs = await page(b, await account(b, at(-24)));
      for (const call of [
      sql`select receipt_reading_accounts(${theirs.id}::uuid)`,
      sql`select connector_account_link_actions(${randomUUID()}::uuid)`,
    ])
      await expectDbError(withOrg(app, a.org, (tx) => queryRows(tx, call)), /permission denied for function/); // prettier-ignore
    }, 120_000);
  },
);
