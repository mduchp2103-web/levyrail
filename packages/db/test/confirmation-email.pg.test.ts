// REAL POSTGRES: the client org's confirmation address (ADR-034 §3.2, §6 item 12). Two agencies with
// a client org each. Set unchecked by an agency admin, checked by its code within 30 minutes and 5
// attempts; a change voids the open requests of that org only; only an admin reads it.
import { createHmac, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  checkClientConfirmationEmail,
  clientConfirmationEmail,
  setClientConfirmationEmail,
  withOrg,
} from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const mac = (code: string) => createHmac("sha256", "test key").update(code).digest("hex");

describePg("the client's confirmation address (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Ce");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const set = (t: Client, userId: string, email = "client@example.test", code = "123456") =>
    withOrg(pgx.app, t.org, (tx) =>
      setClientConfirmationEmail(tx, { userId, email, codeHmac: mac(code) }),
    );
  const check = (t: Client, userId: string, code = "123456") =>
    withOrg(pgx.app, t.org, (tx) =>
      checkClientConfirmationEmail(tx, { userId, codeHmac: mac(code) }),
    );
  const read = (t: Client, userId: string) =>
    withOrg(pgx.app, t.org, (tx) => clientConfirmationEmail(tx, userId));
  const row = async (t: Client) =>
    (
      await queryRows<Record<string, unknown>>(
        pgx.admin,
        sql`select *, extract(epoch from code_expires_at - set_at)::int as ttl
              from client_confirmation_emails where org_id = ${t.org}::uuid`,
      )
    )[0];
  const events = async (t: Client) =>
    (
      await queryRows<{ e: string }>(
        pgx.admin,
        sql`select type || ' ' || coalesce(actor_user_id::text, '-') as e from confirmation_events
             where org_id = ${t.org}::uuid order by occurred_at, type`,
      )
    ).map((r) => r.e);
  /** An open request of `t`, as the request function will write it. */
  const request = async (t: Client, user: string) => {
    const v = await w.verification(t);
    const [r] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into confirmation_requests (id, org_id, verification_id, receipt_version, requested_by_user_id,
            email, email_checked_at, created_at, expires_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${v}::uuid, 1, ${user}::uuid, 'client@example.test',
            now(), now(), now() + interval '7 days') returning id`,
    );
    return r?.id ?? "";
  };
  const status = async (id: string) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select status || ' ' || (closed_at is not null) as s from confirmation_requests where id = ${id}::uuid`,
      )
    )[0]?.s;

  it("is set unchecked, then checked with its code, in each org on its own", async () => {
    const [A, B] = await w.clients();
    const [a, b] = [await w.agent(A, "admin"), await w.holder(B)];
    expect(await read(A, a)).toEqual({ outcome: "ok", email: null, status: "none" });
    expect(await check(A, a)).toBe("code_invalid");
    expect(await set(A, a, "a@example.test")).toBe("set");
    expect(await set(B, b, "b@example.test", "654321")).toBe("set");
    expect(await row(A)).toMatchObject({ set_by_user_id: a, checked_at: null, code_hmac: mac("123456"), ttl: 1800 }); // prettier-ignore
    // B's code is not A's, and A's try counts nothing in B
    expect(await check(A, a, "654321")).toBe("code_invalid");
    expect((await row(B))?.["code_attempts"]).toBe(0);
    expect(await check(A, a)).toBe("checked");
    expect(await read(A, a)).toEqual({ outcome: "ok", email: "a@example.test", status: "checked" });
    expect(await read(B, b)).toEqual({ outcome: "ok", email: "b@example.test", status: "unchecked" }); // prettier-ignore
    expect(await row(A)).toMatchObject({ code_hmac: null });
    // a code works once
    expect(await check(A, a)).toBe("code_invalid");
    expect(await events(A)).toEqual([`confirmation.email_set ${a}`, `confirmation.email_checked ${a}`]); // prettier-ignore
    expect(await events(B)).toEqual([`confirmation.email_set ${b}`]);
  });

  it("five attempts: the fifth still counts, a sixth never does; a new code starts again", async () => {
    const [A, B] = await w.clients();
    for (const t of [A, B]) {
      const user = await w.agent(t, "admin");
      await set(t, user);
      for (let i = 0; i < 4; i++) expect(await check(t, user, "000000")).toBe("code_invalid");
      expect(await check(t, user)).toBe("checked");
      await set(t, user, "other@example.test");
      for (let i = 0; i < 5; i++) expect(await check(t, user, "000000")).toBe("code_invalid");
      expect(await check(t, user)).toBe("code_invalid");
      expect(await read(t, user)).toMatchObject({ status: "unchecked" });
      // the same address, unchecked: a new code, in place of the one that ran out
      expect(await set(t, user, "other@example.test", "777777")).toBe("set");
      expect(await row(t)).toMatchObject({ code_attempts: 0 });
      expect(await check(t, user)).toBe("code_invalid"); // the code before
      expect(await check(t, user, "777777")).toBe("checked");
    }
  });

  it("twenty guesses at once count five, and the right one after them is refused", async () => {
    const [A] = await w.clients();
    const user = await w.agent(A, "admin");
    await set(A, user);
    const got = await Promise.all(Array.from({ length: 20 }, () => check(A, user, "000000")));
    expect(new Set(got)).toEqual(new Set(["code_invalid"]));
    expect((await row(A))?.["code_attempts"]).toBe(5);
    expect(await check(A, user)).toBe("code_invalid");
  });

  it("a code after 30 minutes is refused as a wrong one", async () => {
    const [A] = await w.clients();
    const user = await w.agent(A, "admin");
    await set(A, user);
    await w.raw(sql`update client_confirmation_emails set set_at = set_at - interval '30 minutes',
                      code_expires_at = code_expires_at - interval '30 minutes' where org_id = ${A.org}::uuid`);
    expect(await check(A, user)).toBe("code_invalid");
  });

  it("a change voids every open request of that org, with an event each; the same checked address changes nothing", async () => {
    const [A, B] = await w.clients();
    const [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    for (const [t, u] of [
      [A, a],
      [B, b],
    ] as const) {
      // prettier-ignore
      await set(t, u);
      await check(t, u);
    }
    const [q1, q2, other] = [await request(A, a), await request(A, a), await request(B, b)];
    await w.raw(sql`update confirmation_requests set status = 'used', closed_at = now() where id = ${q2}::uuid`); // prettier-ignore
    const [kept, log] = [await row(A), await events(A)];
    expect(await set(A, a, "client@example.test", "999999")).toBe("unchanged");
    expect([await row(A), await events(A), await status(q1)]).toEqual([kept, log, "open false"]);
    expect(await set(A, a, "new@example.test")).toBe("set");
    expect(await read(A, a)).toMatchObject({ status: "unchecked" });
    expect([await status(q1), await status(q2), await status(other)]).toEqual([
      "voided true",
      "used true",
      "open false",
    ]);
    const voided = await queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select org_id, request_id, actor_user_id from confirmation_events where type = 'confirmation.request_voided'
           and org_id in (${A.org}::uuid, ${B.org}::uuid)`,
    );
    expect(voided).toEqual([{ org_id: A.org, request_id: q1, actor_user_id: a }]);
  });

  it("only an agency admin sets or checks it, and only an admin of the client org reads it", async () => {
    const [A, B] = await w.clients();
    const admin = await w.agent(A, "admin");
    await set(A, admin, "a@example.test");
    const before = await row(A);
    const own = await w.person(A, "admin");
    const people = [
      [await w.agent(A, "approver"), "insufficient_role"],
      [await w.agent(A, "viewer"), "insufficient_role"],
      [await w.agent(B, "admin"), "insufficient_role"],
      [randomUUID(), "insufficient_role"],
      [own, "not_agency_member"],
    ] as const;
    for (const [user, refusal] of people) {
      expect(await set(A, user, "x@example.test")).toBe(refusal);
      expect(await check(A, user)).toBe(refusal);
      if (user !== own) expect(await read(A, user)).toEqual({ outcome: "insufficient_role" });
    }
    expect(await read(A, own)).toMatchObject({ outcome: "ok", email: "a@example.test" });
    expect(await row(A)).toEqual(before);
    for (const db of [pgx.app, pgx.worker]) {
      for (const q of [
        sql`select * from client_confirmation_emails`,
        sql`update client_confirmation_emails set checked_at = now(), code_hmac = null`,
        sql`select confirmation_org_lock(${A.org}::uuid)`,
      ])
        await expectDbError(
          withOrg(db, A.org, (tx) => queryRows(tx, q)),
          /permission denied/,
        );
    }
    // not an address in lower case, or not an HMAC: a database error, nothing stored
    await expect(set(A, admin, "A@example.test")).rejects.toMatchObject({ code: "23514" });
    await expect(
      withOrg(pgx.app, A.org, (tx) =>
        setClientConfirmationEmail(tx, {
          userId: admin,
          email: "a@example.test",
          codeHmac: "123456",
        }),
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await row(A)).toEqual(before);
  });

  it("the read of the address takes no lock: it works in a read-only transaction and beside a change", async () => {
    const [A] = await w.clients();
    const user = await w.agent(A, "admin");
    await set(A, user, "a@example.test");
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from users where org_id = ${A.org}::uuid for update`);
      const got = await withOrg(pgx.app, A.org, async (r) => {
        await r.execute(sql`set transaction read only`);
        await r.execute(sql`set local lock_timeout = '500ms'`);
        return clientConfirmationEmail(r, user);
      });
      expect(got).toEqual({ outcome: "ok", email: "a@example.test", status: "unchecked" });
    });
  });

  it("waits at the erasure's gate without a lock the erasure needs", async () => {
    const [A] = await w.clients();
    const user = await w.agent(A, "admin");
    await set(A, user);
    for (const run of [() => check(A, user), () => set(A, user, "new@example.test")]) {
      let late: Promise<string> = Promise.resolve("");
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select erasure_lock(${A.org}::uuid)`);
        late = run();
        await new Promise((r) => setTimeout(r, 300));
        await tx.execute(sql`set local lock_timeout = '500ms'`);
        await tx.execute(sql`select 1 from users where org_id = ${A.org}::uuid for update`);
        await tx.execute(
          sql`select 1 from client_confirmation_emails where org_id = ${A.org}::uuid for update`,
        );
      });
      expect(await late).toMatch(/^(checked|set)$/);
    }
  });

  it("the erasure deletes it for that org only, and an erased org takes no new one", async () => {
    const [A, B] = await w.clients();
    const [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    await set(A, a);
    await set(B, b);
    const [n] = await queryRows<{ c: Record<string, number> }>(
      pgx.admin,
      sql`select confirmation_erase(array[${A.org}::uuid]) as c`,
    );
    expect(n?.c["client_confirmation_emails_deleted"]).toBe(1);
    expect(await row(A)).toBeUndefined();
    expect(await row(B)).toBeDefined();
    await w.markErased(A.org);
    await expect(set(A, a)).rejects.toMatchObject({ code: "LRE01" });
    expect(await row(A)).toBeUndefined();
  });
});
