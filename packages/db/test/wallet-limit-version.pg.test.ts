// REAL POSTGRES: the version of a wallet limit and the precondition of a save (migration 0081,
// ADR-009a §2.1 to §2.3, issue #958) under role levyrail_app. Every case makes its own two
// tenants (A, B) that use the same wallet keys.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  WalletLimitInvalid,
  WalletVersionConflict,
  listWalletLimits,
  putWalletLimit,
  withOrg,
} from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const W1 = "0x1111111111111111111111111111111111111111";
const W2 = "0x4444444444444444444444444444444444444444";

describePg("the version of a wallet limit (0081, real Postgres)", () => {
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
      await delegatedTenant(pgx, `WvA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `WvB${k}`, 1_000_000n),
    ];
  };
  const put = (t: DelegatedTenant, day: bigint | null, ifVersion?: number | null, wallet = W1) =>
    putWalletLimit(
      app,
      t.org,
      t.user,
      {
        network: BASE,
        asset: USDC,
        wallet,
        maxPerPayment: null,
        maxPerDay: day,
        maxPerMonth: null,
        allowedRecipients: null,
      },
      ...(ifVersion === undefined ? [] : [ifVersion]),
    );
  const conflict = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e instanceof WalletVersionConflict ? "version_conflict" : `other: ${String(e)}`;
    }
    return "saved";
  };
  /** Every row and event of the org, as the owner reads them. */
  const state = async (t: DelegatedTenant) => ({
    rows: (
      await queryRows<{ wallet: string; day: string | null; version: number }>(
        pgx.admin,
        sql`select wallet, max_per_day::text as day, version from wallet_limits
            where org_id = ${t.org}::uuid order by wallet`,
      )
    ).map((r) => `${r.wallet === W1 ? "W1" : "W2"} day=${String(r.day)} v${String(r.version)}`),
    events: (
      await queryRows<{ b: number | null; a: number }>(
        pgx.admin,
        sql`select (before->>'version')::int as b, (after->>'version')::int as a
            from wallet_limit_events where org_id = ${t.org}::uuid order by recorded_at, id`,
      )
    ).map((e) => `${e.b === null ? "-" : String(e.b)}>${String(e.a)}`),
  });

  it("a new row is version 1; every save from the stored version adds one, also with the same values", async () => {
    const [a, b] = await pair();
    const made = await put(a, 100n, null);
    expect(made).toMatchObject({ created: true, limit: { version: 1, maxPerDay: 100n } });
    const second = await put(a, 50n, 1);
    expect(second).toMatchObject({ created: false, limit: { version: 2, maxPerDay: 50n } });
    expect((await put(a, 50n, 2)).limit.version).toBe(3);
    expect(await state(a)).toEqual({ rows: ["W1 day=50 v3"], events: ["->1", "1>2", "2>3"] });
    // The list a session reads carries the version.
    const listed = await withOrg(app, a.org, (tx) => listWalletLimits(tx, a.org));
    expect(listed.data.map((l) => l.version)).toEqual([3]);
    expect(await state(b)).toEqual({ rows: [], events: [] });
  });

  it("a save that does not name the stored version is a conflict and writes nothing", async () => {
    const [a, b] = await pair();
    await put(a, 100n, null);
    await put(a, 0n, 1); // someone stops the wallet: version 2
    const before = await state(a);
    // The copy loaded earlier (version 1) must not bring the old limit back.
    expect(await conflict(put(a, 100n, 1))).toBe("version_conflict");
    expect(await conflict(put(a, 100n, 3))).toBe("version_conflict");
    expect(await conflict(put(a, 100n, 0))).toBe("version_conflict");
    // `null` means "create only": the wallet has a row.
    expect(await conflict(put(a, 100n, null))).toBe("version_conflict");
    // An integer for a wallet that has no row.
    expect(await conflict(put(a, 100n, 1, W2))).toBe("version_conflict");
    expect(await conflict(put(a, 100n, 0, W2))).toBe("version_conflict");
    expect(await state(a)).toEqual(before);
    expect(before.rows).toEqual(["W1 day=0 v2"]);
    // Tenant B: A's version says nothing about B's wallet of the same key.
    expect(await conflict(put(b, 5n, 2))).toBe("version_conflict");
    expect(await state(b)).toEqual({ rows: [], events: [] });
    await put(b, 5n, null);
    await put(a, 7n, 2);
    expect(await state(b)).toEqual({ rows: ["W1 day=5 v1"], events: ["->1"] });
    expect((await state(a)).rows).toEqual(["W1 day=7 v3"]);
  });

  it("two saves made from one version: exactly one is stored", async () => {
    const [a] = await pair();
    await put(a, 100n, null);
    const both = await Promise.all([conflict(put(a, 1n, 1)), conflict(put(a, 2n, 1))]);
    expect([...both].sort()).toEqual(["saved", "version_conflict"]);
    const s = await state(a);
    expect(s.events).toEqual(["->1", "1>2"]);
    expect(s.rows).toEqual([`W1 day=${both[0] === "saved" ? "1" : "2"} v2`]);
  });

  it("the version is checked under the row's lock: a save waits for a change in flight and then sees its version", async () => {
    const [a] = await pair();
    await put(a, 100n, null);
    let waiting: Promise<string> | undefined;
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from wallet_limits where org_id = ${a.org}::uuid for update`);
      // Made from version 1 while another change holds the row.
      waiting = conflict(put(a, 1n, 1));
      await new Promise((r) => setTimeout(r, 300));
      await tx.execute(
        sql`update wallet_limits set max_per_day = 0, version = 2 where org_id = ${a.org}::uuid`,
      );
    });
    expect(await waiting).toBe("version_conflict");
    expect(await state(a)).toEqual({ rows: ["W1 day=0 v2"], events: ["->1"] });
  });

  it("two creates of one wallet: exactly one inserts", async () => {
    const [a] = await pair();
    const both = await Promise.all([conflict(put(a, 1n, null)), conflict(put(a, 2n, null))]);
    expect([...both].sort()).toEqual(["saved", "version_conflict"]);
    const s = await state(a);
    expect(s.events).toEqual(["->1"]);
    expect(s.rows).toEqual([`W1 day=${both[0] === "saved" ? "1" : "2"} v1`]);
  });

  it("a bad body is refused as a bad body whatever the version", async () => {
    const [a] = await pair();
    await put(a, 100n, null);
    for (const v of [1, 9, null])
      await expect(put(a, -1n, v)).rejects.toBeInstanceOf(WalletLimitInvalid);
    expect(await state(a)).toEqual({ rows: ["W1 day=100 v1"], events: ["->1"] });
  });

  it("a save that names no version replaces what is there and still moves the version", async () => {
    const [a] = await pair();
    expect((await put(a, 10n)).limit.version).toBe(1);
    expect((await put(a, 20n)).limit.version).toBe(2);
    expect(await state(a)).toEqual({ rows: ["W1 day=20 v2"], events: ["->1", "1>2"] });
  });

  it("the database keeps a version at 1 or more, and the function takes its version argument only", async () => {
    const [a] = await pair();
    await put(a, 10n, null);
    await expectDbError(
      pgx.admin.execute(sql`update wallet_limits set version = 0 where org_id = ${a.org}::uuid`),
      /wallet_limits_version/,
    );
    // The signature of 0060 is gone: no call can replace a row without naming its version.
    await expectDbError(
      withOrg(app, a.org, (tx) =>
        tx.execute(
          sql`select set_wallet_limit(${a.user}::uuid, ${BASE}, ${USDC}, ${W1}, null::numeric,
                5::numeric, null::numeric, null::text[])`,
        ),
      ),
      /does not exist/,
    );
  });
});
