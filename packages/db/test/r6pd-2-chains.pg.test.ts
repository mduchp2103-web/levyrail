// REAL POSTGRES, R6PD-2 group 1 (ADR-010 §2.11 point 6): stored keys that look like the tombstone
// of one another, in chains of three, in actions and in verifications; and a person's action key,
// through a real erasure (lock_account, erase_account). Two orgs each time: B is never touched.
//
// Why the chains are three long (erasure_redact_keys, 0206). Rows r1 (oldest), r2, r3 (newest) hold
// "name", erased:<r1>, erased:<r2>. The first loop takes the two that look like a tombstone:
//  * newest first: r3 -> erased:<r3> (free), which frees erased:<r2>; r2 -> erased:<r2>, which frees
//    erased:<r1>; the bulk statement then writes r1 -> erased:<r1>. No collision.
//  * oldest first: r2 -> erased:<r2> while r3 still holds that value: unique violation, and the
//    erasure aborts. (With two rows the loop would take one row only, in either order.)
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { type UndoTenant, undoFixtures } from "./undo-fixtures.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

/** A person with a user row in `org`, who can be erased with erase_account. */
const personOf = async (pgx: FreshPostgres, org: string) => {
  // The fixture's own user when it has a person: a second person would share the account, and the
  // erasure refuses that.
  const [own] = await queryRows<{ person: string; user: string }>(
    pgx.admin,
    sql`select person_id::text as person, id::text as user from users
         where org_id = ${org}::uuid and person_id is not null order by id limit 1`,
  );
  if (own !== undefined) return own;
  const [r] = await queryRows<{ person: string; user: string }>(
    pgx.admin,
    sql`with p as (insert into people (id, email)
                   values (gen_random_uuid(), ${`owner-${randomUUID()}@example.test`}) returning id)
        insert into users (id, org_id, display_name, person_id)
        select gen_random_uuid(), ${org}::uuid, 'owner', p.id from p
        returning person_id::text as person, id::text as user`,
  );
  if (r === undefined) throw new Error("no person");
  return r;
};

/** The whole account erasure, as the operator runs it. */
const eraseAccount = async (pgx: FreshPostgres, org: string, person: string) => {
  // Open work holds an erasure up (F16-1); setup only, with the triggers off.
  await pgx.admin.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.execute(
      sql`update verification_jobs set status = 'done' where org_id = ${org}::uuid and status = 'queued'`,
    );
    await tx.execute(
      sql`update jobs set status = 'done' where org_id = ${org}::uuid and status in ('queued', 'claimed')`,
    );
  });
  await queryRows(
    pgx.admin,
    sql`select lock_account(${org}::uuid, 'operator one', 'erasure request')`,
  );
  const out = await queryRows<{ class: string; rows: string }>(
    pgx.admin,
    sql`select class, rows from erase_account(${person}::uuid, 'operator one', 'request', false)`,
  );
  return Object.fromEntries(out.map((x) => [x.class, Number(x.rows)]));
};

const keysOf = (pgx: FreshPostgres, table: "actions" | "verifications", org: string) =>
  queryRows<{ id: string; k: string }>(
    pgx.admin,
    sql`select id::text as id, idempotency_key as k from `
      .append(sql.raw(table))
      .append(sql` where org_id = ${org}::uuid order by created_at, id`),
  );

/** Three rows, each after the first keyed with what the one before it will be redacted to. */
const chain = async (make: (key: string) => Promise<string>) => {
  const r1 = await make(`name-${randomUUID()}`);
  const r2 = await make(`erased:${r1}`);
  const r3 = await make(`erased:${r2}`);
  return [r1, r2, r3];
};

