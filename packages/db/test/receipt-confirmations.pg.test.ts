// REAL POSTGRES: the ledger of confirmations (ADR-034 §3.2, §3.3; plan §7 step 3, part 1). Two
// tenants (A, B), each with its site, an action and a verification. The rows are written here by
// the tables' owner, as the functions of the next migration do; the guards hold for it too.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { startDelegated } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

interface Row {
  org: string;
  action: string | null;
  verification: string | null;
  version: number;
  sha: string | null;
  party: string;
  withdraws: string | null;
  user: string | null;
  request: string | null;
}

describePg("receipt_confirmations and its requests (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let A: Org;
  let B: Org;
  const SHA = "ab".repeat(32);

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Cf");
    [A, B] = await w.pair();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const action = async (t: Org) => (await startDelegated(pgx.app, t, t.keys[0])).action;
  /** The agency's confirmation of `on`, unless `over` says otherwise. Returns its id. */
  const confirm = async (t: Org, over: Partial<Row>, db: Db = pgx.admin) => {
    const r: Row = {
      org: t.org,
      action: null,
      verification: null,
      version: 1,
      sha: SHA,
      party: "agency",
      withdraws: null,
      user: over.party === "client" ? null : t.user,
      request: null,
      ...over,
    };
    const [x] = await queryRows<{ id: string }>(
      db,
      sql`insert into receipt_confirmations (id, org_id, action_id, verification_id, receipt_version,
            receipt_payload_sha256, party, withdraws, user_id, request_id, confirmed_at)
          values (gen_random_uuid(), ${r.org}::uuid, ${r.action}::uuid, ${r.verification}::uuid, ${r.version},
            decode(${r.sha}, 'hex'), ${r.party}, ${r.withdraws}::uuid, ${r.user}::uuid, ${r.request}::uuid,
            '2020-01-01T00:00:00Z') returning id`,
    );
    return x?.id ?? "";
  };
  const request = async (
    t: Org,
    on: { action?: string; verification?: string; version?: number },
    over: {
      org?: string;
      user?: string;
      token?: string | null;
      status?: string;
      checked?: string;
    } = {},
  ) => {
    const [x] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into confirmation_requests (id, org_id, action_id, verification_id, receipt_version,
            requested_by_user_id, email, email_checked_at, token_hash, status, created_at, expires_at, closed_at)
          values (gen_random_uuid(), ${over.org ?? t.org}::uuid, ${on.action ?? null}::uuid,
            ${on.verification ?? null}::uuid, ${on.version ?? 1}, ${over.user ?? t.user}::uuid,
            'client@example.test', ${over.checked ?? "2020-01-01T00:00:00Z"}::timestamptz, ${over.token ?? null}, ${over.status ?? "open"}, now(),
            now() + interval '7 days', ${over.status === undefined ? null : new Date().toISOString()}::timestamptz)
          returning id`,
    );
    return x?.id ?? "";
  };
  const close = (id: string, status = "voided") =>
    queryRows(
      pgx.admin,
      sql`update confirmation_requests set status = ${status}, closed_at = '2001-01-01T00:00:00Z' where id = ${id}::uuid`,
    );
  const event = (
    t: Org,
    type: string,
    c: string | null,
    q: string | null,
    actor: string | null = null,
  ) =>
    queryRows(
      pgx.admin,
      sql`insert into confirmation_events (id, org_id, type, confirmation_id, request_id, actor_user_id, occurred_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${type}, ${c}::uuid, ${q}::uuid, ${actor}::uuid, '2020-01-01T00:00:00Z')`,
    );

  it("keeps one active confirmation per receipt and party; a withdrawal opens the place again", async () => {
    const a = await action(A);
    const first = await confirm(A, { action: a });
    await expectDbError(confirm(A, { action: a }), /has an active confirmation/);
    await expectDbError(confirm(A, { action: a, version: 2 }), /has an active confirmation/);
    // the other tenant's receipt, and the client's side of this one, are their own
    await confirm(B, { action: await action(B) });
    await confirm(A, {
      action: a,
      party: "client",
      request: await request(A, { action: a }),
    });
    const gone = await confirm(A, { action: a, withdraws: first });
    await expectDbError(
      confirm(A, { action: a, withdraws: first }),
      /receipt_confirmations_withdraws_key/,
    );
    await expectDbError(
      confirm(A, { action: a, withdraws: gone }),
      /names a confirmation of the same receipt/,
    );
    await confirm(A, { action: a, version: 2 });
    // the database's clock, never the writer's
    const [t] = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from receipt_confirmations where confirmed_at < now() - interval '1 hour'`,
    );
    expect(t?.n).toBe("0");
  });

  /** Runs `first` and holds it open; `second` must wait for it. Commits `first`, returns `second`. */
  const overlap = async (
    first: (tx: Db) => Promise<unknown>,
    second: (tx: Db) => Promise<unknown>,
  ) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    let ready: () => void = () => undefined;
    const started = new Promise<void>((r) => (ready = r));
    const one = pgx.admin.transaction(async (tx) => {
      await first(tx);
      ready();
      await held;
    });
    await started;
    let settled = false;
    const two = pgx.admin
      .transaction((tx) => second(tx))
      .then(
        () => "stored",
        (e: unknown) => {
          for (let x = e; x instanceof Error; x = x.cause)
            if ("code" in x && typeof x.code === "string") return x.code;
          throw e;
        },
      )
      .finally(() => (settled = true));
    await new Promise((r) => setTimeout(r, 300));
    const waited = !settled;
    release();
    await one;
    return { waited, second: await two };
  };

  it("a second confirmation of one receipt waits for the first, then is refused", async () => {
    for (const on of [{ action: await action(A) }, { verification: (await w.create(A)).id }]) {
      const go = (tx: Db) => confirm(A, on, tx);
      expect(await overlap(go, go)).toEqual({ waited: true, second: "23505" });
    }
    // under a snapshot that cannot see the first, not at all
    const a = await action(B);
    await expectDbError(
      pgx.admin.transaction((tx) => confirm(B, { action: a }, tx), {
        isolationLevel: "repeatable read",
      }),
      /READ COMMITTED/,
    );
  });

  it("an erasure and a client's confirmation wait for each other without a deadlock", async () => {
    const [X] = await w.pair();
    const a = await action(X);
    const q = await request(X, { action: a });
    const got = await overlap(
      async (tx) => {
        await tx.execute(sql`select erasure_lock(${X.org}::uuid)`);
        await new Promise((r) => setTimeout(r, 200));
      },
      (tx) => confirm(X, { action: a, party: "client", request: q }, tx),
    );
    expect(got).toEqual({ waited: true, second: "stored" });
    // the confirmation at the gate holds no lock on the request, which the erasure takes next
    const a2 = await action(X);
    const q2 = await request(X, { action: a2 });
    let two: Promise<unknown> = Promise.resolve();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select erasure_lock(${X.org}::uuid)`);
      two = confirm(X, { action: a2, party: "client", request: q2 });
      await new Promise((r) => setTimeout(r, 300));
      await tx.execute(sql`set local lock_timeout = '500ms'`);
      await tx.execute(sql`select 1 from confirmation_requests where id = ${q2}::uuid for update`);
    });
    await two;
  });

  it("refuses a withdrawal of another party, receipt, version or org", async () => {
    const [a1, a2] = [await action(A), await action(A)];
    const c = await confirm(A, { action: a1 });
    const no = /names a confirmation of the same receipt/;
    await expectDbError(confirm(A, { action: a2, withdraws: c }), no);
    await expectDbError(confirm(A, { action: a1, version: 2, withdraws: c }), no);
    await expectDbError(confirm(A, { action: a1, sha: "cd".repeat(32), withdraws: c }), no);
    await expectDbError(confirm(A, { action: a1, withdraws: randomUUID() }), no);
    await expectDbError(
      confirm(A, {
        action: a1,
        party: "client",
        withdraws: c,
        request: await request(A, { action: a1 }),
      }),
      no,
    );
    const b = await action(B);
    await expectDbError(confirm(B, { action: b, withdraws: c }), no);
  });

  it("a client confirms only through an open request of that receipt and version", async () => {
    const [a1, a2, b] = [await action(A), await action(A), await action(B)];
    const no = /through an open request of this receipt/;
    const q = await request(A, { action: a1 });
    await expectDbError(confirm(A, { action: a2, party: "client", request: q }), no);
    await expectDbError(confirm(A, { action: a1, version: 2, party: "client", request: q }), no);
    await expectDbError(confirm(B, { action: b, party: "client", request: q }), no);
    const c = await confirm(A, { action: a1, party: "client", request: q });
    // a withdrawal names the confirmed version, also when the request was made at a later one
    const q2 = await request(A, { action: a1, version: 2 });
    await confirm(A, { action: a1, party: "client", request: q2, withdraws: c });
    await expectDbError(confirm(A, { action: a1, party: "client", request: q2 }), no);
    // the withdrawal used its link, so the receipt is free for another request; a voided link does nothing
    const status = await queryRows<{ s: string }>(
      pgx.admin,
      sql`select status as s from confirmation_requests where id = ${q2}::uuid`,
    );
    expect(status).toEqual([{ s: "used" }]);
    const q3 = await request(A, { action: a1 });
    await close(q3);
    await expectDbError(confirm(A, { action: a1, party: "client", request: q3 }), no);
    // each party's own column, never the other's
    await expectDbError(confirm(A, { action: a2, party: "client", user: A.user }), /_shape/);
    await expectDbError(confirm(A, { action: a2, user: null }), /_shape/);
  });

  it("marks a client withdrawal through an address checked after the confirmation, and nothing else", async () => {
    const flag = async (id: string) =>
      (
        await queryRows<{ f: boolean }>(
          pgx.admin,
          sql`select address_changed_since_confirmation as f from receipt_confirmations where id = ${id}::uuid`,
        )
      )[0]?.f;
    const later = "2999-01-01T00:00:00Z";
    for (const t of [A, B]) {
      for (const [checked, expected] of [
        [undefined, false],
        [later, true],
      ] as const) {
        const a = await action(t);
        const q1 = await request(t, { action: a }, { checked: later });
        const c = await confirm(t, { action: a, party: "client", request: q1 });
        expect(await flag(c)).toBe(false);
        const q2 = await request(t, { action: a }, checked === undefined ? {} : { checked });
        const back = await confirm(t, { action: a, party: "client", withdraws: c, request: q2 });
        expect(await flag(back)).toBe(expected);
        const own = await confirm(t, { action: a });
        expect(await flag(await confirm(t, { action: a, withdraws: own }))).toBe(false);
      }
      // the writer cannot say it
      const [x] = await queryRows<{ f: boolean }>(
        pgx.admin,
        sql`insert into receipt_confirmations (id, org_id, action_id, receipt_version, receipt_payload_sha256,
              party, user_id, confirmed_at, address_changed_since_confirmation)
            values (gen_random_uuid(), ${t.org}::uuid, ${await action(t)}::uuid, 1, decode(${SHA}, 'hex'),
              'agency', ${t.user}::uuid, now(), true) returning address_changed_since_confirmation as f`,
      );
      expect(x?.f).toBe(false);
    }
  });

  it("each table refuses a row of a wrong shape, by its own constraint", async () => {
    const a = await action(A);
    const q = await request(A, { action: a });
    // the constraints alone: the guards are off
    const broken = async (table: string, id: string, change: string, name: RegExp) =>
      expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`set local session_replication_role = replica`);
          await tx.execute(sql.raw(`update ${table} set ${change} where id = '${id}'`));
        }),
        name,
      );
    const R = "confirmation_requests";
    await broken(R, q, "token_hash = 'x'", /_shape/);
    await broken(R, q, "email = 'A@example.test'", /_shape/);
    await broken(R, q, "email = 'nobody'", /_shape/);
    await broken(R, q, "expires_at = created_at + interval '8 days'", /_shape/);
    await broken(R, q, "status = 'voided'", /_shape/);
    await broken(R, q, "status = 'gone', closed_at = now()", /_status_known/);
    await broken(R, q, "action_id = null", /_receipt/);
    const v = (await w.create(A)).id;
    await request(A, { verification: v });
    await expectDbError(request(A, { verification: v }), /one_open_verification/);
    const c = await confirm(A, { action: a });
    await broken("receipt_confirmations", c, "party = 'x'", /_party_known|_shape/);
    const own = await confirm(A, { action: a, party: "client", request: q });
    await broken("receipt_confirmations", c, `party = 'client', channel = 'email_link', user_id = null, request_id = '${q}'`, /_request_id_key/); // prettier-ignore
    expect(own).not.toBe("");
    await expectDbError(event(A, "confirmation.other", c, null), /_type_known|_refs/);
    await expectDbError(event(A, "confirmation.confirmed", null, q), /_refs/);
    await expectDbError(event(A, "confirmation.requested", c, q), /_refs/);
    await expectDbError(event(A, "confirmation.email_set", null, q), /_refs/);
    await expectDbError(event(A, "confirmation.requested", null, null), /_refs/);
    await event(A, "confirmation.email_set", null, null);
    const [n] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from confirmation_events where occurred_at < now() - interval '1 hour'`,
    );
    expect(n?.n).toBe(0);
    await expectDbError(queryRows(pgx.admin, sql`truncate confirmation_requests cascade`), /never deleted|append-only/); // prettier-ignore
  });

  it("refuses a parent of the other tenant in every reference", async () => {
    const [a, b] = [await action(A), await action(B)];
    const vb = (await w.create(B)).id;
    const no = /organization|same org|cross/i;
    await expectDbError(confirm(A, { action: b }), no);
    await expectDbError(confirm(A, { verification: vb }), no);
    await expectDbError(confirm(A, { action: a, user: B.user }), no);
    await expectDbError(request(A, { action: b }), no);
    await expectDbError(request(A, { verification: vb }), no);
    await expectDbError(request(A, { action: a }, { user: B.user }), no);
    const cb = await confirm(B, { action: b });
    const qb = await request(B, { action: b });
    await expectDbError(event(A, "confirmation.confirmed", cb, null), no);
    await expectDbError(event(A, "confirmation.requested", null, qb), no);
    await expectDbError(event(A, "confirmation.email_set", null, null, B.user), no);
    await event(A, "confirmation.email_set", null, null, A.user);
  });

  it("names exactly one receipt; a verification is version 1; a confirmation names its bytes", async () => {
    const a = await action(A);
    const v = (await w.create(A)).id;
    await expectDbError(confirm(A, { action: a, verification: v }), /_receipt/);
    await expectDbError(confirm(A, { user: A.user }), /one receipt|_receipt/);
    await expectDbError(confirm(A, { verification: v, version: 2 }), /_receipt/);
    await expectDbError(confirm(A, { action: a, version: 0 }), /_receipt/);
    await expectDbError(confirm(A, { action: a, sha: null }), /names the bytes/);
    await expectDbError(confirm(A, { action: a, sha: "ab" }), /_shape/);
  });

  it("a link is used with its confirmation, and only before its 7 days are over", async () => {
    const state = async (id: string) =>
      (
        await queryRows<Record<string, unknown>>(
          pgx.admin,
          sql`select status, extract(epoch from expires_at - created_at)::int as ttl,
                     closed_at > now() - interval '1 hour' as closed_now from confirmation_requests where id = ${id}::uuid`,
        )
      )[0];
    for (const t of [A, B]) {
      const a = await action(t);
      const q = await request(t, { action: a });
      expect(await state(q)).toEqual({ status: "open", ttl: 604800, closed_now: null });
      await expectDbError(close(q, "used"), /used needs its confirmation/);
      await expectDbError(close(q, "expired"), /expired its time/);
      await confirm(t, { action: a, party: "client", request: q });
      expect(await state(q)).toEqual({ status: "used", ttl: 604800, closed_now: true });

      const b = await action(t);
      const old = await request(t, { action: b });
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`update confirmation_requests set created_at = created_at - interval '7 days',
                expires_at = expires_at - interval '7 days' where id = ${old}::uuid`,
        );
      });
      await expectDbError(
        confirm(t, { action: b, party: "client", request: old }),
        /through an open request/,
      );
      await close(old, "expired");
      expect(await state(old)).toMatchObject({ status: "expired", closed_now: true });
    }
  });

  it("one open request per receipt, born without a link; a closed one never changes", async () => {
    const a = await action(A);
    const q = await request(A, { action: a });
    await expectDbError(request(A, { action: a }), /one_open_action/);
    await expectDbError(
      request(A, { action: await action(A) }, { token: "0".repeat(64) }),
      /no link yet/,
    );
    await expectDbError(
      request(A, { action: await action(A) }, { status: "used" }),
      /a new request/,
    );
    const set = (s: ReturnType<typeof sql>) =>
      queryRows(
        pgx.admin,
        sql`update confirmation_requests set `.append(s).append(sql` where id = ${q}::uuid`),
      );
    const token = randomBytes(32).toString("hex");
    await set(sql`token_hash = ${token}`);
    await expectDbError(set(sql`token_hash = null`), /never change/);
    await expectDbError(set(sql`email = 'other@example.test'`), /never change/);
    await expectDbError(set(sql`expires_at = expires_at - interval '1 day'`), /never changes/);
    await expectDbError(set(sql`org_id = ${B.org}::uuid`), /never changes/);
    await close(q, "voided");
    await expectDbError(set(sql`status = 'open', closed_at = null`), /never change/);
    await expectDbError(
      queryRows(pgx.admin, sql`delete from confirmation_requests where id = ${q}::uuid`),
      /never deleted/,
    );
    await request(A, { action: a }); // the place is free again
  });

  it("the app reads its own org's ledger, no address, and writes nothing", async () => {
    const a = await action(A);
    const c = await confirm(A, { action: a });
    await event(A, "confirmation.confirmed", c, null);
    const seen = (org: string, table: string) =>
      withOrg(pgx.app, org, (tx) =>
        queryRows<{ n: string }>(
          tx,
          sql`select count(*)::text as n from `
            .append(sql.raw(table))
            .append(sql` where org_id = ${A.org}::uuid`),
        ),
      ).then((r) => Number(r[0]?.n));
    for (const t of ["receipt_confirmations", "confirmation_events"]) {
      expect(await seen(A.org, t)).toBeGreaterThan(0);
      expect(await seen(B.org, t)).toBe(0);
    }
    for (const db of [pgx.app, pgx.worker]) {
      await expectDbError(
        withOrg(db, A.org, (tx) => queryRows(tx, sql`select email from confirmation_requests`)),
        /permission denied/,
      );
      await expectDbError(
        withOrg(db, A.org, async (tx) => confirm(A, { action: await action(A) }, tx)),
        /permission denied/,
      );
    }
    for (const q of [
      sql`update receipt_confirmations set party = 'client'`,
      sql`delete from receipt_confirmations`,
      sql`truncate receipt_confirmations cascade`,
      sql`update confirmation_events set type = 'confirmation.withdrawn'`,
      sql`delete from confirmation_events`,
      sql`truncate confirmation_events`,
    ])
      await expectDbError(queryRows(pgx.admin, q), /append-only/);
  });

  it("an erasure clears the address, the link and the payload hashes of that org only", async () => {
    const [X, Y] = await w.pair();
    const made = new Map<string, { q: string; c: string }>();
    for (const t of [X, Y]) {
      const a = await action(t);
      const c = await confirm(t, { action: a });
      const q = await request(t, { action: a });
      await queryRows(
        pgx.admin,
        sql`update confirmation_requests set token_hash = ${randomBytes(32).toString("hex")} where id = ${q}::uuid`,
      );
      made.set(t.org, { q, c });
    }
    // each table on its own: not without the marker, even with the erasure's switch on
    const switched = (q: ReturnType<typeof sql>) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.erasure', 'on', true)`);
        return queryRows(tx, q);
      });
    const ids = made.get(X.org);
    const redactQ = sql`update confirmation_requests set email = null, token_hash = null, status = 'voided',
                          closed_at = now() where id = ${ids?.q ?? ""}::uuid`;
    const redactC = sql`update receipt_confirmations set receipt_payload_sha256 = null where id = ${ids?.c ?? ""}::uuid`;
    await expectDbError(switched(redactQ), /never change/);
    await expectDbError(switched(redactC), /append-only/);
    const person = await w.person(X, "owner");
    const [p] = await queryRows<{ person_id: string }>(
      pgx.admin,
      sql`select person_id from users where id = ${person}::uuid`,
    );
    const [out] = await queryRows<{ c: Record<string, number> }>(
      pgx.admin,
      sql`select erasure_apply(${p?.person_id ?? ""}::uuid, array[${X.org}::uuid], 'ops', 'request', '{}'::jsonb) as c`,
    );
    expect(out?.c).toMatchObject({
      confirmation_requests_redacted: 1,
      receipt_confirmations_redacted: 1,
    });
    const state = async (t: Org) => {
      const m = made.get(t.org);
      const [r] = await queryRows<Record<string, unknown>>(
        pgx.admin,
        sql`select q.email, q.token_hash is null as no_link, q.status, c.receipt_payload_sha256 is null as no_sha
            from confirmation_requests q, receipt_confirmations c
            where q.id = ${m?.q ?? ""}::uuid and c.id = ${m?.c ?? ""}::uuid`,
      );
      return r;
    };
    expect(await state(X)).toEqual({ email: null, no_link: true, status: "voided", no_sha: true });
    expect(await state(Y)).toEqual({
      email: "client@example.test",
      no_link: false,
      status: "open",
      no_sha: false,
    });
    const [v] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from confirmation_events where request_id = ${ids?.q ?? ""}::uuid
           and type = 'confirmation.request_voided' and actor_user_id is null`,
    );
    expect(v?.n).toBe(1);
    // an erased org's row changes in nothing else, also with the switch on
    await expectDbError(
      switched(
        sql`update receipt_confirmations set receipt_payload_sha256 = null, receipt_version = 2 where id = ${ids?.c ?? ""}::uuid`,
      ),
      /append-only/,
    );
    await expectDbError(
      switched(
        sql`update confirmation_requests set status = 'used' where id = ${ids?.q ?? ""}::uuid`,
      ),
      /never change/,
    );
    const a = made.get(X.org);
    const [act] = await queryRows<{ action_id: string }>(
      pgx.admin,
      sql`select action_id from receipt_confirmations where id = ${a?.c ?? ""}::uuid`,
    );
    await expectDbError(request(X, { action: act?.action_id ?? "" }), /content_erased/);
    await expectDbError(
      confirm(X, { action: act?.action_id ?? "", withdraws: a?.c ?? "" }),
      /content_erased|same receipt/,
    );
  });
});
