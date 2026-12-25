// REAL POSTGRES. Model attack on the client's link (ADR-034 §3.2): a seeded random walk of
// requests, mail claims, views, clicks, expiries and receipts that move on (failed, signed again,
// verified again), over two agencies and three receipts, against a small model of the rules.
// The model follows the ADR except for two rules that the ADR does not state and that are pinned here
// as today's behaviour (both are for an ADR amendment): a new request voids an open link of another
// version (the ADR's list of what voids a request does not name it), and `confirmation_request_open`
// is answered before `rate_limited`. After every step the database's confirmations per
// receipt, each link's answer and the refusal of every request equal the model's. Views change
// nothing (not the ledger, the events, the requests or their tokens and expiry); a click is
// single-use; the other agency is never touched.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ConfirmationReceiptKind,
  claimConfirmationMail,
  confirmByLink,
  requestClientConfirmation,
  viewConfirmationLink,
  withOrg,
} from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

interface Rx {
  id: string;
  org: string;
  kind: ConfirmationReceiptKind;
  agent: string;
  client: Client;
  /** the model */
  state: "VERIFIED_SIGNED" | "FAILED_UNSIGNED" | "FAILED_SIGNED" | "VERIFIED_UNSIGNED";
  signed: number; // the latest signed version
  active: number | null; // the version of the client's active confirmation
  request: { token: string; version: number; expired: boolean } | null;
}

const reached: Record<string, number> = {}; // what the walks reached, together

