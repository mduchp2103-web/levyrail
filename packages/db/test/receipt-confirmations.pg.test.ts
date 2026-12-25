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
  const close = (id: string, status = "used") =>
    queryRows(
      pgx.admin,
      sql`update confirmation_requests set status = ${status}, closed_at = now() where id = ${id}::uuid`,
    );
  const event = (t: Org, type: string, c: string | null, q: string | null) =>
    queryRows(
      pgx.admin,
      sql`insert into confirmation_events (id, org_id, type, confirmation_id, request_id, occurred_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${type}, ${c}::uuid, ${q}::uuid, '2020-01-01T00:00:00Z')`,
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

  it("two confirmations of one receipt at the same time leave one", async () => {
    const a = await action(A);
    const got = await Promise.allSettled([1, 2, 3, 4].map(() => confirm(A, { action: a })));
    expect(got.filter((g) => g.status === "fulfilled")).toHaveLength(1);
    const v = (await w.create(B)).id;
    const both = await Promise.allSettled([1, 2].map(() => confirm(B, { verification: v })));
    expect(both.filter((g) => g.status === "fulfilled")).toHaveLength(1);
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
    await close(q);
    // a withdrawal names the confirmed version, also when the request was made at a later one
    const q2 = await request(A, { action: a1, version: 2 });
    await confirm(A, { action: a1, party: "client", request: q2, withdraws: c });
    await close(q2);
    await expectDbError(confirm(A, { action: a1, party: "client", request: q2 }), no);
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
        await close(q1);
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
    // not without the marker, even with the erasure's switch on
    const erase = (org: string) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.erasure', 'on', true)`);
        return queryRows<{ r: unknown }>(
          tx,
          sql`select confirmation_erase(array[${org}::uuid]) as r`,
        );
      });
    await expectDbError(erase(X.org), /never change|append-only/);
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