describePg("R6PD-2: chains of keys that look like tombstones (real Postgres)", () => {
  let pgx: FreshPostgres;

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("actions: a chain of three is redacted by a real erasure; B's same chain is unchanged", async () => {
    const f = undoFixtures(() => pgx);
    const A = await f.undoTenant("ChainA");
    const B = await f.undoTenant("ChainB");
    const make = (t: UndoTenant) => async (key: string) =>
      (await withOrg(pgx.app, t.org, (tx) => f.insertDelegated(tx, t, key))).id;
    const a = await chain(make(A));
    const b = await chain(make(B));
    const owner = await personOf(pgx, A.org);
    const before = await keysOf(pgx, "actions", A.org);
    // The loop's order is by created_at: the fixture must really be a chain in that order.
    expect(before.map((r) => r.id)).toEqual(a);
    expect(before.slice(1).map((r) => r.k)).toEqual([`erased:${a[0]}`, `erased:${a[1]}`]);
    const bBefore = await keysOf(pgx, "actions", B.org);
    expect(bBefore.map((r) => r.id)).toEqual(b);

    const counts = await eraseAccount(pgx, A.org, owner.person);

    expect(counts["keys:early"]).toBe(2);
    expect(await keysOf(pgx, "actions", A.org)).toEqual(a.map((id) => ({ id, k: `erased:${id}` })));
    expect(await keysOf(pgx, "actions", B.org)).toEqual(bBefore);
  });

  it("verifications: a chain of three is redacted by a real erasure; B's same chain is unchanged", async () => {
    const w = verificationWorld(pgx, "Vchain");
    const [A, B] = await w.pair();
    const make = (t: Org) => async (key: string) => (await w.create(t, { idem: key })).id;
    const a = await chain(make(A));
    const b = await chain(make(B));
    const owner = await personOf(pgx, A.org);
    const before = await keysOf(pgx, "verifications", A.org);
    expect(before.map((r) => r.id)).toEqual(a);
    expect(before.slice(1).map((r) => r.k)).toEqual([`erased:${a[0]}`, `erased:${a[1]}`]);
    const bBefore = await keysOf(pgx, "verifications", B.org);
    expect(bBefore.map((r) => r.id)).toEqual(b);

    const counts = await eraseAccount(pgx, A.org, owner.person);

    expect(counts["keys:early"]).toBe(2);
    expect(await keysOf(pgx, "verifications", A.org)).toEqual(
      a.map((id) => ({ id, k: `erased:${id}` })),
    );
    expect(await keysOf(pgx, "verifications", B.org)).toEqual(bBefore);
  });

  it("a person's action keeps user:<user id>: through a real erasure, and the namespace CHECK holds", async () => {
    const f = undoFixtures(() => pgx);
    const make = async (name: string) => {
      const t = await f.undoTenant(name);
      const who = await personOf(pgx, t.org);
      const original = await f.delegated(t, {}, "succeeded");
      const undo = await f.delegated(t, {
        undoesActionId: original.id,
        proposedByUserId: who.user,
        idempotencyKey: `user:${who.user}:refund for jane@example.com`,
      });
      return { t, who, original: original.id, undo: undo.id };
    };
    const A = await make("PersonA");
    const B = await make("PersonB");
    const bBefore = await keysOf(pgx, "actions", B.t.org);

    await eraseAccount(pgx, A.t.org, A.who.person);

    expect(await keysOf(pgx, "actions", A.t.org)).toEqual([
      { id: A.original, k: `erased:${A.original}` },
      { id: A.undo, k: `user:${A.who.user}:erased:${A.undo}` },
    ]);
    // The CHECK of 0145 is in force (not dropped, validated) and every row of A satisfies it.
    const [check] = await queryRows<{ validated: boolean; def: string }>(
      pgx.admin,
      sql`select convalidated as validated, pg_get_constraintdef(oid) as def from pg_constraint
           where conname = 'actions_idempotency_key_namespace'`,
    );
    expect(check?.validated).toBe(true);
    const bad = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id from actions where org_id = ${A.t.org}::uuid and not (
            case when proposed_by_user_id is null then not starts_with(idempotency_key, 'user:')
            else starts_with(idempotency_key, 'user:' || proposed_by_user_id::text || ':') end)`,
    );
    expect(bad).toEqual([]);
    expect(await keysOf(pgx, "actions", B.t.org)).toEqual(bBefore);
    expect(bBefore.find((r) => r.id === B.undo)?.k).toBe(
      `user:${B.who.user}:refund for jane@example.com`,
    );
  });
});