describePg("the client's link against a model (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Mw");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const view = (h: string) => viewConfirmationLink(pgx.app, h);
  const click = (h: string) => pgx.app.transaction((tx) => confirmByLink(tx, h));

  async function world(): Promise<Rx[]> {
    const [A, B] = await w.clients();
    const [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    await w.address(A, a, "a@example.test");
    await w.address(B, b, "b@example.test");
    const mk = (client: Client, agent: string, kind: ConfirmationReceiptKind, id: string): Rx => ({
      id, org: client.org, kind, agent, client, state: "VERIFIED_SIGNED", signed: 1, active: null, request: null,
    }); // prettier-ignore
    return [
      mk(A, a, "action", await w.action(A)),
      mk(A, a, "verification", await w.verification(A)),
      mk(B, b, "action", await w.action(B)),
    ];
  }

  const confirmable = (r: Rx) => r.state === "VERIFIED_SIGNED";
  const dbActive = async (r: Rx) => {
    const rows = await queryRows<{ v: number }>(
      pgx.admin,
      sql`select c.receipt_version as v from receipt_confirmations c
           where c.org_id = ${r.org}::uuid and c.party = 'client' and c.withdraws is null
             and (c.action_id = ${r.id}::uuid or c.verification_id = ${r.id}::uuid)
             and not exists (select 1 from receipt_confirmations x where x.withdraws = c.id)`,
    );
    expect(rows.length, "at most one active client confirmation").toBeLessThanOrEqual(1);
    return rows[0]?.v ?? null;
  };
  const dbCount = (org: string) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from receipt_confirmations where org_id = ${org}::uuid`,
    ).then((x) => Number(x[0]?.n));

  /** Everything a view must leave alone: the ledger, the events, and each request with its token and expiry. */
  const snapshot = async (org: string) =>
    JSON.stringify([
      await queryRows(
        pgx.admin,
        sql`select id, type from confirmation_events where org_id = ${org}::uuid order by id`,
      ),
      await queryRows(
        pgx.admin,
        sql`select id, status, token_hash::text as t, expires_at::text as e from confirmation_requests
             where org_id = ${org}::uuid order by id`,
      ),
      await queryRows(
        pgx.admin,
        sql`select id from receipt_confirmations where org_id = ${org}::uuid order by id`,
      ),
    ]);

  async function walk(seed: number, steps: number) {
    let s = seed;
    const rnd = (n: number) => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return Math.floor((s / 2 ** 32) * n); // the high bits: the low bit of this generator alternates
    };
    const R = await world();
    const moveOnce = async (r: Rx) => {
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
    };
    const created: Record<string, number> = {}; // requests created per org, none older than an hour here
    const log: string[] = [];
    const seen = new Set<string>();
    const staleTokens: string[] = [];
    const stats: Record<string, number> = {};
    const count = (k: string) => {
      stats[k] = (stats[k] ?? 0) + 1;
    };
    for (let i = 0; i < steps; i++) {
      const r = R[rnd(R.length)] as Rx;
      const op = ["request", "request", "click", "view", "expire", "move", "cycle", "stale"][
        rnd(8)
      ] as string;
      seen.add(op);
      log.push(`${i}:${op}:${r.kind}`);
      if (op === "request") {
        // the model of §3.2 (the order of the open link and the limit is today's behaviour, see the header)
        const act = r.active;
        const version = act ?? r.signed;
        if (r.request !== null && (r.request.expired || r.request.version !== version)) {
          staleTokens.push(r.request.token); // dropped when this request replaces it: it opens nothing again
          r.request = null;
        }
        const expected =
          !confirmable(r) && act === null
            ? "not_confirmable"
            : r.request !== null
              ? "confirmation_request_open"
              : (created[r.org] ?? 0) >= 20
                ? "rate_limited"
                : "requested";
        const got = await withOrg(pgx.app, r.org, (tx) =>
          requestClientConfirmation(tx, { userId: r.agent, kind: r.kind, receiptId: r.id }),
        );
        expect(got.outcome, log.join(" ")).toBe(expected);
        count(`request:${expected}`);
        if (got.outcome === "requested") {
          created[r.org] = (created[r.org] ?? 0) + 1;
          const token = randomBytes(32).toString("hex");
          const m = await claimConfirmationMail(pgx.worker, token);
          if (m === null || m === "ended" || m.requestId !== got.requestId)
            throw new Error("claim");
          expect(m.withdraws, log.join(" ")).toBe(act !== null);
          r.request = { token, version, expired: false };
        }
      } else if (op === "expire" && r.request !== null) {
        await w.raw(
          sql`update confirmation_requests set expires_at = created_at + interval '1 millisecond'
               where org_id = ${r.org}::uuid and status = 'open' and (action_id = ${r.id}::uuid or verification_id = ${r.id}::uuid)`,
        );
        r.request.expired = true;
      } else if ((op === "move" || op === "cycle") && r.kind === "action") {
        // "cycle": failed, signed, verified, signed: the receipt is confirmable again at a newer version
        do await moveOnce(r);
        while (op === "cycle" && r.state !== "VERIFIED_SIGNED");
      } else if (op === "stale" && staleTokens.length > 0) {
        // a token that was used or voided is the same nothing, however often it is asked
        const t = staleTokens[rnd(staleTokens.length)] as string;
        expect(await view(t), log.join(" ")).toBeNull();
        expect(await click(t), log.join(" ")).toBeNull();
      } else if ((op === "click" || op === "view") && r.request !== null) {
        const q = r.request;
        const act = r.active;
        const version = act ?? r.signed;
        const works = !q.expired && q.version === version && (act !== null || confirmable(r));
        const before = await dbCount(r.org);
        const snap = await snapshot(r.org);
        if (!q.expired && q.version !== version && confirmable(r))
          count(`${op}:an_older_link_of_a_receipt_that_is_confirmable_again`);
        if (op === "view") {
          const v = await view(q.token);
          count(`view:${works ? "open" : "nothing"}`);
          expect(v !== null, log.join(" ")).toBe(works);
          if (v !== null) expect(v.clientConfirmedVersion, log.join(" ")).toBe(act);
          expect(await dbCount(r.org), "a view writes nothing").toBe(before);
          expect(await snapshot(r.org), "a view changes no event, request, token or expiry").toBe(
            snap,
          );
        } else {
          const got = await click(q.token);
          expect(got !== null, log.join(" ")).toBe(works);
          count(`click:${works ? (act !== null ? "withdraw" : "confirm") : "nothing"}`);
          if (got !== null) {
            expect(got.withdrawn, log.join(" ")).toBe(act !== null);
            r.active = act !== null ? null : r.signed;
            expect(await dbCount(r.org)).toBe(before + 1);
            staleTokens.push(q.token);
            r.request = null; // used
          } else expect(await dbCount(r.org)).toBe(before);
        }
      }
      for (const x of R)
        expect(await dbActive(x), `${log.join(" ")} (receipt ${x.kind} of ${x.org})`).toBe(
          x.active,
        );
    }
    return { seen, stats };
  }

  it.each([11, 2026, 25122026])(
    "seed %i: 400 steps agree with the model",
    async (seed) => {
      const { seen, stats } = await walk(seed, 400);
      for (const [k, n] of Object.entries(stats)) reached[k] = (reached[k] ?? 0) + n;
      // the walk reaches the rules it is meant to test
      expect(stats["click:confirm"], "a click that confirms").toBeGreaterThan(0);
      expect(stats["request:requested"], "a link asked for").toBeGreaterThan(2);
      expect(stats["click:nothing"], "a click that finds nothing").toBeGreaterThan(0);
      expect([...seen].sort()).toEqual([
        "click",
        "cycle",
        "expire",
        "move",
        "request",
        "stale",
        "view",
      ]);
    },
    120_000,
  );

  it("a long walk reaches the hourly limit of 20 links per org, and still agrees", async () => {
    const { stats } = await walk(77, 420);
    expect(stats["request:rate_limited"], "the limit is reached").toBeGreaterThan(0);
  }, 120_000);

  it("the three walks together opened an old link of a receipt that is confirmable again, and it opened nothing", () => {
    for (const k of [
      "view:an_older_link_of_a_receipt_that_is_confirmable_again",
      "click:an_older_link_of_a_receipt_that_is_confirmable_again",
      "view:open",
    ])
      expect(reached[k] ?? 0, `${k} is reached (${JSON.stringify(reached)})`).toBeGreaterThan(0);
  });

  it("a link made for version 1 shows and confirms nothing once the receipt is verified again at version 3", async () => {
    const R = await world();
    for (const r of [R[0], R[2]] as Rx[]) {
      const got = await withOrg(pgx.app, r.org, (tx) =>
        requestClientConfirmation(tx, { userId: r.agent, kind: r.kind, receiptId: r.id }),
      );
      if (got.outcome !== "requested") throw new Error(got.outcome);
      const token = randomBytes(32).toString("hex");
      const m = await claimConfirmationMail(pgx.worker, token);
      if (m === null || m === "ended" || m.requestId !== got.requestId) throw new Error("claim");
      expect(await view(token)).not.toBeNull();
      // the receipt moves on: failed, signed as failed (2), verified again, signed (3)
      await w.setAction(r.id, "FAILED");
      await w.signAction(r.client, r.id, 2);
      await w.setAction(r.id, "VERIFIED");
      await w.signAction(r.client, r.id, 3);
      const before = await dbCount(r.org);
      expect(await view(token), "the content the client was told about is gone").toBeNull();
      expect(await click(token)).toBeNull();
      expect(await dbCount(r.org)).toBe(before);
      expect(await dbActive(r)).toBeNull();
    }
  });

  it("forged and odd tokens are the same nothing and write nothing", async () => {
    const R = await world();
    const x = R[0] as Rx;
    const asked = await withOrg(pgx.app, x.org, (tx) =>
      requestClientConfirmation(tx, { userId: x.agent, kind: x.kind, receiptId: x.id }),
    );
    if (asked.outcome !== "requested") throw new Error(asked.outcome);
    const open = randomBytes(32).toString("hex");
    const claimed = await claimConfirmationMail(pgx.worker, open);
    if (claimed === null || claimed === "ended" || claimed.requestId !== asked.requestId)
      throw new Error("claim");
    const before = await dbCount(x.org);
    const odd = [
      open.toUpperCase(), // an open token in another case is not the token
      ` ${open}`,
      `${open} `,
      "", "0".repeat(64), "f".repeat(64), "A".repeat(64), " " + "a".repeat(63), "a".repeat(63), "a".repeat(65),
      "a".repeat(100_000), "'; delete from receipt_confirmations; --", "%", "\u0000", "é".repeat(32),
      randomBytes(32).toString("base64"), randomBytes(32).toString("hex").toUpperCase(),
    ]; // prettier-ignore
    for (const t of odd) {
      const answers: unknown[] = [];
      for (const ask of [view, click]) {
        try {
          answers.push(await ask(t));
        } catch (e) {
          // acceptable only for text the database cannot hold at all (a NUL byte)
          answers.push((e as Error).message.slice(0, 60));
          expect(t, "a token the database can hold must not raise").toContain("\u0000");
        }
      }
      for (const a of answers) expect(a === null || typeof a === "string").toBe(true);
    }
    expect(await dbCount(x.org)).toBe(before);
  });
});
