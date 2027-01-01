// REAL POSTGRES: the client's link (ADR-034 §3.2 steps 3 to 6, §6 item 12). Two agencies with a client
// org each. The token's hash is the only key: it shows its own allowlist, confirms or withdraws once,
// and every token that no longer works is the same nothing.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type ConfirmationReceiptKind,
  claimConfirmationMail,
  confirmByLink,
  requestClientConfirmation,
  viewConfirmationLink,
  withOrg,
} from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("the client's link (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Cl");
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await w.raw(sql`delete from confirmation_request_mails`);
  });

  const hash = () => randomBytes(32).toString("hex");
  const view = (h: string) => viewConfirmationLink(pgx.app, h);
  const click = (h: string) => pgx.app.transaction((tx) => confirmByLink(tx, h));
  /** Asks for a link of `x` and sends it: the token's hash. */
  const link = async (t: Client, user: string, kind: ConfirmationReceiptKind, x: string) => {
    const r = await withOrg(pgx.app, t.org, (tx) =>
      requestClientConfirmation(tx, { userId: user, kind, receiptId: x }),
    );
    if (r.outcome !== "requested") throw new Error(r.outcome);
    const h = hash();
    const m = await claimConfirmationMail(pgx.worker, h);
    if (m === null || m === "ended" || m.requestId !== r.requestId)
      throw new Error("another e-mail was claimed");
    return h;
  };
  const ready = async () => {
    const [A, B] = await w.clients();
    const [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    await w.address(A, a, "a@example.test");
    await w.address(B, b, "b@example.test");
    return { A, B, a, b };
  };
  const rows = (org: string) =>
    queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select c.party, c.receipt_version as version, c.withdraws is not null as withdrawal, c.user_id,
                 q.status, coalesce(c.action_id, c.verification_id) as receipt,
                 (select array_agg(e.type) from confirmation_events e
                   where e.confirmation_id = c.id and e.actor_user_id is null) as events
            from receipt_confirmations c left join confirmation_requests q on q.id = c.request_id
           where c.org_id = ${org}::uuid order by c.confirmed_at`,
    );

  it("shows the allowlist and changes nothing; the click confirms once, for each kind and org", async () => {
    const { A, B, a, b } = await ready();
    for (const [t, user] of [
      [A, a],
      [B, b],
    ] as const)
      for (const kind of ["action", "verification"] as const) {
        const x = await w[kind](t);
        const h = await link(t, user, kind, x);
        const before = (await rows(t.org)).length;
        const v = await view(h);
        expect(await view(h)).toEqual(v);
        expect(Object.keys(v ?? {}).sort()).toEqual([
          "agencyName",
          "checks",
          "clientConfirmedVersion",
          "targetHost",
          "type",
        ]);
        expect(v?.clientConfirmedVersion).toBeNull();
        expect(JSON.stringify(v)).not.toMatch(new RegExp(`example|${x}|${t.org}|${user}`));
        expect(await rows(t.org)).toHaveLength(before);
        const [got, none] = [await click(h), await click(h)];
        expect(got?.withdrawn).toBe(false);
        expect(none).toBeNull();
        expect(await view(h)).toBeNull();
        expect((await rows(t.org)).slice(before)).toEqual([
          { party: "client", version: 1, withdrawal: false, user_id: null, status: "used", receipt: x, events: ["confirmation.confirmed"] }, // prettier-ignore
        ]);
      }
  });

  it("the database gives the API's role three keys of a check, whatever else the signed bytes hold", async () => {
    const { A, a } = await ready();
    const x = await w.action(A);
    await click(await link(A, a, "action", x));
    const h = await link(A, a, "action", x);
    // the signed bytes of the confirmed version with a check that carries more, and none in another shape
    for (const [checks, shown] of [
      [
        [
          { check: "url", result: "pass", checked_at: "2026-12-25T00:00:00.000Z", evidence: { url: "https://secret.example" } }, // prettier-ignore
          { check: "title", result: "unknown", checked_at: "2026-12-25T00:00:01.000Z" },
        ],
        [
          { check: "url", result: "pass", checked_at: "2026-12-25T00:00:00.000Z" },
          { check: "title", result: "unknown", checked_at: "2026-12-25T00:00:01.000Z" },
        ],
      ],
      [[], []],
    ] as const) {
      await w.raw(sql`with s as (update receipt_signatures
            set payload = convert_to(p.t, 'UTF8'), payload_sha256 = sha256(convert_to(p.t, 'UTF8'))
            from (select jsonb_set(convert_from(payload, 'UTF8')::jsonb, '{verification,checks}', ${JSON.stringify(checks)}::jsonb)::text as t
                    from receipt_signatures where action_id = ${x}::uuid) p
            where action_id = ${x}::uuid returning payload_sha256)
          update receipt_confirmations c set receipt_payload_sha256 = s.payload_sha256 from s where c.action_id = ${x}::uuid`);
      const got = await queryRows<{ checks: unknown }>(
        pgx.app,
        sql`select checks from confirmation_view(${h})`,
      );
      expect(got).toEqual([{ checks: shown }]);
    }
  });

  it("shows the type and the checks of the signed bytes", async () => {
    const { A, a } = await ready();
    for (const [kind, table, id] of [
      ["action", sql`receipt_signatures`, sql`action_id`],
      ["verification", sql`verification_signatures`, sql`verification_id`],
    ] as const) {
      const x = await w[kind](A);
      const v = await view(await link(A, a, kind, x));
      const [p] = await queryRows<{ type: string; checks: unknown }>(
        pgx.admin,
        sql`select p ->> 'type' as type, coalesce(p #> '{verification,checks}', p -> 'checks') as checks
              from (select convert_from(payload, 'UTF8')::jsonb as p from ${table} where ${id} = ${x}::uuid) s`,
      );
      expect(v?.type).toBe(p?.type);
      expect(v?.checks.map((c) => ({ check: c.check, result: c.result, checked_at: c.checkedAt }))).toEqual(p?.checks); // prettier-ignore
    }
  });

  it("shows the bytes of the version it acts on, not of an older one", async () => {
    const { A, a } = await ready();
    const x = await w.action(A);
    await w.raw(sql`update receipt_signatures s set payload = n.p, payload_sha256 = sha256(n.p)
        from (select convert_to(jsonb_set(convert_from(payload, 'UTF8')::jsonb, '{type}', '"old.type"')::text, 'UTF8') as p
                from receipt_signatures where action_id = ${x}::uuid) n where s.action_id = ${x}::uuid`);
    await w.signAction(A, x, 2);
    const v = await view(await link(A, a, "action", x));
    expect(v?.type).toBeDefined();
    expect(v?.type).not.toBe("old.type");
  });

  it("with an active client confirmation the link withdraws it, in the version confirmed, whatever the receipt says", async () => {
    const { A, a } = await ready();
    const x = await w.action(A);
    await click(await link(A, a, "action", x));
    await w.setAction(x, "FAILED");
    await w.signAction(A, x, 2);
    const h = await link(A, a, "action", x);
    expect((await view(h))?.clientConfirmedVersion).toBe(1);
    expect((await click(h))?.withdrawn).toBe(true);
    expect((await rows(A.org)).map((r) => [r["version"], r["withdrawal"], r["events"]])).toEqual([
      [1, false, ["confirmation.confirmed"]],
      [1, true, ["confirmation.withdrawn"]],
    ]);
  });

  it("a receipt that moved on, a voided, an expired, an unsent and an unknown token are the same nothing", async () => {
    const { A, B, a, b } = await ready();
    const nothing = async (h: string) => {
      expect(await view(h)).toBeNull();
      expect(await click(h)).toBeNull();
    };
    const moved = await w.action(A);
    const h1 = await link(A, a, "action", moved);
    await w.signAction(A, moved, 2);
    await nothing(h1);
    const failed = await w.action(A);
    const h2 = await link(A, a, "action", failed);
    await w.setAction(failed, "FAILED");
    await nothing(h2);
    const h3 = await link(A, a, "verification", await w.verification(A));
    const h4 = await link(B, b, "verification", await w.verification(B));
    const h5 = await link(B, b, "verification", await w.verification(B));
    await withOrg(
      pgx.app,
      A.org,
      (tx) =>
      queryRows(tx, sql`select set_client_confirmation_email(${a}::uuid, 'new@example.test', ${hash()})`), // prettier-ignore
    );
    await nothing(h3);
    await w.raw(sql`update confirmation_requests set created_at = created_at - interval '7 days',
                      expires_at = expires_at - interval '7 days' where token_hash = ${h4}`);
    await nothing(h4);
    for (const h of [hash(), "", "null"]) await nothing(h);
    expect(await rows(A.org)).toEqual([]);
    // the other org's change and the other links did not touch this one
    expect((await click(h5))?.withdrawn).toBe(false);
    const x6 = await w.verification(B);
    const h6 = await link(B, b, "verification", x6);
    await click(await link(B, b, "verification", await w.verification(B)));
    const x7 = await w.verification(B);
    await click(await link(B, b, "verification", x7));
    const h7 = await link(B, b, "verification", x7); // would withdraw
    await w.markErased(B.org);
    await nothing(h6);
    await nothing(h7);
  });

  it("two clicks at once record one; a click waits for an address change and then finds nothing", async () => {
    const { A, a } = await ready();
    const h = await link(A, a, "verification", await w.verification(A));
    const got = await Promise.all([click(h), click(h), click(h)]);
    expect(got.filter((x) => x !== null)).toHaveLength(1);
    expect(await rows(A.org)).toHaveLength(1);
    const h2 = await link(A, a, "verification", await w.verification(A));
    let late: ReturnType<typeof click> = Promise.resolve(null);
    await withOrg(pgx.app, A.org, async (tx) => {
      await queryRows(tx, sql`select set_client_confirmation_email(${a}::uuid, 'new@example.test', ${hash()})`); // prettier-ignore
      late = click(h2);
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(await late).toBeNull();
    expect(await rows(A.org)).toHaveLength(1);
  });

  it("a click and an erasure wait for each other without a deadlock", async () => {
    const { A, a } = await ready();
    const h = await link(A, a, "verification", await w.verification(A));
    let late: ReturnType<typeof click> = Promise.resolve(null);
    let settled = false;
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select erasure_lock(${A.org}::uuid)`);
      late = click(h).finally(() => (settled = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false);
      await tx.execute(sql`set local lock_timeout = '500ms'`);
      await tx.execute(sql`select 1 from confirmation_requests where token_hash = ${h} for update`);
    });
    expect((await late)?.withdrawn).toBe(false);
  });

  it("the shared step and the tables behind it stay closed to the API's role", async () => {
    await expectDbError(
      queryRows(pgx.app, sql`select * from confirmation_link(${hash()})`),
      /permission denied/,
    );
    await expectDbError(
      queryRows(pgx.app, sql`select token_hash from confirmation_requests`),
      /permission denied/,
    );
  });
});
