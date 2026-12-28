// REAL POSTGRES, C-3 (ADR-034 §3.2): confirming and withdrawing in a loop is bounded. An agency can
// confirm one version of a receipt ten times in 24 hours; a withdrawal is never refused for it. Every
// confirmation is a leaf of the daily anchor, whose cap all orgs share. Two agencies, both kinds.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  CONFIRMATIONS_PER_ORG_PER_DAY,
  CONFIRMATIONS_PER_VERSION_PER_DAY,
  confirmReceiptAsAgency,
  withOrg,
} from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

describePg("the cap on an agency's confirmations of one version (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let A: Client;
  let B: Client;
  let a: string;
  let b: string;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Cc");
    [A, B] = await w.clients();
    [a, b] = [await w.agent(A), await w.agent(B)];
  });
  afterAll(async () => {
    await pgx.close();
  });

  const run = (
    t: Client,
    userId: string,
    kind: "action" | "verification",
    receiptId: string,
    withdraws: string | null = null,
  ) =>
    withOrg(pgx.app, t.org, (tx) =>
      confirmReceiptAsAgency(tx, { userId, kind, receiptId, withdraws }),
    );
  const id = async (...p: Parameters<typeof run>) => {
    const r = await run(...p);
    if (r.outcome !== "recorded") throw new Error(`expected recorded, got ${r.outcome}`);
    return r.confirmationId;
  };
  const counts = async (receipt: string) =>
    (
      await queryRows<{ rows: number; events: number }>(
        pgx.admin,
        sql`select count(*)::int as rows, (select count(*)::int from confirmation_events e
                join receipt_confirmations x on x.id = e.confirmation_id
               where coalesce(x.action_id, x.verification_id) = ${receipt}::uuid) as events
              from receipt_confirmations c where coalesce(c.action_id, c.verification_id) = ${receipt}::uuid`,
      )
    )[0];
  /** Confirms and withdraws until ten confirmations are in; the last one stays active. */
  const fill = async (t: Client, user: string, kind: "action" | "verification", r: string) => {
    let last = await id(t, user, kind, r);
    for (let n = 1; n < 10; n += 1) {
      await id(t, user, kind, r, last);
      last = await id(t, user, kind, r);
    }
    return last;
  };

  it.each(["action", "verification"] as const)(
    "%s: the eleventh confirmation in a day is refused and writes nothing; the withdrawal is not",
    async (kind) => {
      expect(CONFIRMATIONS_PER_VERSION_PER_DAY).toBe(10);
      const [x, y, other] = [await w[kind](A), await w[kind](A), await w[kind](B)];
      const last = await fill(A, a, kind, x);
      // an active one is still named first, and may still be taken back
      expect((await run(A, a, kind, x)).outcome).toBe("already_confirmed");
      await id(A, a, kind, x, last);
      expect(await counts(x)).toEqual({ rows: 20, events: 20 });
      expect((await run(A, a, kind, x)).outcome).toBe("rate_limited");
      expect(await counts(x)).toEqual({ rows: 20, events: 20 });
      // another receipt of the same org, and the other org's, are not touched
      await id(A, a, kind, y);
      await id(B, b, kind, other);
      expect((await run(B, b, kind, x)).outcome).toBe("not_found");
    },
  );

  /** `n` past rows of A's receipt `x`, as `party`, `hours` ago (setup: the triggers are off). */
  const past = (x: string, n: number, party: "agency" | "client", hours: number) =>
    w.raw(sql`insert into receipt_confirmations (id, org_id, verification_id, receipt_version,
          receipt_payload_sha256, party, user_id, request_id, confirmed_at)
        select gen_random_uuid(), ${A.org}::uuid, ${x}::uuid, 1, sha256('x'), ${party},
               case when ${party} = 'agency' then ${a}::uuid end,
               case when ${party} = 'client' then gen_random_uuid() end,
               now() - ${hours} * interval '1 hour' from generate_series(1, ${n}::int)`);

  it("counts one version: a new version of an action has its own ten", async () => {
    const x = await w.action(A);
    await id(A, a, "action", x, await fill(A, a, "action", x));
    expect((await run(A, a, "action", x)).outcome).toBe("rate_limited");
    await w.signAction(A, x, 2);
    await id(A, a, "action", x);
  });

  it("counts no row of the client", async () => {
    const x = await w.verification(A);
    await past(x, 12, "client", 1);
    await id(A, a, "verification", x);
  });

  it("bounds one org over all its receipts, and no other org", async () => {
    expect(CONFIRMATIONS_PER_ORG_PER_DAY).toBe(1000);
    const [x, y] = [await w.verification(A), await w.verification(A)];
    // on another receipt of the org
    await past(y, 1500, "agency", 25);
    await past(y, 1500, "client", 1);
    const open = await id(A, a, "verification", x);
    await past(y, 1000, "agency", 1);
    await id(A, a, "verification", x, open);
    expect((await run(A, a, "verification", x)).outcome).toBe("rate_limited");
    await id(B, b, "verification", await w.verification(B));
    await w.raw(sql`delete from receipt_confirmations where verification_id = ${y}::uuid`);
    await id(A, a, "verification", x);
  });

  it("counts the last 24 hours only", async () => {
    const x = await w.verification(A);
    const last = await fill(A, a, "verification", x);
    await id(A, a, "verification", x, last);
    expect((await run(A, a, "verification", x)).outcome).toBe("rate_limited");
    await w.raw(sql`update receipt_confirmations set confirmed_at = confirmed_at - interval '25 hours'
      where id = (select id from receipt_confirmations where verification_id = ${x}::uuid and withdraws is null
                   order by confirmed_at limit 1)`);
    const again = await id(A, a, "verification", x);
    await id(A, a, "verification", x, again);
    expect((await run(A, a, "verification", x)).outcome).toBe("rate_limited");
  });

  it("holds when many ask at once", async () => {
    const x = await w.verification(B);
    for (let round = 0; round < 6; round += 1) {
      const said = await Promise.all(Array.from({ length: 8 }, () => run(B, b, "verification", x)));
      const won = said.filter((r) => r.outcome === "recorded");
      expect(won).toHaveLength(1);
      if (won[0]?.outcome === "recorded") await id(B, b, "verification", x, won[0].confirmationId);
    }
    for (let n = 6; n < 10; n += 1)
      await id(B, b, "verification", x, await id(B, b, "verification", x));
    const said = await Promise.all(Array.from({ length: 8 }, () => run(B, b, "verification", x)));
    expect(new Set(said.map((r) => r.outcome))).toEqual(new Set(["rate_limited"]));
    expect(await counts(x)).toEqual({ rows: 20, events: 20 });
  });
});
