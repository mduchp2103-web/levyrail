// REAL POSTGRES, F4-8 (ADR-034 §3.2, proposed amendment): the agency's confirmation names the version
// the person saw. Two agencies, each with a client org and its own site; both kinds of receipt.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { confirmReceiptAsAgency, confirmSeenReceiptAsAgency, withOrg } from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("the agency confirms the version it saw (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let A: Client;
  let B: Client;
  let a: string;
  let b: string;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Sv");
    [A, B] = await w.clients();
    [a, b] = [await w.agent(A), await w.agent(B)];
  });
  afterAll(async () => {
    await pgx.close();
  });

  type Kind = "action" | "verification";
  const seen = (t: Client, userId: string, kind: Kind, receiptId: string, receiptVersion: number) =>
    withOrg(pgx.app, t.org, (tx) =>
      confirmSeenReceiptAsAgency(tx, { userId, kind, receiptId, receiptVersion }),
    );
  const any = (
    t: Client,
    userId: string,
    kind: Kind,
    receiptId: string,
    withdraws: string | null = null,
  ) =>
    withOrg(pgx.app, t.org, (tx) =>
      confirmReceiptAsAgency(tx, { userId, kind, receiptId, withdraws }),
    );
  const idOf = (r: { outcome: string; confirmationId?: string }) => {
    if (r.confirmationId === undefined) throw new Error(`expected recorded, got ${r.outcome}`);
    return r.confirmationId;
  };
  /** Everything a confirmation writes, over all orgs. */
  const written = async () =>
    (
      await queryRows(
        pgx.admin,
        sql`select (select count(*)::int from receipt_confirmations) as rows,
                   (select count(*)::int from confirmation_events) as events,
                   (select count(*)::int from confirmation_sign_jobs) as jobs,
                   (select count(*)::int from outbox_events) as outbox`,
      )
    )[0];
  const changed = (n: number) => ({
    outcome: "receipt_version_changed",
    currentReceiptVersion: n,
  });

  it("the version on the screen is confirmed; after a later one it is refused, writes nothing, and names the current one", async () => {
    const x = await w.action(A);
    await w.signAction(A, x, 2);
    const y = await w.action(A);
    await w.signAction(A, y, 2);
    expect(await seen(A, a, "action", x, 2)).toMatchObject({
      outcome: "recorded",
      receiptVersion: 2,
    });
    await w.signAction(A, y, 3);
    const before = await written();
    for (const v of [1, 2, 4, 2_147_483_647])
      expect(await seen(A, a, "action", y, v)).toEqual(changed(3));
    expect(await written()).toEqual(before);
    // without a version, as before
    expect(await any(A, a, "action", y)).toMatchObject({ outcome: "recorded", receiptVersion: 3 });
  });

  it("a verification has version 1 only", async () => {
    const x = await w.verification(A);
    expect(await seen(A, a, "verification", x, 2)).toEqual(changed(1));
    expect(await seen(A, a, "verification", x, 1)).toMatchObject({
      outcome: "recorded",
      receiptVersion: 1,
    });
  });

  it("a later version being signed at the same time: the one asked for, or the refusal, never the later one", async () => {
    const x = await w.action(A);
    const c = await pgx.adminPool.connect();
    try {
      // version 2 is signed and not committed while the person confirms version 1
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await c.query(
        `insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload, payload_sha256,
           signature, basis_event_seq, basis_report_count, signed_at)
         select gen_random_uuid(), org_id, action_id, 2, kid, payload, payload_sha256, signature,
                basis_event_seq, basis_report_count, now()
           from receipt_signatures where action_id = $1 and receipt_version = 1`,
        [x],
      );
      expect(await seen(A, a, "action", x, 1)).toMatchObject({
        outcome: "recorded",
        receiptVersion: 1,
      });
      await c.query("commit");
    } finally {
      c.release();
    }
  });

  it("a later version signed while the confirmation waits for the receipt: the refusal, not the later one", async () => {
    const x = await w.action(A);
    const before = await written();
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select confirmation_lock($1)", [x]);
      const waiting = seen(A, a, "action", x, 1);
      await new Promise((r) => setTimeout(r, 300));
      await w.signAction(A, x, 2);
      await c.query("commit");
      expect(await waiting).toEqual(changed(2));
    } finally {
      c.release();
    }
    expect(await written()).toEqual(before);
  });

  it("the same version signed again under another key is still the version seen, with the same hash", async () => {
    const x = await w.action(A);
    await w.signAction(A, x, 2);
    const key = randomBytes(32);
    const kid = `lr-202612-${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;
    await w.raw(sql`insert into receipt_signing_keys
      select (jsonb_populate_record(k, jsonb_build_object('kid', ${kid}::text,
                'public_key', ${`\\x${key.toString("hex")}`}::text))).*
        from receipt_signing_keys k where k.kid = ${w.kid}`);
    await w.raw(sql`insert into receipt_signatures
      select (jsonb_populate_record(s, jsonb_build_object('id', gen_random_uuid(), 'kid', ${kid}::text,
                'signed_at', now() + interval '1 second'))).*
        from receipt_signatures s where s.action_id = ${x}::uuid and s.receipt_version = 2`);
    const id = idOf(await seen(A, a, "action", x, 2));
    expect(
      await queryRows(
        pgx.admin,
        sql`select c.receipt_version as v, count(*)::int as signed, bool_and(s.payload_sha256 = c.receipt_payload_sha256) as same
              from receipt_confirmations c
              join receipt_signatures s on s.action_id = c.action_id and s.receipt_version = c.receipt_version
             where c.id = ${id}::uuid group by 1`,
      ),
    ).toEqual([{ v: 2, signed: 2, same: true }]);
  });

  it("the order: a refusal that does not depend on the version comes first, the day's count after it", async () => {
    const x = await w.action(A);
    const first = idOf(await seen(A, a, "action", x, 1));
    await w.signAction(A, x, 2);
    // an active confirmation of version 1
    expect(await seen(A, a, "action", x, 1)).toEqual({ outcome: "already_confirmed" });
    // it can still be taken back, whatever the version is now
    expect((await any(A, a, "action", x, first)).outcome).toBe("recorded");
    // nine of version 2, each taken back; refused calls count toward nothing
    for (let n = 0; n < 9; n += 1)
      await any(A, a, "action", x, idOf(await seen(A, a, "action", x, 2)));
    for (let n = 0; n < 11; n += 1) expect(await seen(A, a, "action", x, 1)).toEqual(changed(2));
    await any(A, a, "action", x, idOf(await seen(A, a, "action", x, 2)));
    expect(await seen(A, a, "action", x, 1)).toEqual(changed(2));
    expect(await seen(A, a, "action", x, 2)).toEqual({ outcome: "rate_limited" });

    const bad = await w.verification(A, "MISMATCH");
    expect(await seen(A, a, "verification", bad, 2)).toEqual({ outcome: "not_confirmable" });
  });

  it("a person without the right, and the other agency, learn no version", async () => {
    const x = await w.action(A);
    await w.signAction(A, x, 2);
    const viewer = await w.agent(A, "viewer");
    const outsider = await w.person(A, "approver");
    const before = await written();
    for (const v of [1, 2]) {
      expect(await seen(A, viewer, "action", x, v)).toEqual({ outcome: "insufficient_role" });
      expect(await seen(A, outsider, "action", x, v)).toEqual({ outcome: "not_agency_member" });
      expect(await seen(B, b, "action", x, v)).toEqual({ outcome: "not_found" });
    }
    expect(await written()).toEqual(before);
  });

  it("an API that still calls the form without a version works; a version below 1, or of a withdrawal, is an error", async () => {
    const x = await w.action(B);
    const old = (withdraws: string | null) =>
      withOrg(pgx.app, B.org, (tx) =>
        queryRows<Record<string, unknown>>(
          tx,
          sql`select * from confirm_receipt_as_agency(${b}::uuid, 'action', ${x}::uuid, ${withdraws}::uuid)`,
        ),
      ).then((r) => r[0]);
    const got = await old(null);
    expect(got).toMatchObject({ outcome: "recorded", receipt_version: 1 });
    expect(Object.keys(got ?? {})).toEqual([
      "outcome",
      "confirmation_id",
      "receipt_version",
      "confirmed_at",
    ]);
    const id = String(got?.["confirmation_id"]);
    await expect(seen(B, b, "action", x, 0)).rejects.toMatchObject({ code: "22023" });
    await expectDbError(
      withOrg(pgx.app, B.org, (tx) =>
        queryRows(
          tx,
          sql`select * from confirm_receipt_as_agency(${b}::uuid, 'action', ${x}::uuid, ${id}::uuid, 1)`,
        ),
      ),
      /a version is 1 or more/,
    );
    expect(await old(id)).toMatchObject({ outcome: "recorded" });
  });

  it("the new form is open to the same roles as the present one", async () => {
    const roles = (args: string) =>
      queryRows<{ r: string; ok: boolean }>(
        pgx.admin,
        sql`select r, has_function_privilege(r, ${`confirm_receipt_as_agency(${args})`}, 'execute') as ok
              from unnest(array['levyrail_app', 'levyrail_worker', 'public']) r order by r`,
      );
    const now = await roles("uuid,text,uuid,uuid,integer");
    expect(now).toEqual(await roles("uuid,text,uuid,uuid"));
    expect(now.map((x) => x.ok)).toEqual([true, expect.any(Boolean), false]);
  });
});
