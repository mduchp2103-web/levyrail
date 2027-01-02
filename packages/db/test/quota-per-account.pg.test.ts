// REAL POSTGRES: the free daily numbers are counted per account (ADR-005 §2.10, §12 item 10).
// Two accounts with two clients each. The clients of one account share its number, at the limit
// and in parallel; the other account is not touched, and each reads its own account's counts only.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  VerificationQuotaExceeded,
  accountUsageToday,
  createVerification,
  takeActionQuota,
  uuidv7,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { H, type Org, verificationWorld } from "./verification-fixtures.js";

interface Account {
  id: string;
  clients: [Org, Org];
}

describePg("the free daily numbers per account (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let one: Account;
  let two: Account;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Qa");
  });
  afterAll(async () => {
    await pgx.close();
  });
  const account = async (): Promise<Account> => {
    const id = await createOrg(pgx.admin, `account-${randomUUID().slice(0, 8)}`, "platform");
    const clients = await w.pair();
    for (const c of clients)
      await queryRows(
        pgx.admin,
        sql`update organizations set parent_org_id = ${id}::uuid where id = ${c.org}::uuid`,
      );
    return { id, clients };
  };
  beforeEach(async () => {
    [one, two] = [await account(), await account()];
  });

  const act = (org: string, max: number) => withOrg(pgx.app, org, (tx) => takeActionQuota(tx, max));
  const verify = (o: Org, max: number, session = o.org, key = `k-${randomUUID()}`) =>
    withOrg(pgx.app, session, (tx) =>
      createVerification(tx, {
        id: uuidv7(),
        orgId: o.org,
        agentId: o.agent,
        apiKeyId: o.keys[0],
        userId: null,
        type: "notion.create_page",
        provider: "notion",
        accountId: o.notion,
        objectId: "obj-1",
        since: new Date(Date.now() - 60_000),
        tier: "lite",
        wait: "sync",
        external: null,
        idempotencyKey: key,
        requestSha256: H,
        expectedSha256: H,
        payload: { title: "Launch notes" },
        maxPerDay: max,
      }),
    ).then(
      (r) => (r.replayed ? "replay" : "stored"),
      (e: unknown) => {
        if (e instanceof VerificationQuotaExceeded) return e.refusal;
        throw e;
      },
    );
  const read = async (org: string) => {
    const u = await withOrg(pgx.app, org, (tx) => accountUsageToday(tx));
    return [u.actions, u.verifications];
  };
  const stored = async (a: Account) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from verifications
             where org_id in (${a.clients[0].org}::uuid, ${a.clients[1].org}::uuid)`,
      )
    )[0]?.n;

  it("two clients share their account's actions; another account keeps its own", async () => {
    expect(await act(one.clients[0].org, 2)).toBe(true);
    expect(await act(one.clients[1].org, 2)).toBe(true);
    expect(await act(one.clients[0].org, 2)).toBe(false);
    expect(await act(one.clients[1].org, 2)).toBe(false);
    expect(await act(one.id, 2)).toBe(false); // the account's own session: the same number
    expect(await act(two.clients[0].org, 2)).toBe(true);
    for (const org of [one.id, one.clients[0].org, one.clients[1].org])
      expect(await read(org)).toEqual([2, 0]);
    for (const org of [two.id, two.clients[0].org, two.clients[1].org])
      expect(await read(org)).toEqual([1, 0]);
  });

  it("two clients share their account's verifications, whoever's session creates them; a replay is free", async () => {
    const [a, b] = one.clients;
    const key = `k-${randomUUID()}`;
    expect(await verify(a, 2, a.org, key)).toBe("stored");
    expect(await verify(b, 2, one.id)).toBe("stored"); // in the account's session
    expect(await verify(a, 2)).toBe("quota_exceeded");
    expect(await verify(b, 2)).toBe("quota_exceeded");
    expect(await verify(a, 2, a.org, key)).toBe("replay");
    expect(await verify(two.clients[1], 2)).toBe("stored");
    expect([await stored(one), await stored(two)]).toEqual([2, 1]);
    expect(await read(b.org)).toEqual([0, 2]);
    expect(await read(two.clients[0].org)).toEqual([0, 1]);
  });

  it("at the limit in parallel: each account gets exactly its number of actions", async () => {
    for (const a of [one, two])
      for (const c of a.clients)
        for (let i = 0; i < 2; i++) expect(await act(c.org, 10)).toBe(true);
    const orgs = [...one.clients, ...two.clients].map((c) => c.org);
    const got = await Promise.all(
      Array.from({ length: 48 }, (_, i) => {
        const org = orgs[i % 4] as string;
        return act(org, 10).then((ok) => ({ org, ok }));
      }),
    );
    for (const a of [one, two]) {
      const mine = new Set(a.clients.map((c) => c.org));
      expect(got.filter((g) => mine.has(g.org) && g.ok)).toHaveLength(6);
      expect(await read(a.clients[1].org)).toEqual([10, 0]);
    }
  });

  it("at the limit in parallel: each account stores exactly its number of verifications", async () => {
    for (const a of [one, two])
      for (const c of a.clients) expect(await verify(c, 6)).toBe("stored");
    const all = [...one.clients, ...two.clients];
    const got = await Promise.all(
      Array.from({ length: 32 }, (_, i) => verify(all[i % 4] as Org, 6)),
    );
    expect(got.filter((g) => g === "stored")).toHaveLength(8);
    expect(got.filter((g) => g === "quota_exceeded")).toHaveLength(24);
    for (const a of [one, two]) {
      expect(await stored(a)).toBe(6);
      expect(await read(a.clients[0].org)).toEqual([0, 6]);
    }
  });

  it("an organization with no parent is its own account", async () => {
    const [solo, other] = await w.pair();
    expect(await act(solo.org, 1)).toBe(true);
    expect(await act(solo.org, 1)).toBe(false);
    expect(await act(other.org, 1)).toBe(true);
    expect(await verify(solo, 1)).toBe("stored");
    expect(await read(solo.org)).toEqual([1, 1]);
    expect(await read(other.org)).toEqual([1, 0]);
  });

  it("a client still reads no row of its account; the read needs an organization and the API's role", async () => {
    const [a] = one.clients;
    await act(a.org, 5);
    const seen = await withOrg(pgx.app, a.org, (tx) =>
      queryRows(tx, sql`select org_id from org_daily_usage`),
    );
    expect(seen).toEqual([]);
    expect(await queryRows(pgx.app, sql`select * from account_usage_today()`)).toEqual([]);
    await expect(accountUsageToday(pgx.app)).rejects.toThrow("account_usage_today");
    const [f] = await queryRows<{ roles: string[] }>(
      pgx.admin,
      sql`select array(select r from unnest(array['levyrail_app', 'levyrail_worker', 'levyrail_auth']) r
                        where has_function_privilege(r, 'account_usage_today()', 'execute')) as roles`,
    );
    // The worker's role inherits the API's (0015); the sign-in role has no business here.
    expect(f?.roles).toEqual(["levyrail_app", "levyrail_worker"]);
  });
});
