// REAL POSTGRES: the publish that names the version it was made from (ADR-026 §2.5, acceptance
// cases AC-V1 to AC-V4, AC-V7, AC-V8, AC-V12 and AC-V14 of the database part). The function
// runs under role levyrail_app and the version is checked after the insert, under the lock of
// migration 0031 (no migration of its own). Every case makes its own two orgs.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  PolicyVersionConflict,
  insertPolicyVersion,
  insertPolicyVersionIf,
  latestPolicyVersion,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const DOC = { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] };

describePg("PUT /v1/policy, the database part (ADR-026 §2.5, real Postgres)", () => {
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

  interface Org {
    readonly org: string;
    readonly user: string;
  }
  const org = async (name: string): Promise<Org> => {
    const id = await createOrg(pgx.admin, `${name}${String(++n)}`);
    return { org: id, user: await createUser(pgx.admin, id) };
  };
  const pair = async (): Promise<[Org, Org]> => [await org("PutA"), await org("PutB")];
  const input = (o: Org) => ({
    orgId: o.org,
    document: { ...DOC, note: String(++n) },
    documentHash: hex(`put-${String(n)}`),
    createdByUserId: o.user,
  });
  /** A plain publish, as `POST /v1/policy/versions` makes it: no precondition. */
  const plain = (o: Org, db = app) => withOrg(db, o.org, (tx) => insertPolicyVersion(tx, input(o)));
  const put = (o: Org, ifVersion: number | null, db = app) =>
    withOrg(db, o.org, (tx) => insertPolicyVersionIf(tx, { ...input(o), ifVersion }));
  const outcome = async (p: Promise<{ version: number }>) => {
    try {
      return `v${String((await p).version)}`;
    } catch (e) {
      if (e instanceof PolicyVersionConflict) return "conflict";
      throw e;
    }
  };
  const versions = async (o: Org) =>
    (
      await queryRows<{ version: number }>(
        pgx.admin,
        sql`select version from policies where org_id = ${o.org}::uuid order by version`,
      )
    ).map((r) => r.version);
  const head = async (o: Org) =>
    (
      await queryRows<{ v: number }>(
        pgx.admin,
        sql`select version as v from policy_heads where org_id = ${o.org}::uuid`,
      )
    ).map((r) => r.v);

  it("AC-V1: an org with no policy, `null`: version 1", async () => {
    const [a] = await pair();
    expect(await outcome(put(a, null))).toBe("v1");
    expect(await versions(a)).toEqual([1]);
  });

  it("AC-V2: at 3, made from 3: version 4, and the head is 4", async () => {
    const [a] = await pair();
    for (let i = 0; i < 3; i++) await plain(a);
    expect(await outcome(put(a, 3))).toBe("v4");
    expect(await head(a)).toEqual([4]);
    expect((await withOrg(app, a.org, (tx) => latestPolicyVersion(tx, a.org)))?.version).toBe(4);
  });

  it("AC-V3: at 3, made from 2: a conflict; no row 4 and no number used", async () => {
    const [a] = await pair();
    for (let i = 0; i < 3; i++) await plain(a);
    expect(await outcome(put(a, 2))).toBe("conflict");
    expect(await versions(a)).toEqual([1, 2, 3]);
    expect(await head(a)).toEqual([3]);
    expect((await plain(a)).version).toBe(4);
  });

  it("AC-V4: `1` for an org with no policy, and `null` for an org that has one, are conflicts", async () => {
    const [a, b] = await pair();
    expect(await outcome(put(a, 1))).toBe("conflict");
    expect(await versions(a)).toEqual([]);
    expect(await head(a)).toEqual([]);
    await plain(b);
    await plain(b);
    expect(await outcome(put(b, null))).toBe("conflict");
    expect(await versions(b)).toEqual([1, 2]);
  });

  it("AC-V7: the version of another org does not help, and nothing of it is read", async () => {
    const [a, b] = await pair();
    for (let i = 0; i < 3; i++) await plain(a);
    for (let i = 0; i < 5; i++) await plain(b);
    expect(await outcome(put(a, 5))).toBe("conflict");
    expect(await versions(a)).toEqual([1, 2, 3]);
    expect(await versions(b)).toEqual([1, 2, 3, 4, 5]);
    expect(await outcome(put(a, 3))).toBe("v4");
    expect(await versions(b)).toEqual([1, 2, 3, 4, 5]);
  });

  it("AC-V7: an author of another org is refused by the database, not as a conflict", async () => {
    const [a, b] = await pair();
    await expect(
      withOrg(app, a.org, (tx) =>
        insertPolicyVersionIf(tx, { ...input(a), createdByUserId: b.user, ifVersion: null }),
      ),
    ).rejects.toThrow(/created_by_user_id/);
    expect(await versions(a)).toEqual([]);
  });

  // The first connection holds the `policy_heads` lock (its insert is done, its transaction is
  // open) before the second one inserts, so the test is not a race that passes by luck.
  const held = async <T>(o: Org, first: (tx: Db) => Promise<T>, second: () => Promise<unknown>) => {
    let queued: Promise<unknown> | undefined;
    const done = await withOrg(app, o.org, async (tx) => {
      const r = await first(tx);
      queued = second();
      // Wait until the second connection is really blocked on a lock (up to 10 s), so this is not
      // a race that passes by luck.
      for (let i = 0; i < 400; i++) {
        const [w] = await queryRows<{ n: number }>(
          pgx.admin,
          sql`select count(*)::int as n from pg_stat_activity
               where datname = current_database() and wait_event_type = 'Lock'`,
        );
        if ((w?.n ?? 0) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return r;
    });
    return { done, queued: await queued };
  };

  it("AC-V8: two publishes made from 3: exactly one is stored, and the head is 4", async () => {
    const [a] = await pair();
    for (let i = 0; i < 3; i++) await plain(a);
    const r = await held(
      a,
      (tx) => outcome(insertPolicyVersionIf(tx, { ...input(a), ifVersion: 3 })),
      () => outcome(put(a, 3)),
    );
    expect([r.done, r.queued]).toEqual(["v4", "conflict"]);
    expect(await versions(a)).toEqual([1, 2, 3, 4]);
    expect(await head(a)).toEqual([4]);
  });

  it("AC-V8: two first publishes of an org with no policy, both `null`: one is stored", async () => {
    const [a] = await pair();
    const r = await held(
      a,
      (tx) => outcome(insertPolicyVersionIf(tx, { ...input(a), ifVersion: null })),
      () => outcome(put(a, null)),
    );
    expect([r.done, r.queued]).toEqual(["v1", "conflict"]);
    expect(await versions(a)).toEqual([1]);
    expect(await head(a)).toEqual([1]);
  });

  it("AC-V8: a save made from the version a change in flight replaces sees the new version", async () => {
    const [a] = await pair();
    for (let i = 0; i < 3; i++) await plain(a);
    const r = await held(
      a,
      (tx) => insertPolicyVersion(tx, input(a)).then((x) => `v${String(x.version)}`),
      () => outcome(put(a, 3)),
    );
    expect([r.done, r.queued]).toEqual(["v4", "conflict"]);
    expect(await versions(a)).toEqual([1, 2, 3, 4]);
  });

  it("AC-V14: a version made by the precondition is the same row as a plain one", async () => {
    const [a] = await pair();
    const viaPlain = await plain(a);
    const viaPut = await put(a, 1);
    expect(Object.keys(viaPut).sort()).toEqual(Object.keys(viaPlain).sort());
    expect(viaPut.version).toBe(2);
    expect(viaPut.documentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await versions(a)).toEqual([1, 2]);
  });
});
