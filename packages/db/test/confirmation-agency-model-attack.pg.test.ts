// REAL POSTGRES. Model attack on the agency's confirm and withdraw (ADR-034 §3.2, DRAFT for January):
// a seeded random walk of people (an approver, an admin, a viewer, a client's own staff with no row
// in the account org, a person of another client, a made-up user), receipts (two of one client, one
// of another), confirms, withdrawals of the right, a stale, a foreign and a made-up id, and a receipt
// that moves on, against a model written from the ADR. Then the races: eight at once.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AgencyConfirmationResult,
  type ConfirmationReceiptKind,
  claimConfirmationMail,
  confirmByLink,
  confirmReceiptAsAgency,
  requestClientConfirmation,
  withOrg,
} from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type Who = "approver" | "admin" | "viewer" | "stranger" | "other" | "made_up";
interface Rx {
  id: string;
  kind: ConfirmationReceiptKind;
  client: Client;
  state: "VERIFIED_SIGNED" | "FAILED_UNSIGNED" | "FAILED_SIGNED" | "VERIFIED_UNSIGNED";
  signed: number;
  active: { id: string; version: number } | null;
  old: string[]; // ids that were withdrawn
}

const reached: Record<string, number> = {}; // what the three walks reached, together

describePg("the agency's confirm and withdraw against a model (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Ag");
  });
  afterAll(async () => {
    await pgx.close();
  });

  async function world() {
    const [A, B] = await w.clients();
    const people: Record<Who, string> = {
      approver: await w.agent(A, "approver"),
      admin: await w.agent(A, "admin"),
      viewer: await w.agent(A, "viewer"),
      stranger: await w.person(A, "approver"), // a row in the client org only
      other: await w.agent(B, "approver"),
      made_up: randomUUID(),
    };
    const mk = (client: Client, kind: ConfirmationReceiptKind, id: string): Rx => ({
      id, kind, client, state: "VERIFIED_SIGNED", signed: 1, active: null, old: [],
    }); // prettier-ignore
    const receipts = [
      mk(A, "action", await w.action(A)),
      mk(A, "verification", await w.verification(A)),
      mk(B, "action", await w.action(B)),
    ];
    return { A, B, people, receipts };
  }

  /** A person's standing in the org of the receipt: B's receipts are B's approver's, nobody else's. */
  const expectedWho = (
    who: Who,
    r: Rx,
    a: Client,
  ): "ok" | "insufficient_role" | "not_agency_member" => {
    if (r.client.org !== a.org) return who === "other" ? "ok" : "insufficient_role";
    return who === "approver" || who === "admin"
      ? "ok"
      : who === "stranger"
        ? "not_agency_member"
        : "insufficient_role";
  };

  const call = (r: Rx, user: string, withdraws: string | null, receiptId = r.id) =>
    withOrg(pgx.app, r.client.org, (tx) =>
      confirmReceiptAsAgency(tx, { userId: user, kind: r.kind, receiptId, withdraws }),
    );

  const dbActive = async (r: Rx) => {
    const rows = await queryRows<{ id: string; v: number }>(
      pgx.admin,
      sql`select c.id, c.receipt_version as v from receipt_confirmations c
           where c.org_id = ${r.client.org}::uuid and c.party = 'agency' and c.withdraws is null
             and (c.action_id = ${r.id}::uuid or c.verification_id = ${r.id}::uuid)
             and not exists (select 1 from receipt_confirmations x where x.withdraws = c.id)`,
    );
    expect(rows.length, "at most one active agency confirmation per receipt").toBeLessThanOrEqual(
      1,
    );
    return rows[0] === undefined ? null : { id: rows[0].id, version: rows[0].v };
  };
  const events = (org: string) =>
    queryRows<{ t: string; n: string }>(
      pgx.admin,
      sql`select type as t, count(*)::text as n from confirmation_events where org_id = ${org}::uuid group by 1`,
    ).then((rows) => Object.fromEntries(rows.map((x) => [x.t, Number(x.n)])));

  async function walk(seed: number, steps: number) {
    let s = seed;
    const rnd = (n: number) => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return Math.floor((s / 2 ** 32) * n); // the high bits: the low bit of this generator alternates
    };
    const { A, people, receipts } = await world();
    const stats: Record<string, number> = {};
    const count = (k: string) => (stats[k] = (stats[k] ?? 0) + 1);
    const tally = new Map<string, { c: number; w: number }>(); // per org
    const log: string[] = [];
    const whos: Who[] = [
      "approver",
      "approver",
      "approver",
      "approver",
      "admin",
      "admin",
      "viewer",
      "stranger",
      "other",
      "made_up",
    ];
    for (let i = 0; i < steps; i++) {
      const r = receipts[rnd(receipts.length)] as Rx;
      const op = ["confirm", "confirm", "withdraw", "withdraw", "move", "ghost"][rnd(6)] as string;
      const who = whos[rnd(whos.length)] as Who;
      log.push(`${i}:${op}:${who}:${r.kind}`);
      const t = tally.get(r.client.org) ?? { c: 0, w: 0 };
      tally.set(r.client.org, t);
      if (op === "move" && r.kind === "action") {
        if (r.state === "VERIFIED_SIGNED") {
          await w.setAction(r.id, "FAILED");
          r.state = "FAILED_UNSIGNED";
        } else if (r.state === "FAILED_UNSIGNED") {
          r.signed += 1;
          await w.signAction(r.client, r.id, r.signed);
          r.state = "FAILED_SIGNED";
        } else if (r.state === "FAILED_SIGNED") {
          await w.setAction(r.id, "VERIFIED");
          r.state = "VERIFIED_UNSIGNED";
        } else {
          r.signed += 1;
          await w.signAction(r.client, r.id, r.signed);
          r.state = "VERIFIED_SIGNED";
        }
      } else if (op === "ghost") {
        const got = await call(r, people[who], null, randomUUID());
        expect(got.outcome, log.join(" ")).toBe(
          expectedWho(who, r, A) === "ok" ? "not_found" : expectedWho(who, r, A),
        );
        count(`ghost:${got.outcome}`);
      } else if (op === "confirm") {
        const person = expectedWho(who, r, A);
        const confirmable = r.state === "VERIFIED_SIGNED";
        // `not_confirmable` before `already_confirmed` when both apply: the ADR does not order the two 409s;
        // this is the behaviour of today, pinned here.
        const expected =
          person !== "ok"
            ? person
            : !confirmable
              ? "not_confirmable"
              : r.active !== null
                ? "already_confirmed"
                : "recorded";
        const got: AgencyConfirmationResult = await call(r, people[who], null);
        expect(got.outcome, log.join(" ")).toBe(expected);
        count(`confirm:${expected}`);
        if (expected === "already_confirmed" && r.active !== null && r.active.version !== r.signed)
          count("confirm:already_confirmed_in_an_older_version");
        if (got.outcome === "recorded") {
          expect(got.receiptVersion, log.join(" ")).toBe(r.signed);
          r.active = { id: got.confirmationId, version: got.receiptVersion };
          t.c += 1;
        }
      } else if (op === "withdraw") {
        const person = expectedWho(who, r, A);
        const pick = rnd(5);
        const target =
          pick === 0 ? r.active?.id ?? randomUUID()
          : pick === 1 ? (r.old[rnd(Math.max(1, r.old.length))] ?? randomUUID())
          : pick === 2 ? (receipts.find((x) => x !== r && x.active)?.active?.id ?? randomUUID())
          : pick === 3 ? randomUUID() : r.active?.id ?? randomUUID(); // prettier-ignore
        const expected =
          person !== "ok"
            ? person
            : r.active !== null && target === r.active.id
              ? "recorded"
              : "not_withdrawable";
        const got = await call(r, people[who], target);
        expect(got.outcome, log.join(" ")).toBe(expected);
        count(`withdraw:${expected}`);
        if (got.outcome === "recorded" && r.active !== null) {
          // the withdrawal is the caller's own row and event, not the confirmer's
          const rows = await queryRows<{ u: string | null; actor: string | null }>(
            pgx.admin,
            sql`select w.user_id::text as u, e.actor_user_id::text as actor
                  from receipt_confirmations w
                  join confirmation_events e on e.confirmation_id = w.id and e.type = 'confirmation.withdrawn'
                 where w.withdraws = ${r.active.id}::uuid`,
          );
          expect(rows, log.join(" ")).toEqual([{ u: people[who], actor: people[who] }]);
          r.old.push(r.active.id);
          r.active = null;
          t.w += 1;
        }
      }
      for (const x of receipts)
        expect(await dbActive(x), `${log.join(" ")} (${x.kind})`).toEqual(x.active);
    }
    for (const [org, t] of tally) {
      const e = await events(org);
      expect(e["confirmation.confirmed"] ?? 0, "one event per confirmation").toBe(t.c);
      expect(e["confirmation.withdrawn"] ?? 0, "one event per withdrawal").toBe(t.w);
    }
    return stats;
  }

  it.each([3, 2026, 25122026])(
    "seed %i: 400 steps agree with the model",
    async (seed) => {
      const stats = await walk(seed, 400);
      for (const [k, n] of Object.entries(stats)) reached[k] = (reached[k] ?? 0) + n;
      expect(stats["confirm:recorded"], "a confirm that records").toBeGreaterThan(0);
      expect(stats["withdraw:recorded"], "a withdrawal that records").toBeGreaterThan(0);
      expect(stats["confirm:already_confirmed"]).toBeGreaterThan(0);
      expect(stats["withdraw:not_withdrawable"]).toBeGreaterThan(0);
      // every kind of refusal and target is reached, and a newer version is confirmed over an older one
      for (const k of [
        "confirm:not_confirmable",
        "confirm:insufficient_role",
        "confirm:not_agency_member",
        "withdraw:insufficient_role",
        "withdraw:not_agency_member",
        "ghost:not_found",
        "ghost:insufficient_role",
        "ghost:not_agency_member",
      ])
        expect(stats[k] ?? 0, `${k} is reached`).toBeGreaterThan(0);
    },
    60_000,
  );

  it("one active confirmation in any version: a newer signed version cannot be confirmed over the older one", async () => {
    const { people, receipts } = await world();
    const r = receipts[0] as Rx;
    const v1 = await call(r, people.approver, null);
    if (v1.outcome !== "recorded") throw new Error(v1.outcome);
    expect(v1.receiptVersion).toBe(1);
    // the receipt moves on: failed, signed again (v2), verified again, signed again (v3)
    await w.setAction(r.id, "FAILED");
    await w.signAction(r.client, r.id, 2);
    await w.setAction(r.id, "VERIFIED");
    await w.signAction(r.client, r.id, 3);
    expect((await call(r, people.admin, null)).outcome).toBe("already_confirmed");
    expect((await dbActive(r))?.version).toBe(1);
    // the older confirmation can be withdrawn although the receipt moved on, and then v3 is confirmable
    const out = await call(r, people.admin, v1.confirmationId);
    expect(out.outcome).toBe("recorded");
    const v3 = await call(r, people.approver, null);
    if (v3.outcome !== "recorded") throw new Error(v3.outcome);
    expect(v3.receiptVersion).toBe(3);
    expect((await dbActive(r))?.id).toBe(v3.confirmationId);
  });

  it("eight confirms at once record one; eight withdrawals of it at once record one", async () => {
    const { people, receipts } = await world();
    const r = receipts[0] as Rx;
    const first = await Promise.all(
      Array.from({ length: 8 }, () => call(r, people.approver, null)),
    );
    expect(first.filter((x) => x.outcome === "recorded")).toHaveLength(1);
    expect(first.filter((x) => x.outcome === "already_confirmed")).toHaveLength(7);
    const id = (first.find((x) => x.outcome === "recorded") as { confirmationId: string })
      .confirmationId;
    const second = await Promise.all(Array.from({ length: 8 }, () => call(r, people.admin, id)));
    expect(second.filter((x) => x.outcome === "recorded")).toHaveLength(1);
    expect(second.filter((x) => x.outcome === "not_withdrawable")).toHaveLength(7);
    r.active = null;
    expect(await dbActive(r)).toBeNull();
    // and confirm against withdraw on a fresh confirmation: the end is one of the two, never both active
    const again = await call(r, people.approver, null);
    if (again.outcome !== "recorded") throw new Error(again.outcome);
    const before = await events(r.client.org);
    const [withdrawals, confirms] = await Promise.all([
      Promise.all(Array.from({ length: 4 }, () => call(r, people.approver, again.confirmationId))),
      Promise.all(Array.from({ length: 4 }, () => call(r, people.admin, null))),
    ]);
    // exactly one withdrawal records; a confirm records only after it, and at most one does
    expect(withdrawals.filter((x) => x.outcome === "recorded")).toHaveLength(1);
    expect(withdrawals.filter((x) => x.outcome === "not_withdrawable")).toHaveLength(3);
    const won = confirms.filter((x) => x.outcome === "recorded");
    expect(won.length).toBeLessThanOrEqual(1);
    expect(confirms.filter((x) => x.outcome === "already_confirmed")).toHaveLength(4 - won.length);
    const end = await dbActive(r); // at most one, asserted inside
    expect(end?.id ?? null).toBe(won[0]?.outcome === "recorded" ? won[0].confirmationId : null);
    const after = await events(r.client.org);
    expect((after["confirmation.withdrawn"] ?? 0) - (before["confirmation.withdrawn"] ?? 0)).toBe(
      1,
    );
    expect((after["confirmation.confirmed"] ?? 0) - (before["confirmation.confirmed"] ?? 0)).toBe(won.length); // prettier-ignore
  });

  it("the client's confirmation is out of the agency's reach, and does not block the agency's own", async () => {
    const { A, people, receipts } = await world();
    const r = receipts[0] as Rx;
    await w.address(A, people.admin, "client@example.test");
    const req = await withOrg(pgx.app, A.org, (tx) =>
      requestClientConfirmation(tx, { userId: people.approver, kind: r.kind, receiptId: r.id }),
    );
    if (req.outcome !== "requested") throw new Error(req.outcome);
    const token = randomBytes(32).toString("hex");
    await claimConfirmationMail(pgx.worker, token);
    const click = await pgx.app.transaction((tx) => confirmByLink(tx, token));
    expect(click).not.toBeNull();
    const [row] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id from receipt_confirmations where org_id = ${A.org}::uuid and party = 'client'`,
    );
    const clientId = row?.id ?? "";
    for (const who of ["approver", "admin"] as const) {
      expect(
        (await call(r, people[who], clientId)).outcome,
        "an agency cannot withdraw the client's statement",
      ).toBe("not_withdrawable");
    }
    const mine = await call(r, people.approver, null);
    expect(mine.outcome).toBe("recorded");
    const [still] = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from receipt_confirmations c where c.org_id = ${A.org}::uuid and c.party = 'client'
            and c.withdraws is null and not exists (select 1 from receipt_confirmations x where x.withdraws = c.id)`,
    );
    expect(still?.n).toBe("1");
  });

  it("the three walks together confirmed a newer version over an older one's active confirmation", () => {
    expect(reached["confirm:already_confirmed_in_an_older_version"] ?? 0).toBeGreaterThan(0);
  });
});
