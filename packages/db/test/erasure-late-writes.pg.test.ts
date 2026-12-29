// REAL POSTGRES. F16-4 (ADR-010 §2.8 point 2): what a request that was already running writes about a
// person or their account does not outlive the account's erasure. Each write is tried twice: after the
// erasure, and in a transaction that is open when the erasure starts. Two accounts; the other one's writes go on.
import { randomUUID } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Db, confirmChatIdentity, setReportBranding, startChatLink, startEmailCheck, withOrg, writeNotificationSettings } from "../src/index.js"; // prettier-ignore
import { hex } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

interface Account {
  readonly org: string;
  readonly user: string;
  readonly person: string;
  readonly identity: string;
}

describePg("writes that are late for an erasure (F16-4, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A locked account of one person, with a verified address and a chat that waits for its confirmation. */
  const account = async (): Promise<Account> => {
    const word = `late-${String(++n)}`;
    const org = await createOrg(pgx.admin, word);
    const [user, person, identity] = [randomUUID(), randomUUID(), randomUUID()];
    const run = (q: SQL) => pgx.admin.execute(q);
    await run(
      sql`insert into people (id, email) values (${person}::uuid, ${`${word}@example.test`})`,
    );
    await run(sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, 'Owner', ${person}::uuid)`); // prettier-ignore
    await run(sql`insert into email_checks (id, org_id, user_id, email, token_hash, created_at, expires_at, used_at)
      values (gen_random_uuid(), ${org}::uuid, ${user}::uuid, 'alerts@example.test', ${hex(`${word}:v`)}, now(), now() + interval '1 hour', now())`); // prettier-ignore
    await run(sql`insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
      values (${identity}::uuid, ${org}::uuid, ${user}::uuid, 'telegram', ${word}, ${word}, '@owner', 'pending', now())`); // prettier-ignore
    await run(sql`select * from set_account_lock(${org}::uuid, 'on', 'ops', 'erasure')`);
    return { org, user, person, identity };
  };
  const erase = (a: Account) =>
    pgx.admin.execute(
      sql`select * from erase_account(${a.person}::uuid, 'operator one', 'customer request', false)`,
    );

  /** A write, and the table whose rows of the org hold what it wrote. */
  const WRITES: Record<string, { table: string; run: (tx: Db, a: Account) => Promise<unknown> }> = {
    "an address to verify": {
      table: "email_checks",
      run: (tx, a) => startEmailCheck(tx, { userId: a.user, email: "new@example.test", tokenHash: hex(`${a.org}:e`), ttlSeconds: 600 }), // prettier-ignore
    },
    "a chat link code": {
      table: "chat_link_codes",
      run: (tx, a) => startChatLink(tx, { userId: a.user, provider: "telegram", codeHmac: hex(`${a.org}:c`), ttlSeconds: 600 }), // prettier-ignore
    },
    "a notification destination": {
      table: "notification_destinations",
      run: (tx, a) =>
        writeNotificationSettings(tx, {
          userId: a.user,
          chatEnabled: true,
          chatCeiling: null,
          destinations: [{ channel: "email", destination: "alerts@example.test", events: ["kill_switch_on"], enabled: true }], // prettier-ignore
        }),
    },
    "the report branding": {
      table: "report_branding",
      run: (tx, a) => setReportBranding(tx, { userId: a.user, displayName: "An agency", logoUrl: null, accentColor: null, footerText: "Write to new@example.test" }), // prettier-ignore
    },
    "a Slack installation": {
      table: "slack_installation_secrets",
      run: (tx, a) =>
        tx.execute(sql`select install_slack_workspace(${a.user}::uuid, gen_random_uuid(), ${`T${a.org.slice(0, 8).toUpperCase()}`},
          'key-1', decode(repeat('01', 12), 'hex'), decode(repeat('02', 48), 'hex'))`), // prettier-ignore
    },
    "the mail that says a chat is linked": {
      table: "chat_deliveries",
      run: (tx, a) => confirmChatIdentity(tx, { userId: a.user, identityId: a.identity }),
    },
  };
  const rows = async (table: string, a: Account) =>
    (await queryRows<{ n: number }>(pgx.admin, sql`select count(*)::int as n from ${sql.identifier(table)} where org_id = ${a.org}::uuid`))[0]?.n; // prettier-ignore

  for (const [name, w] of Object.entries(WRITES)) {
    describe(name, () => {
      it("is not stored after the erasure; the other account's is", async () => {
        const [a, b] = [await account(), await account()];
        await erase(a);
        const late = withOrg(pgx.app, a.org, (tx) => w.run(tx, a));
        if (w.table === "chat_deliveries") expect(await late).toBe("not_found");
        // its address is no longer a verified one, which is answered first
        else if (w.table === "notification_destinations")
          expect(await late).toBe("invalid_destination");
        else await expectDbError(late, /content_erased/);
        expect(await rows(w.table, a)).toBe(0);
        const before = (await rows(w.table, b)) ?? 0;
        await withOrg(pgx.app, b.org, (tx) => w.run(tx, b));
        expect(await rows(w.table, b)).toBe(before + 1);
      });

      it("is removed when its transaction was open as the erasure started", async () => {
        const a = await account();
        let erased: Promise<unknown> = Promise.resolve();
        await withOrg(pgx.app, a.org, async (tx) => {
          await w.run(tx, a);
          erased = erase(a);
          erased.catch(() => undefined);
          await new Promise((r) => setTimeout(r, 400)); // the erasure runs, or waits for this one
        });
        await erased;
        expect(await rows(w.table, a)).toBe(0);
      });
    });
  }

  // A connect flow is started by several functions, each with a session of its own: the row itself, as the owner.
  it("a started connection is refused after the erasure, and removed when it was open; a sign-in flow has no org", async () => {
    const start = (tx: Db, a: Account | null) =>
      tx.execute(sql`insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at, org_id, user_id, session_id, host)
        select gen_random_uuid(), ${a ? "connect" : "login"}, ${a ? "shopify" : "github"}, ${hex(String(++n))}, ${hex("ip")}, now(), now() + interval '10 minutes',
               ${a?.org ?? null}::uuid, ${a?.user ?? null}::uuid,
               (select id from sessions where user_id = ${a?.user ?? null}::uuid), ${a ? "shop.myshopify.com" : null}`); // prettier-ignore
    const signIn = (a: Account) =>
      pgx.admin.execute(sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
        values (gen_random_uuid(), ${a.org}::uuid, ${a.user}::uuid, ${a.person}::uuid, ${hex(`${a.org}:s`)}, ${hex("ip")}, now(), now() + interval '1 hour')`); // prettier-ignore
    const [a, b] = [await account(), await account()];
    await Promise.all([signIn(a), signIn(b)]);
    let erased: Promise<unknown> = Promise.resolve();
    await pgx.admin.transaction(async (tx) => {
      await start(tx, a);
      erased = erase(a);
      erased.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 400));
    });
    await erased;
    expect(await rows("oauth_flows", a)).toBe(0);
    await expectDbError(start(pgx.admin, a), /content_erased/);
    await start(pgx.admin, b);
    expect(await rows("oauth_flows", b)).toBe(1);
    await start(pgx.admin, null);
  });

  it("a save of the settings without a destination is refused too", async () => {
    const a = await account();
    await erase(a);
    await expectDbError(
      withOrg(pgx.app, a.org, (tx) => writeNotificationSettings(tx, { userId: a.user, chatEnabled: true, chatCeiling: null, destinations: [] })), // prettier-ignore
      /content_erased/,
    );
  });
});
