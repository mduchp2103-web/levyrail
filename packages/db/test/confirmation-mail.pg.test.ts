// REAL POSTGRES: the worker's claim and finish of a link's e-mail (ADR-034 §3.2 step 2, hard rule 5).
// Two agencies with a client org each. The hash is stored with the attempt, a claimed e-mail is never
// claimed again on its own, and only a provable failure for good voids the request.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type ConfirmationMailVerdict,
  claimConfirmationMail,
  finishConfirmationMail,
  requestClientConfirmation,
  withOrg,
} from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("the e-mail of a client's link (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Cm");
  });
  afterAll(async () => {
    await pgx.close();
  });
  // the queue is shared by every org: each case starts with an empty one
  beforeEach(async () => {
    await w.raw(sql`delete from confirmation_request_mails`);
  });

  const hash = () => randomBytes(32).toString("hex");
  const claim = (h = hash()) => claimConfirmationMail(pgx.worker, h);
  const idOf = (m: Awaited<ReturnType<typeof claim>>) =>
    m === null || m === "ended" ? m : m.requestId;
  const claimed = async (h = hash()) => {
    const m = await claim(h);
    if (m === null || m === "ended") throw new Error(`nothing to claim: ${String(m)}`);
    return m;
  };
  const finish = (requestId: string, attempt: number, verdict: ConfirmationMailVerdict) =>
    finishConfirmationMail(pgx.worker, { requestId, attempt, verdict });
  const due = (id: string) =>
    w.raw(sql`update confirmation_request_mails set next_attempt_at = now() where request_id = ${id}::uuid`); // prettier-ignore
  const ask = async (t: Client, user: string, x: string) => {
    const r = await withOrg(pgx.app, t.org, (tx) =>
      requestClientConfirmation(tx, { userId: user, kind: "verification", receiptId: x }),
    );
    if (r.outcome !== "requested") throw new Error(r.outcome);
    return r.requestId;
  };
  const ready = async (t: Client, email: string) => {
    const user = await w.agent(t, "admin");
    await w.address(t, user, email);
    const x = await w.verification(t);
    return { user, x, id: await ask(t, user, x) };
  };
  const state = async (id: string) =>
    (
      await queryRows<Record<string, unknown>>(
        pgx.admin,
        sql`select q.status, q.token_hash as hash, m.status as mail, m.attempt, m.reason,
                   m.finished_at is not null as finished,
                   round(extract(epoch from m.next_attempt_at - now()))::int as wait,
                   (select array_agg(e.type order by e.occurred_at) from confirmation_events e
                     where e.request_id = q.id) as events
              from confirmation_requests q join confirmation_request_mails m on m.request_id = q.id
             where q.id = ${id}::uuid`,
      )
    )[0];

  it("each org's e-mail goes to its own address with its own agency's name, under the given hash", async () => {
    const [A, B] = await w.clients();
    await w.raw(sql`insert into report_branding (org_id, display_name, updated_at, updated_by)
                    values (${B.org}::uuid, 'Studio B', now(), ${await w.agent(B, "admin")}::uuid)`);
    const a = await ready(A, "a@example.test");
    const b = await ready(B, "b@example.test");
    const [h1, h2] = [hash(), hash()];
    const [name] = await queryRows<{ name: string }>(
      pgx.admin,
      sql`select p.name from organizations c join organizations p on p.id = c.parent_org_id where c.id = ${A.org}::uuid`,
    );
    expect(await claim(h1)).toMatchObject({
      requestId: a.id, orgId: A.org, attempt: 1, email: "a@example.test", agencyName: name?.name, withdraws: false }); // prettier-ignore
    expect(await claim(h2)).toMatchObject({
      requestId: b.id, orgId: B.org, attempt: 1, email: "b@example.test", agencyName: "Studio B", withdraws: false }); // prettier-ignore
    expect(await claim()).toBeNull();
    expect(await state(a.id)).toMatchObject({ status: "open", hash: h1, mail: "unknown", attempt: 1, finished: false }); // prettier-ignore
    expect(await state(b.id)).toMatchObject({ status: "open", hash: h2 });
    expect(await finish(a.id, 1, { result: "sent" })).toBe("recorded");
    expect(await state(a.id)).toMatchObject({ status: "open", hash: h1, mail: "sent", reason: null, finished: true }); // prettier-ignore
    expect(await finish(a.id, 1, { result: "failed", reason: "late" })).toBe("stale");
    expect(await finish(b.id, 2, { result: "sent" })).toBe("stale");
    expect(await state(b.id)).toMatchObject({ mail: "unknown", finished: false });
  });

  it("a lost answer is never sent again, and its request stays open", async () => {
    const [A] = await w.clients();
    const lost = await ready(A, "a@example.test");
    const h = hash();
    await claimed(h);
    await due(lost.id);
    expect(await claim()).toBeNull(); // the worker died after the claim
    expect(await finish(lost.id, 1, { result: "unknown", reason: "timeout" })).toBe("recorded");
    await due(lost.id);
    expect(await claim()).toBeNull();
    expect(await state(lost.id)).toMatchObject({ status: "open", hash: h, mail: "unknown", reason: "timeout", events: ["confirmation.requested"] }); // prettier-ignore
  });

  it("a send that provably did not happen is tried again with a new token; the fifth fails for good", async () => {
    const [A] = await w.clients();
    const { id, user, x } = await ready(A, "a@example.test");
    const waits = [30, 120, 480, 1920];
    for (const [i, wait] of waits.entries()) {
      const h = hash();
      expect((await claimed(h)).attempt).toBe(i + 1);
      expect((await state(id))?.["hash"]).toBe(h);
      expect(await finish(id, i + 1, { result: "retry", reason: "rate_limited" })).toBe("recorded");
      const s = await state(id);
      expect(s).toMatchObject({ status: "open", mail: "retry", finished: false });
      expect(Math.abs(Number(s?.["wait"]) - wait)).toBeLessThan(10);
      expect(await claim()).toBeNull();
      await due(id);
    }
    await claimed();
    await finish(id, 5, { result: "retry", reason: "rate_limited", retryAfterSeconds: 60 });
    expect(await state(id)).toMatchObject({
      status: "voided", mail: "failed", attempt: 5, reason: "retries_exhausted",
      events: ["confirmation.requested", "confirmation.request_voided"] }); // prettier-ignore
    // the agency can ask again; the provider's own wait counts when it is longer
    const again = await ask(A, user, x);
    await claimed();
    await finish(again, 1, { result: "retry", reason: "rate_limited", retryAfterSeconds: 3600 });
    expect(Number((await state(again))?.["wait"])).toBeGreaterThan(3500);
  });

  it("an address refused for good voids the request, with its event, and only that one", async () => {
    const [A, B] = await w.clients();
    const a = await ready(A, "a@example.test");
    const b = await ready(B, "b@example.test");
    await claimed();
    await finish(a.id, 1, { result: "failed", reason: "address_refused" });
    expect(await state(a.id)).toMatchObject({
      status: "voided", mail: "failed", reason: "address_refused",
      events: ["confirmation.requested", "confirmation.request_voided"] }); // prettier-ignore
    expect(await state(b.id)).toMatchObject({ status: "open", mail: "pending" });
  });

  it("nothing is sent for a closed request, one that ran out or a locked account", async () => {
    const [A, B] = await w.clients();
    const closed = await ready(A, "a@example.test");
    await withOrg(
      pgx.app,
      A.org,
      (tx) =>
      queryRows(tx, sql`select set_client_confirmation_email(${closed.user}::uuid, 'new@example.test', ${hash()})`), // prettier-ignore
    );
    const old = await ready(B, "b@example.test");
    await w.raw(sql`update confirmation_requests set created_at = created_at - interval '7 days',
                      expires_at = expires_at - interval '7 days' where id = ${old.id}::uuid`);
    const locked = await ask(B, old.user, await w.verification(B));
    await queryRows(pgx.admin, sql`select lock_account(${B.org}::uuid, 'operator', 'test')`);
    // one good e-mail behind them is still found
    const [C] = await w.clients();
    const good = await ready(C, "c@example.test");
    expect([await claim(), await claim(), await claim()]).toEqual(["ended", "ended", "ended"]);
    expect((await claimed()).requestId).toBe(good.id);
    expect(await state(closed.id)).toMatchObject({ status: "voided", mail: "failed", reason: "request_closed", attempt: 0 }); // prettier-ignore
    expect(await state(old.id)).toMatchObject({ status: "open", mail: "failed", reason: "request_closed" }); // prettier-ignore
    expect(await state(locked)).toMatchObject({ status: "voided", mail: "failed", reason: "account_locked", hash: null }); // prettier-ignore
  });

  it("a request made while the client's confirmation is active says that it withdraws", async () => {
    const [A] = await w.clients();
    const a = await ready(A, "a@example.test");
    expect((await claimed()).withdraws).toBe(false);
    await w.clientRow(a.id);
    const again = await ask(A, a.user, a.x);
    expect(await claimed()).toMatchObject({ requestId: again, withdraws: true });
  });

  it("two workers never take one e-mail, and an erasure is waited for without a deadlock", async () => {
    const [A, B] = await w.clients();
    const [A2, B2] = await w.clients();
    const a = await ready(A, "a@example.test");
    const b = await ready(B, "b@example.test");
    const got = await Promise.all([claim(), claim(), claim()]);
    expect(got.map(idOf).filter((x) => x !== null).sort()).toEqual([a.id, b.id].sort()); // prettier-ignore
    // a row another worker holds is passed over, not waited for
    const [d, e] = [await ready(A2, "d@example.test"), await ready(B2, "e@example.test")];
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(
        sql`select 1 from confirmation_request_mails where request_id = ${d.id}::uuid for update`,
      );
      const other = await Promise.race([
        claim(),
        new Promise((r) => setTimeout(r, 2_000, "waited")),
      ]);
      expect(other).toMatchObject({ requestId: e.id });
    });
    expect((await claimed()).requestId).toBe(d.id);
    const c = await ready((await w.clients())[0], "c@example.test");
    const org = (await queryRows<{ o: string }>(pgx.admin, sql`select org_id as o from confirmation_requests where id = ${c.id}::uuid`))[0]?.o; // prettier-ignore
    let late: ReturnType<typeof claim> = Promise.resolve(null);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select erasure_lock(${org ?? ""}::uuid)`);
      let settled = false;
      late = claim().finally(() => (settled = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false); // no address leaves while the account is being erased
      await tx.execute(sql`set local lock_timeout = '500ms'`);
      await tx.execute(
        sql`select 1 from confirmation_requests where id = ${c.id}::uuid for update`,
      );
    });
    expect(idOf(await late)).toBe(c.id);
  });

  it("an e-mail that can never be sent ends alone, so an erasure of two orgs meets no deadlock", async () => {
    const [X, Y] = await w.clients(true);
    const [lo, hi] = X.org < Y.org ? [X, Y] : [Y, X];
    // the higher org first in the queue, both to be ended: the erasure takes the lower gate first
    const first = await ready(hi, "a@example.test");
    const second = await ready(lo, "b@example.test");
    await w.raw(sql`update confirmation_requests set created_at = created_at - interval '7 days',
                      expires_at = expires_at - interval '7 days' where id in (${first.id}::uuid, ${second.id}::uuid)`);
    let got: Promise<unknown> = Promise.resolve();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select erasure_lock(${lo.org}::uuid)`);
      got = claim();
      await new Promise((r) => setTimeout(r, 300));
      await tx.execute(sql`set local lock_timeout = '500ms'`);
      await tx.execute(sql`select erasure_lock(${hi.org}::uuid)`);
    });
    expect(await got).toBe("ended");
    expect((await state(first.id))?.["mail"]).toBe("failed");
    expect((await state(second.id))?.["mail"]).toBe("pending");
  });

  it("an org that has no agency any more does not hold up the queue", async () => {
    const [A, B] = await w.clients();
    const a = await ready(A, "a@example.test");
    const b = await ready(B, "b@example.test");
    await w.raw(sql`update organizations set parent_org_id = null where id = ${A.org}::uuid`);
    expect(await claim()).toBe("ended");
    expect(await state(a.id)).toMatchObject({ status: "voided", mail: "failed", reason: "no_agency", attempt: 0 }); // prettier-ignore
    expect((await claimed()).requestId).toBe(b.id);
  });

  it("refuses a malformed call, and only the worker's role may call", async () => {
    for (const bad of ["", "A".repeat(64), "a".repeat(63)])
      await expectDbError(
        queryRows(pgx.worker, sql`select * from claim_confirmation_mail(${bad})`),
        /the SHA-256 of a token/,
      );
    const [A] = await w.clients();
    const { id } = await ready(A, "a@example.test");
    await claimed();
    const raw = (result: string, reason: string | null, after: number | null) =>
      queryRows(pgx.worker, sql`select finish_confirmation_mail(${id}::uuid, 1, ${result}, ${reason}::text, ${after}::integer)`); // prettier-ignore
    for (const [r, why, after] of [
      ["sent", "x", null],
      ["failed", null, null],
      ["other", "x", null],
      ["failed", "x", 5],
      ["retry", "x", 86_401],
    ] as const)
      await expectDbError(raw(r, why, after), /malformed result/);
    await expectDbError(raw("failed", "550 No such user", null), /_shape/);
    await expectDbError(
      queryRows(pgx.app, sql`select * from claim_confirmation_mail(${hash()})`),
      /permission denied/,
    );
    await expectDbError(
      queryRows(pgx.app, sql`select finish_confirmation_mail(${id}::uuid, 1, 'sent', null, null)`),
      /permission denied/,
    );
  });
});
