// REAL POSTGRES: the retention of a client's address on a confirmation request (#2646, ADR-034 §3.3).
// Two agencies with a client org each. The sweep clears the address and the link's hash of a request
// whose time is long over, closes an unused one, and changes nothing else.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  authHousekeeping,
  claimConfirmationMail,
  confirmByLink,
  finishConfirmationMail,
  requestClientConfirmation,
  viewConfirmationLink,
  withOrg,
} from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

/** The SQLSTATE a statement fails with, or "ok". */
const sqlstate = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: unknown) => ((e as { cause?: { code?: string } }).cause ?? {}).code,
  );

describePg("the retention of a confirmation request's address (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let A: Client;
  let B: Client;
  const user = new Map<string, string>();

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Cr");
    [A, B] = await w.clients();
    for (const [c, mail] of [
      [A, "a@example.test"],
      [B, "b@example.test"],
    ] as const) {
      const id = await w.agent(c, "admin");
      user.set(c.org, id);
      await w.address(c, id, mail);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A request with its link sent, whose link expired `ago` before now; `click` uses it first. */
  const request = async (c: Client, ago: string | null, click = false) => {
    const receipt = await w.action(c);
    const r = await withOrg(pgx.app, c.org, (tx) =>
      requestClientConfirmation(tx, {
        userId: user.get(c.org) ?? "",
        kind: "action",
        receiptId: receipt,
      }),
    );
    if (r.outcome !== "requested") throw new Error(r.outcome);
    const hash = randomBytes(32).toString("hex");
    const m = await claimConfirmationMail(pgx.worker, hash);
    if (m === null || m === "ended" || m.requestId !== r.requestId) throw new Error("another mail");
    if (click) await pgx.app.transaction((tx) => confirmByLink(tx, hash));
    if (ago !== null) await age(r.requestId, ago);
    return { id: r.requestId, hash };
  };
  /** Moves a request back in time, its guard off: a request cannot be made old otherwise. */
  const age = (id: string, ago: string) =>
    pgx.adminPool.query(`
      begin; set local session_replication_role = replica;
      update confirmation_requests set created_at = now() - interval '${ago}' - interval '7 days',
        expires_at = now() - interval '${ago}', closed_at = closed_at - interval '${ago}' where id = '${id}';
      commit;`);
  const row = async (id: string) => {
    const [r] = await queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select q.email is not null as address, q.token_hash is not null as link, q.status,
                 q.closed_at::text as closed,
                 (select array_agg(e.type order by e.occurred_at, e.type) from confirmation_events e where e.request_id = q.id) as events,
                 (select jsonb_agg(to_jsonb(c)) from receipt_confirmations c where c.request_id = q.id) as confirmation
            from confirmation_requests q where q.id = ${id}::uuid`,
    );
    return r;
  };
  const sweep = () => authHousekeeping(pgx.worker);
  const asked = ["confirmation.requested"];

  it("clears an old request of each org by its own time, and leaves a young and a live one", async () => {
    const old = await request(A, "31 days");
    const young = await request(B, "29 days");
    const live = await request(A, null);
    await sweep();
    expect(await row(old.id)).toMatchObject({ address: false, link: false, status: "expired", events: [...asked, "confirmation.request_expired"] }); // prettier-ignore
    expect((await row(old.id))?.["closed"]).not.toBeNull();
    expect(await row(young.id)).toMatchObject({ address: true, link: true, status: "open", events: asked }); // prettier-ignore
    expect(await viewConfirmationLink(pgx.app, live.hash)).not.toBeNull();
    // the other org's turn comes with its own time
    await age(young.id, "31 days");
    await sweep();
    expect(await row(young.id)).toMatchObject({ address: false, link: false, status: "expired" });
    // nothing more on a later run
    const after = await row(old.id);
    await sweep();
    expect(await row(old.id)).toEqual(after);
  });

  it("a used request keeps its state, its closing time, its confirmation and its events", async () => {
    const used = await request(B, "31 days", true);
    const before = await row(used.id);
    expect(before).toMatchObject({ address: true, link: true, status: "used" });
    expect(before?.["confirmation"]).toHaveLength(1);
    await sweep();
    expect(await row(used.id)).toEqual({ ...before, address: false, link: false });
  });

  it("the guard lets the sweep do only that, and nobody else", async () => {
    const [old, young] = [await request(A, "31 days"), await request(B, "29 days", true)];
    const change = (id: string, set: string, retention = "on") =>
      sqlstate(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`select set_config('levyrail.retention', ${retention}, true)`);
          await tx.execute(
            sql`update confirmation_requests set ${sql.raw(set)} where id = ${id}::uuid`,
          );
        }),
      );
    const clear = "email = null, token_hash = null";
    const done = `${clear}, status = 'expired', closed_at = now()`;
    expect(await change(old.id, done, "off")).toBe("23001");
    expect(await change(young.id, clear)).toBe("23001");
    for (const set of [
      "email = 'other@example.test', token_hash = null, status = 'expired', closed_at = now()",
      "email = null, status = 'expired', closed_at = now()",
      `${clear}, status = 'voided', closed_at = now()`,
      `${clear}, status = 'used', closed_at = now()`,
    ])
      expect([set, await change(old.id, set)]).toEqual([set, "23001"]);
    await age(young.id, "31 days");
    expect(await change(young.id, `${clear}, closed_at = now()`)).toBe("23001");
    expect(await row(old.id)).toMatchObject({ address: true, link: true, status: "open" });
    for (const f of ["confirmation_requests_retire()", "confirmation_address_retention()"])
      for (const role of [pgx.app, pgx.worker])
        expect([f, await sqlstate(role.execute(sql.raw(`select ${f}`)))]).toEqual([f, "42501"]);
  });

  it("does not wait for a request in use or an erasure that runs; the next run takes them", async () => {
    const [busy, erasing, free] = [
      await request(A, "31 days"),
      await request(B, "31 days"),
      await request(A, "31 days"),
    ];
    const [one, two] = [await pgx.adminPool.connect(), await pgx.adminPool.connect()];
    try {
      await one.query("begin");
      await one.query("select 1 from confirmation_requests where id = $1 for update", [busy.id]);
      await two.query("begin");
      await two.query("select 1 from erasure_holds where org_id = $1 for update", [B.org]);
      await sweep();
      expect(await row(free.id)).toMatchObject({ address: false });
      for (const r of [busy, erasing]) expect(await row(r.id)).toMatchObject({ address: true });
    } finally {
      await one.query("rollback");
      await two.query("rollback");
      one.release();
      two.release();
    }
    await sweep();
    for (const r of [busy, erasing]) expect(await row(r.id)).toMatchObject({ address: false });
  });

  it("the mail job of a swept request ends, or records what it knew; the receipt can be asked again", async () => {
    const receipt = await w.action(A);
    const ask = async () => {
      const r = await withOrg(pgx.app, A.org, (tx) =>
        requestClientConfirmation(tx, {
          userId: user.get(A.org) ?? "",
          kind: "action",
          receiptId: receipt,
        }),
      );
      if (r.outcome !== "requested") throw new Error(r.outcome);
      return r.requestId;
    };
    const hash = () => randomBytes(32).toString("hex");
    // swept before its e-mail was ever claimed
    const first = await ask();
    await age(first, "31 days");
    await sweep();
    expect(await claimConfirmationMail(pgx.worker, hash())).toBe("ended");
    expect(await row(first)).toMatchObject({ address: false, link: false, status: "expired" });
    // swept between the claim and its result
    const second = await ask();
    const mail = await claimConfirmationMail(pgx.worker, hash());
    if (mail === null || mail === "ended") throw new Error("no mail");
    await age(second, "31 days");
    await sweep();
    expect(
      await finishConfirmationMail(pgx.worker, {
        requestId: second,
        attempt: mail.attempt,
        verdict: { result: "sent" },
      }),
    ).toBe("recorded");
    const third = await ask();
    expect(await claimConfirmationMail(pgx.worker, hash())).toMatchObject({ requestId: third });
    for (const id of [first, second])
      expect((await row(id))?.["events"]).toEqual([...asked, "confirmation.request_expired"]);
    const foreign = await queryRows(
      pgx.admin,
      sql`select 1 from confirmation_events e join confirmation_requests q on q.id = e.request_id
           where e.org_id <> q.org_id`,
    );
    expect(foreign).toEqual([]);
  });

  it("a voided request keeps its state; an org's erasure and the sweep do not disturb each other", async () => {
    const [voided, swept, other] = [
      await request(A, null),
      await request(A, "31 days"),
      await request(B, "31 days"),
    ];
    await pgx.admin.execute(sql`with gone as (
        update confirmation_requests set status = 'voided', closed_at = now() where id = ${voided.id}::uuid returning id, org_id)
      insert into confirmation_events (id, org_id, type, request_id, occurred_at)
        select gen_random_uuid(), org_id, 'confirmation.request_voided', id, now() from gone`);
    await age(voided.id, "31 days");
    const before = await row(voided.id);
    await sweep();
    expect(await row(voided.id)).toEqual({ ...before, address: false, link: false });
    const [a, b] = [await row(swept.id), await row(other.id)];
    // an erased org is passed over, its rows as the erasure left them
    const late = await request(A, "31 days");
    const held = await row(late.id);
    await pgx.adminPool.query(
      `begin; set local session_replication_role = replica;
       update erasure_holds set erased = true where org_id = '${A.org}'; commit;`,
    );
    await sweep();
    expect(await row(late.id)).toEqual(held);
    await pgx.adminPool.query(
      `begin; set local session_replication_role = replica;
       update erasure_holds set erased = false where org_id = '${A.org}'; commit;`,
    );
    expect([await row(swept.id), await row(other.id)]).toEqual([a, b]);
  });

  it("the setting gives the API's role nothing", async () => {
    const old = await request(A, "31 days");
    const got = await pgx.app.transaction(async (tx) => {
      await tx.execute(sql`select set_config('levyrail.retention', 'on', true)`);
      return [await viewConfirmationLink(tx, old.hash), await confirmByLink(tx, old.hash)];
    });
    expect(got).toEqual([null, null]);
    expect(
      await sqlstate(
        pgx.app.execute(sql`update confirmation_requests set email = null, token_hash = null`),
      ),
    ).toBe("42501");
    expect(await row(old.id)).toMatchObject({ address: true, link: true, status: "open" });
  });
});
