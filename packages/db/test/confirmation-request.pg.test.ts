// REAL POSTGRES: request_client_confirmation (ADR-034 §3.2, §6 item 12). Two agencies with a client
// org each. One open link per receipt, to the org's own checked address, with its event and outbox
// row; every refusal is its own word and writes nothing.
import { randomUUID } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type ConfirmationReceiptKind, requestClientConfirmation, withOrg } from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("a request to the client (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Cr");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const run = (t: Client, userId: string, kind: ConfirmationReceiptKind, receiptId: string) =>
    withOrg(pgx.app, t.org, (tx) => requestClientConfirmation(tx, { userId, kind, receiptId }));
  const outcome = async (...p: Parameters<typeof run>) => (await run(...p)).outcome;
  const requested = async (...p: Parameters<typeof run>) => {
    const r = await run(...p);
    if (r.outcome !== "requested") throw new Error(`expected requested, got ${r.outcome}`);
    return r;
  };
  const rows = (org: string) =>
    queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select q.id, q.status, q.email, q.receipt_version, q.requested_by_user_id, q.token_hash,
                 coalesce(q.action_id, q.verification_id) as receipt,
                 m.status as mail, m.attempt, m.org_id = q.org_id as mail_org,
                 (select json_agg(json_build_array(e.type, e.actor_user_id) order by e.occurred_at)
                    from confirmation_events e where e.request_id = q.id) as events
            from confirmation_requests q left join confirmation_request_mails m on m.request_id = q.id
           where q.org_id = ${org}::uuid order by q.created_at`,
    );
  const ready = async (same = false) => {
    const [A, B] = await w.clients(same);
    const [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    await w.address(A, a, "a@example.test");
    await w.address(B, b, "b@example.test");
    return { A, B, a, b };
  };

  it("stores the request to the org's own address, its event and its outbox row, for each kind", async () => {
    const { A, B, a, b } = await ready();
    for (const [t, user, email] of [
      [A, a, "a@example.test"],
      [B, b, "b@example.test"],
    ] as const) {
      for (const kind of ["action", "verification"] as const) {
        const x = await w[kind](t);
        const r = await requested(t, user, kind, x);
        expect(r.expiresAt.getTime() - r.createdAt.getTime()).toBe(7 * 86_400_000);
        expect((await rows(t.org)).at(-1)).toEqual({
          id: r.requestId,
          status: "open",
          email,
          receipt_version: 1,
          requested_by_user_id: user,
          token_hash: null,
          receipt: x,
          mail: "pending",
          attempt: 0,
          mail_org: true,
          events: [["confirmation.requested", user]],
        });
      }
    }
  });

  it("refuses in the ADR's order, and a refusal makes no request", async () => {
    const [A, B] = await w.clients();
    const [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    const x = await w.verification(A);
    for (const id of [x, randomUUID()]) {
      expect(await outcome(A, await w.agent(A, "viewer"), "verification", id)).toBe("insufficient_role"); // prettier-ignore
      expect(await outcome(A, b, "verification", id)).toBe("insufficient_role");
      expect(await outcome(A, await w.person(A, "owner"), "verification", id)).toBe("not_agency_member"); // prettier-ignore
    }
    expect(await outcome(A, a, "verification", randomUUID())).toBe("not_found");
    expect(await outcome(A, a, "action", x)).toBe("not_found");
    expect(await outcome(B, b, "verification", x)).toBe("not_found");
    const bad = await w.verification(A, "MISMATCH");
    expect(await outcome(A, a, "verification", bad)).toBe("not_confirmable");
    expect(await outcome(A, a, "verification", await w.verification(A, "VERIFIED", false))).toBe("not_confirmable"); // prettier-ignore
    // no address, then one that is set and not checked, whatever the other org has
    await w.address(B, b);
    expect(await outcome(A, a, "verification", x)).toBe("confirmation_email_unchecked");
    await withOrg(
      pgx.app,
      A.org,
      (tx) =>
      queryRows(tx, sql`select set_client_confirmation_email(${a}::uuid, 'a@example.test', ${"d".repeat(64)})`), // prettier-ignore
    );
    expect(await outcome(A, a, "verification", x)).toBe("confirmation_email_unchecked");
    expect(await rows(A.org)).toEqual([]);
    await w.address(A, a);
    // an approver may ask, although only an admin sets the address
    await requested(A, await w.agent(A, "approver"), "verification", x);
    expect(await outcome(A, a, "verification", x)).toBe("confirmation_request_open");
    expect(await rows(A.org)).toHaveLength(1);
    await w.markErased(B.org);
    expect(await outcome(B, b, "verification", await w.verification(A))).toBe("not_found");
  });

  it("a call without the session's org is refused", async () => {
    await expectDbError(
      queryRows(
        pgx.app,
        sql`select * from request_client_confirmation(${randomUUID()}::uuid, 'action', ${randomUUID()}::uuid)`,
      ),
      /one org, in a READ COMMITTED transaction/,
    );
  });

  it("four requests at once leave one; a link that ran out is closed and frees the place", async () => {
    const { A, a } = await ready();
    const x = await w.action(A);
    const got = await Promise.all([1, 2, 3, 4].map(() => outcome(A, a, "action", x)));
    expect(got.sort()).toEqual([
      ...Array<string>(3).fill("confirmation_request_open"),
      "requested",
    ]);
    await w.raw(sql`update confirmation_requests set created_at = created_at - interval '7 days',
                      expires_at = expires_at - interval '7 days' where org_id = ${A.org}::uuid`);
    await requested(A, a, "action", x);
    const all = await rows(A.org);
    expect(all.map((r) => r["status"])).toEqual(["expired", "open"]);
    expect(all[0]?.["events"]).toEqual([
      ["confirmation.requested", a],
      ["confirmation.request_expired", null],
    ]);
  });

  it("a link of a version the receipt has left is voided by the next request; one that still works is not", async () => {
    const { A, B, a, b } = await ready();
    const x = await w.action(A);
    const other = await w.action(A);
    await requested(A, a, "action", x);
    await requested(A, a, "action", other);
    await requested(B, b, "action", await w.action(B));
    await w.setAction(x, "FAILED");
    await w.signAction(A, x, 2);
    await w.setAction(x, "VERIFIED");
    await w.signAction(A, x, 3);
    await requested(A, a, "action", x);
    expect(
      (await rows(A.org)).map((r) => [r["receipt"], r["status"], r["receipt_version"]]),
    ).toEqual([
      [x, "voided", 1],
      [other, "open", 1],
      [x, "open", 3],
    ]);
    expect((await rows(A.org))[0]?.["events"]).toEqual([
      ["confirmation.requested", a],
      ["confirmation.request_voided", null],
    ]);
    expect((await rows(B.org)).map((r) => r["status"])).toEqual(["open"]);
    expect(await outcome(A, a, "action", x)).toBe("confirmation_request_open");
  });

  it("while the client has an active confirmation, the request is of that version, whatever the receipt says", async () => {
    const { A, a } = await ready();
    const x = await w.action(A);
    const first = await requested(A, a, "action", x);
    const c = await w.clientRow(first.requestId);
    // the receipt moves on to version 2 and is no longer VERIFIED: the withdrawal can still be asked
    await w.setAction(x, "FAILED");
    await w.signAction(A, x, 2);
    const second = await requested(A, a, "action", x);
    expect((await rows(A.org)).map((r) => [r["status"], r["receipt_version"]])).toEqual([
      ["used", 1],
      ["open", 1],
    ]);
    await w.clientRow(second.requestId, c);
    // withdrawn: nothing to withdraw, and nothing to confirm until it is VERIFIED again
    expect(await outcome(A, a, "action", x)).toBe("not_confirmable");
    await w.setAction(x, "VERIFIED");
    await w.signAction(A, x, 3);
    await requested(A, a, "action", x);
    expect((await rows(A.org)).at(-1)?.["receipt_version"]).toBe(3);
  });

  it("the 21st request of an org in an hour is refused, also when they come at once; not in another org", async () => {
    const { A, B, a, b } = await ready(true);
    await w.raw(sql`insert into confirmation_requests (id, org_id, verification_id, receipt_version,
          requested_by_user_id, email, email_checked_at, status, created_at, expires_at, closed_at)
        select gen_random_uuid(), ${A.org}::uuid, gen_random_uuid(), 1, ${a}::uuid, 'a@example.test', now(), 'voided',
               now() - interval '50 minutes', now() + interval '1 day', now() from generate_series(1, 18)`);
    const xs = await Promise.all([1, 2, 3].map(() => w.action(A)));
    const got = await Promise.all(xs.map((x) => outcome(A, a, "action", x)));
    expect(got.sort()).toEqual(["rate_limited", "requested", "requested"]);
    await requested(B, b, "action", await w.action(B));
    await w.raw(sql`update confirmation_requests set created_at = created_at - interval '11 minutes'
                     where org_id = ${A.org}::uuid and status = 'voided'`);
    await requested(A, a, "action", await w.action(A));
  });

  it("an address being replaced never gets a request, and a change voids the one before", async () => {
    const { A, a } = await ready();
    const x = await w.verification(A);
    let late: Promise<string> = Promise.resolve("");
    await withOrg(pgx.app, A.org, async (tx) => {
      await queryRows(tx, sql`select set_client_confirmation_email(${a}::uuid, 'new@example.test', ${"e".repeat(64)})`); // prettier-ignore
      late = outcome(A, a, "verification", x);
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(await late).toBe("confirmation_email_unchecked");
    expect(await rows(A.org)).toEqual([]);
  });

  it("the outbox row takes only the steps of a send, and no runtime role reads it", async () => {
    const { A, B, a } = await ready();
    const { requestId } = await requested(A, a, "verification", await w.verification(A));
    const step = (change: SQL) =>
      queryRows(
        pgx.admin,
        sql`update confirmation_request_mails set `
          .append(change)
          .append(sql` where request_id = ${requestId}::uuid`),
      );
    // the outbox row of another tenant's request
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        const [q] = await queryRows<{ id: string }>(
          tx,
          sql`insert into confirmation_requests (id, org_id, verification_id, receipt_version, requested_by_user_id,
                email, email_checked_at, created_at, expires_at)
              values (gen_random_uuid(), ${A.org}::uuid, ${await w.verification(A)}::uuid, 1, ${a}::uuid,
                'a@example.test', now(), now(), now() + interval '7 days') returning id`,
        );
        await queryRows(
          tx,
          sql`insert into confirmation_request_mails (request_id, org_id, next_attempt_at)
                                values (${q?.id ?? ""}::uuid, ${B.org}::uuid, now())`,
        );
      }),
      /organization|same org|cross/i,
    );
    const no = /not a step of an outbox row/;
    await expectDbError(step(sql`status = 'sent', finished_at = now()`), no);
    await expectDbError(step(sql`status = 'unknown', attempt = 2, claimed_at = now()`), no);
    await expectDbError(step(sql`org_id = ${B.org}::uuid`), no);
    await step(sql`status = 'unknown', attempt = 1, claimed_at = now()`);
    await expectDbError(step(sql`status = 'pending'`), /not a step|_shape/);
    await expectDbError(step(sql`status = 'unknown', attempt = 2`), no);
    await step(sql`status = 'retry', reason = 'rate_limited'`);
    await step(sql`status = 'unknown', attempt = 2, claimed_at = now()`);
    await step(sql`finished_at = now(), reason = 'no_answer'`);
    await expectDbError(step(sql`status = 'retry', finished_at = null`), no);
    await expectDbError(queryRows(pgx.admin, sql`delete from confirmation_request_mails`), /never deleted/); // prettier-ignore
    await expectDbError(queryRows(pgx.admin, sql`truncate confirmation_request_mails`), /never deleted/); // prettier-ignore
    for (const db of [pgx.app, pgx.worker])
      await expectDbError(
        withOrg(db, A.org, (tx) => queryRows(tx, sql`select * from confirmation_request_mails`)),
        /permission denied/,
      );
  });
});
