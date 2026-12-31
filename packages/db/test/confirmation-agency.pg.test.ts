// REAL POSTGRES: confirm_receipt_as_agency (ADR-034 §3.2, §6 item 11). Two agencies
// with a client org each, and two clients of one agency. A receipt that is VERIFIED and signed as it
// is now is confirmed once per side; every refusal is its own word and writes nothing.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ConfirmationDbError, confirmReceiptAsAgency, withOrg } from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type Kind = "action" | "verification";

describePg("agency confirmations (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let A: Client;
  let B: Client;
  let a: string;
  let b: string;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Ca");
    [A, B] = await w.clients();
    [a, b] = [await w.agent(A), await w.agent(B)];
  });
  afterAll(async () => {
    await pgx.close();
  });

  const run = (
    t: Client,
    userId: string,
    kind: Kind,
    receiptId: string,
    withdraws: string | null = null,
  ) =>
    withOrg(pgx.app, t.org, (tx) =>
      confirmReceiptAsAgency(tx, { userId, kind, receiptId, withdraws }),
    );
  const outcome = async (...p: Parameters<typeof run>) => (await run(...p)).outcome;
  const recorded = async (...p: Parameters<typeof run>) => {
    const r = await run(...p);
    if (r.outcome !== "recorded") throw new Error(`expected recorded, got ${r.outcome}`);
    return r;
  };
  const rows = (receipt: string) =>
    queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select c.*, encode(c.receipt_payload_sha256, 'hex') as sha,
                 (select json_agg(json_build_array(e.type, e.org_id, e.actor_user_id))
                    from confirmation_events e where e.confirmation_id = c.id) as events
            from receipt_confirmations c
           where c.action_id = ${receipt}::uuid or c.verification_id = ${receipt}::uuid
           order by c.confirmed_at`,
    );

  it("records the current version of each kind, with one event, for its own org", async () => {
    for (const [t, user] of [
      [A, a],
      [B, b],
    ] as const) {
      for (const kind of ["action", "verification"] as const) {
        const id = await w[kind](t);
        const r = await recorded(t, user, kind, id);
        expect(r.receiptVersion).toBe(1);
        expect(Math.abs(Date.now() - r.confirmedAt.getTime())).toBeLessThan(60_000);
        const [row, ...more] = await rows(id);
        expect(more).toEqual([]);
        const [s] = await queryRows<{ sha: string }>(
          pgx.admin,
          sql`select encode(payload_sha256, 'hex') as sha from receipt_signatures where action_id = ${id}::uuid
              union all select encode(payload_sha256, 'hex') from verification_signatures where verification_id = ${id}::uuid`,
        );
        expect(row).toMatchObject({
          id: r.confirmationId,
          org_id: t.org,
          [`${kind}_id`]: id,
          party: "agency",
          withdraws: null,
          user_id: user,
          request_id: null,
          sha: s?.sha,
          events: [["confirmation.confirmed", t.org, user]],
        });
      }
    }
  });

  it("withdraws only the active agency confirmation of that receipt, then confirms again", async () => {
    const [x, y] = [await w.verification(A), await w.verification(A)];
    expect(await outcome(A, a, "verification", x, randomUUID())).toBe("not_withdrawable");
    const c = await recorded(A, a, "verification", x);
    expect(await outcome(A, a, "verification", x)).toBe("already_confirmed");
    expect(await outcome(A, a, "verification", y, c.confirmationId)).toBe("not_withdrawable");
    expect(await outcome(A, a, "verification", x, randomUUID())).toBe("not_withdrawable");
    const gone = await recorded(A, a, "verification", x, c.confirmationId);
    expect(await outcome(A, a, "verification", x, c.confirmationId)).toBe("not_withdrawable");
    expect(await outcome(A, a, "verification", x, gone.confirmationId)).toBe("not_withdrawable");
    await recorded(A, a, "verification", x);
    expect((await rows(x)).map((r) => (r["events"] as string[][])[0]?.[0])).toEqual([
      "confirmation.confirmed",
      "confirmation.withdrawn",
      "confirmation.confirmed",
    ]);
    // the client's own confirmation is not the agency's to withdraw
    const v = await w.verification(A);
    const client = randomUUID();
    const request = randomUUID();
    await w.raw(sql`insert into receipt_confirmations (id, org_id, verification_id, receipt_version,
          receipt_payload_sha256, party, request_id, confirmed_at)
        values (${client}::uuid, ${A.org}::uuid, ${v}::uuid, 1, sha256('x'), 'client', ${request}::uuid, now())`);
    expect(await outcome(A, a, "verification", v, client)).toBe("not_withdrawable");
    // and it does not take the agency's place
    await recorded(A, a, "verification", v);
  });

  it("confirms only a receipt that is VERIFIED and signed as it is now", async () => {
    expect(await outcome(A, a, "verification", await w.verification(A, "VERIFIED", false))).toBe("not_confirmable"); // prettier-ignore
    expect(await outcome(A, a, "verification", await w.verification(A, "MISMATCH"))).toBe("not_confirmable"); // prettier-ignore
    const { id: reading } = await w.create(A);
    expect(await outcome(A, a, "verification", reading)).toBe("not_confirmable");

    const x = await w.action(A);
    for (const s of ["UNKNOWN", "FAILED", "NOT_CHECKED"]) {
      await w.setAction(x, s);
      expect(await outcome(A, a, "action", x)).toBe("not_confirmable");
    }
    // signed at that status, still not VERIFIED
    await w.setAction(x, "FAILED");
    await w.signAction(A, x, 2);
    expect(await outcome(A, a, "action", x)).toBe("not_confirmable");
    // VERIFIED again: the latest signed content is the older one until version 3 is signed
    await w.setAction(x, "VERIFIED");
    expect(await outcome(A, a, "action", x)).toBe("not_confirmable");
    expect(await rows(x)).toEqual([]);
    await w.signAction(A, x, 3);
    const c = await recorded(A, a, "action", x);
    expect(c.receiptVersion).toBe(3);
    // the receipt moved on: the withdrawal is still taken, for the version that was confirmed
    await w.setAction(x, "FAILED");
    await w.signAction(A, x, 4);
    expect((await recorded(A, a, "action", x, c.confirmationId)).receiptVersion).toBe(3);
    expect(await outcome(A, a, "action", x)).toBe("not_confirmable");
  });

  it("answers the person before the receipt: role, then the row in the account org", async () => {
    // In this case only, A's user has no person.
    const withPerson = A;
    A = { ...A, user: await createUser(pgx.admin, A.org, "No person", { person: false }) };
    const x = await w.verification(A);
    for (const id of [x, randomUUID()]) {
      expect(await outcome(A, await w.agent(A, "viewer"), "verification", id)).toBe("insufficient_role"); // prettier-ignore
      expect(await outcome(A, await w.person(A, "viewer"), "verification", id)).toBe("insufficient_role"); // prettier-ignore
      expect(await outcome(A, await w.person(A, "owner"), "verification", id)).toBe("not_agency_member"); // prettier-ignore
      // a user of another org, no such user, and a user with no person (an agent's, never signed in)
      expect(await outcome(A, b, "verification", id)).toBe("insufficient_role");
      expect(await outcome(A, randomUUID(), "verification", id)).toBe("insufficient_role");
      expect(await outcome(A, A.user, "verification", id)).toBe("insufficient_role");
    }
    // a row in ANOTHER agency is not one in this org's
    const foreign = await w.person(A, "admin");
    await w.join(B.agency, await w.personOf(foreign), "owner");
    expect(await outcome(A, foreign, "verification", x)).toBe("not_agency_member");
    expect(await rows(x)).toEqual([]);
    // read at each call: the account-org row gone, or the role lowered, ends it at the next one
    const leaving = await w.agent(A, "admin");
    const c = await recorded(A, leaving, "verification", x);
    const person = await w.personOf(leaving);
    await w.raw(
      sql`delete from users where org_id = ${A.agency}::uuid and person_id = ${person}::uuid`,
    );
    expect(await outcome(A, leaving, "verification", x, c.confirmationId)).toBe("not_agency_member"); // prettier-ignore
    await w.raw(sql`update users set role = 'viewer' where id = ${leaving}::uuid`);
    expect(await outcome(A, leaving, "verification", x, c.confirmationId)).toBe("insufficient_role"); // prettier-ignore
    // any agency person of the client org may withdraw it, not only the one who confirmed
    await recorded(A, a, "verification", x, c.confirmationId);
    A = withPerson;
  });

  it("the account's holder is the agency in its own clients, by role, and in no other account", async () => {
    const [one, two] = await w.clients(true);
    const [far] = await w.clients();
    const user = await w.holder(one);
    const person = await w.personOf(user);
    const x = await w.verification(one);
    const c = await recorded(one, user, "verification", x);
    // the holder's own user in the account's other client, with the role it has there
    expect(await outcome(two, await w.join(two.org, person, "viewer"), "verification", await w.verification(two))).toBe("insufficient_role"); // prettier-ignore
    const [t, u] = await w.clients(true);
    const keeper = await w.personOf(await w.holder(t));
    await recorded(u, await w.join(u.org, keeper, "approver"), "verification", await w.verification(u)); // prettier-ignore
    // an owner invited from another account, although the holder of that one
    expect(await outcome(far, await w.join(far.org, person, "owner"), "verification", await w.verification(far))).toBe("not_agency_member"); // prettier-ignore
    // a client's own owner is not the agency, and the holder is no longer once another is named
    expect(await outcome(one, await w.person(one, "owner"), "verification", x, c.confirmationId)).toBe("not_agency_member"); // prettier-ignore
    await w.holder(one);
    expect(await outcome(one, user, "verification", x, c.confirmationId)).toBe("not_agency_member");
  });

  it("a deleted person, or an erased org, confirms nothing", async () => {
    const [one, two] = await w.clients();
    const [user, other] = [await w.agent(one), await w.agent(two)];
    const [x, y] = [await w.verification(one), await w.action(two)];
    await w.raw(
      sql`update people set deleted_at = now() where id = ${await w.personOf(user)}::uuid`,
    );
    expect(await outcome(one, user, "verification", x)).toBe("insufficient_role");
    // the same for the account's holder, whom an erasure leaves named (ADR-017 §2.5)
    const boss = await w.holder(one);
    await w.raw(
      sql`update people set deleted_at = now() where id = ${await w.personOf(boss)}::uuid`,
    );
    expect(await outcome(one, boss, "verification", x)).toBe("insufficient_role");
    await w.markErased(two.org);
    expect(await outcome(two, other, "action", y)).toBe("not_confirmable");
    expect([...(await rows(x)), ...(await rows(y))]).toEqual([]);
  });

  it("a change of a role, or of the holder, waits for a confirmation being written", async () => {
    const x = await w.verification(A);
    const person = await w.personOf(a);
    await withOrg(pgx.app, A.org, async (tx) => {
      const r = await confirmReceiptAsAgency(tx, {
        userId: a,
        kind: "verification",
        receiptId: x,
        withdraws: null,
      });
      expect(r.outcome).toBe("recorded");
      for (const org of [A.org, A.agency])
        await expectDbError(
          pgx.admin.transaction(async (t) => {
            await t.execute(sql`set local lock_timeout = '100ms'`);
            await t.execute(
              sql`update users set role = role where org_id = ${org}::uuid and person_id = ${person}::uuid`,
            );
          }),
          /lock timeout/,
        );
    });
    const [one] = await w.clients();
    const user = await w.holder(one);
    const y = await w.verification(one);
    await withOrg(pgx.app, one.org, async (tx) => {
      const r = await confirmReceiptAsAgency(tx, {
        userId: user,
        kind: "verification",
        receiptId: y,
        withdraws: null,
      });
      expect(r.outcome).toBe("recorded");
      await expectDbError(
        pgx.admin.transaction(async (t) => {
          await t.execute(sql`set local lock_timeout = '100ms'`);
          await t.execute(
            sql`update organizations set holder_person_id = null where id = ${one.agency}::uuid`,
          );
        }),
        /lock timeout/,
      );
    });
  });

  it("a change of role, account row or holder in flight is waited for, and then counts", async () => {
    const [one] = await w.clients();
    const person = (user: string) => sql`(select person_id from users where id = ${user}::uuid)`;
    const [demoted, removed, replaced] = [
      await w.agent(one),
      await w.agent(one),
      await w.holder(one),
    ];
    for (const [user, change, want] of [
      [
        demoted,
        sql`update users set role = 'viewer' where id = ${demoted}::uuid`,
        "insufficient_role",
      ],
      [
        removed,
        sql`delete from users where org_id = ${one.agency}::uuid and person_id = ${person(removed)}`,
        "not_agency_member",
      ],
      [
        replaced,
        sql`update organizations set holder_person_id = null where id = ${one.agency}::uuid`,
        "not_agency_member",
      ],
    ] as const) {
      const x = await w.verification(one);
      let settled = false;
      let late: Promise<string> = Promise.resolve("");
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`); // setup only
        await tx.execute(change);
        late = outcome(one, user, "verification", x).finally(() => (settled = true));
        await new Promise((r) => setTimeout(r, 200));
        expect(settled).toBe(false);
      });
      expect(await late).toBe(want);
    }
  });

  it("waits at the erasure's gate without a lock the erasure needs", async () => {
    const [one] = await w.clients();
    const user = await w.agent(one);
    const x = await w.verification(one);
    let late: Promise<string> = Promise.resolve("");
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select erasure_lock(${one.org}::uuid)`);
      late = outcome(one, user, "verification", x);
      await new Promise((r) => setTimeout(r, 300));
      await tx.execute(sql`set local lock_timeout = '500ms'`);
      await tx.execute(sql`select 1 from users where org_id = ${one.org}::uuid for update`);
    });
    expect(await late).toBe("recorded");
  });

  it("another client's receipt is not_found, also for the same agency and the same person", async () => {
    const [one, two] = await w.clients(true);
    const user = await w.agent(one);
    const other = await w.join(two.org, await w.personOf(user), "approver");
    for (const kind of ["action", "verification"] as const) {
      const x = await w[kind](one);
      expect(await outcome(two, other, kind, x)).toBe("not_found");
      expect(await outcome(B, b, kind, x)).toBe("not_found");
      expect(await outcome(one, user, kind, randomUUID())).toBe("not_found");
      // the other kind's id is not this kind's
      expect(await outcome(one, user, kind === "action" ? "verification" : "action", x)).toBe("not_found"); // prettier-ignore
      const c = await recorded(one, user, kind, x);
      expect(await outcome(two, other, kind, x, c.confirmationId)).toBe("not_found");
      expect(await outcome(two, other, kind, await w[kind](two), c.confirmationId)).toBe("not_withdrawable"); // prettier-ignore
      expect(await rows(x)).toHaveLength(1);
    }
  });

  it("two clicks at once record one confirmation, and one withdrawal", async () => {
    for (const kind of ["action", "verification"] as const) {
      const x = await w[kind](B);
      const got = await Promise.all([1, 2, 3, 4].map(() => run(B, b, kind, x)));
      expect(got.map((g) => g.outcome).sort()).toEqual([
        "already_confirmed",
        "already_confirmed",
        "already_confirmed",
        "recorded",
      ]);
      const c = got.find((g) => g.outcome === "recorded");
      const id = c?.outcome === "recorded" ? c.confirmationId : "";
      const back = await Promise.all([1, 2, 3].map(() => outcome(B, b, kind, x, id)));
      expect(back.sort()).toEqual(["not_withdrawable", "not_withdrawable", "recorded"]);
      expect(await rows(x)).toHaveLength(2);
    }
  });

  it("leaves no row without its event, and answers only inside an org", async () => {
    const x = await w.verification(A);
    await withOrg(pgx.app, A.org, async (tx) => {
      await confirmReceiptAsAgency(tx, {
        userId: a,
        kind: "verification",
        receiptId: x,
        withdraws: null,
      });
      throw new Error("the route fails");
    }).catch(() => undefined);
    expect(await rows(x)).toEqual([]);
    const call = sql`select * from confirm_receipt_as_agency(${a}::uuid, 'verification', ${x}::uuid, null)`;
    // outside an org there is no one to ask for (the worker holds the app's grants, 0107)
    for (const db of [pgx.app, pgx.worker])
      await expectDbError(queryRows(db, call), /no organization in this session/);
    for (const f of [
      sql`select confirmation_agency_person(${A.org}::uuid, ${a}::uuid, 'approver')`,
      sql`select * from confirmation_receipt(${A.org}::uuid, 'action', ${x}::uuid)`,
      sql`select * from confirmation_active(${A.org}::uuid, ${x}::uuid, 'agency')`,
      sql`select confirmation_write(${A.org}::uuid, 'verification', ${x}::uuid, 1, sha256('x'), 'agency', null, ${a}::uuid, null)`,
    ])
      await expectDbError(
        withOrg(pgx.app, A.org, (tx) => queryRows(tx, f)),
        /permission denied/,
      );
    // an unknown kind is a database error whose text is not passed on
    await expect(run(A, a, "receipt" as Kind, x)).rejects.toMatchObject({
      name: ConfirmationDbError.name,
      code: "23514",
      message: "confirm_receipt_as_agency failed",
    });
    expect(await rows(x)).toEqual([]);
  });
});
