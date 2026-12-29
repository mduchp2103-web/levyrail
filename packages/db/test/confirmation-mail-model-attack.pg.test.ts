// REAL POSTGRES. Model attack on the link e-mail's outbox (ADR-034 §3.2, hard rule 5): requests, claims by the worker, answers (sent, retry, unknown, failed, and answers for the
// wrong attempt), the waiting of a retry, an expiry, and the old links, against a model. What is held:
// a mail whose answer was lost or that was sent is never claimed again; only a provable "not sent"
// is tried again, and a fifth one ends it; a refused or ended mail voids its request so that the
// agency can ask again; the old token of an earlier attempt opens nothing; and many workers at once
// take each mail once. Three oracle rules come from the code, not from the ADR, and are pinned as
// today's behaviour: the word `stale` for an answer that is not for the current attempt, `ended` for a
// claim of a closed request, and the reason `retries_exhausted`. Not modelled here (the sibling
// `confirmation-mail.pg.test.ts` has them): a changed address, a locked org, an org without an agency.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type ConfirmationMailVerdict,
  claimConfirmationMail,
  finishConfirmationMail,
  requestClientConfirmation,
  viewConfirmationLink,
  withOrg,
} from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type MailState = "pending" | "retry" | "unknown" | "sent" | "failed";
interface Req {
  id: string;
  org: string;
  receipt: string;
  /** the model */
  status: "open" | "voided" | "expired";
  mail: MailState;
  attempt: number;
  due: boolean; // pending, or a retry whose time has come
  tokens: string[]; // hashes, the last is the current one
}

describePg("the link e-mail's outbox against a model (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Ml");
  });
  afterAll(async () => {
    await pgx.close();
  });

  // leftovers of one case must not be due in the next
  beforeEach(async () => {
    await w.raw(sql`update confirmation_request_mails set status = 'failed', reason = 'closed_by_test', finished_at = now()
                     where status in ('pending', 'retry', 'unknown') and finished_at is null`);
  });

  const hash = () => createHash("sha256").update(randomBytes(16)).digest("hex");

  async function world(perClient: number) {
    const [A, B] = await w.clients();
    const out: { client: Client; agent: string; receipts: string[] }[] = [];
    for (const c of [A, B]) {
      const agent = await w.agent(c, "approver");
      await w.address(c, await w.agent(c, "admin"), "client@example.test");
      const receipts: string[] = [];
      for (let i = 0; i < perClient; i++) receipts.push(await w.action(c));
      out.push({ client: c, agent, receipts });
    }
    return out;
  }

  const rows = () =>
    queryRows<{
      id: string;
      org: string;
      q: string;
      m: string;
      attempt: number;
      th: string | null;
      reason: string | null;
    }>(
      pgx.admin,
      sql`select q.id, q.org_id as org, q.status as q, m.status as m, m.attempt, q.token_hash as th, m.reason
            from confirmation_requests q join confirmation_request_mails m on m.request_id = q.id`,
    );
  /** Only the requests the model calls due can be taken; everything else is a day away. */
  const setDue = async (all: Req[]) => {
    for (const r of all)
      if (r.mail === "pending" || r.mail === "retry")
        await w.raw(
          sql`update confirmation_request_mails set next_attempt_at = ${r.due ? sql`now() - interval '1 second'` : sql`now() + interval '1 day'`}
               where request_id = ${r.id}::uuid`,
        );
  };

  async function walk(seed: number, steps: number) {
    let s = seed;
    const rnd = (n: number) => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return Math.floor((s / 2 ** 32) * n);
    };
    const W = await world(5);
    const reqs: Req[] = [];
    const created = new Map<string, number>(); // requests made per org; the walk is far inside one hour
    const stats: Record<string, number> = {};
    const count = (k: string) => (stats[k] = (stats[k] ?? 0) + 1);
    const log: string[] = [];
    for (let i = 0; i < steps; i++) {
      const op = ["request", "claim", "claim", "finish", "finish", "wait", "expire", "old"][
        rnd(8)
      ] as string;
      log.push(`${i}:${op}`);
      count(op);
      if (op === "request") {
        const c = W[rnd(2)] as (typeof W)[number];
        const receipt = c.receipts[rnd(c.receipts.length)] as string;
        const got = await withOrg(pgx.app, c.client.org, (tx) =>
          requestClientConfirmation(tx, { userId: c.agent, kind: "action", receiptId: receipt }),
        );
        // the model: an open request of the receipt, then the hourly limit of 20, then a new request
        const open = reqs.some((r) => r.receipt === receipt && r.status === "open");
        const expected = open
          ? "confirmation_request_open"
          : (created.get(c.client.org) ?? 0) >= 20
            ? "rate_limited"
            : "requested";
        expect(got.outcome, log.join(" ")).toBe(expected);
        count(`request:${expected}`);
        if (got.outcome === "requested") {
          created.set(c.client.org, (created.get(c.client.org) ?? 0) + 1);
          reqs.push({
            id: got.requestId,
            org: c.client.org,
            receipt,
            status: "open",
            mail: "pending",
            attempt: 0,
            due: true,
            tokens: [],
          });
        }
      } else if (op === "wait") {
        for (const r of reqs) if (r.mail === "retry") r.due = true;
      } else if (op === "expire" && reqs.length > 0) {
        const r = reqs[rnd(reqs.length)] as Req;
        if (r.status === "open") {
          await w.raw(
            sql`update confirmation_requests set expires_at = created_at + interval '1 millisecond' where id = ${r.id}::uuid`,
          );
          r.status = "expired"; // a lazily noticed expiry: the status word changes only when something looks
        }
      } else if (op === "old" && reqs.length > 0) {
        const r = reqs[rnd(reqs.length)] as Req;
        for (const [k, t] of r.tokens.entries()) {
          const v = await viewConfirmationLink(pgx.app, t);
          const current = k === r.tokens.length - 1;
          const works = current && r.status === "open";
          expect(
            v !== null,
            `${log.join(" ")}: token ${String(k)} of ${String(r.tokens.length)}, ${r.status}`,
          ).toBe(works);
        }
        count("old:checked");
      } else if (op === "claim") {
        // one due mail at a time, so that which one is claimed is the model's, not the database's
        const dueOnes = reqs.filter((r) => r.due && (r.mail === "pending" || r.mail === "retry"));
        const focus = dueOnes.length > 0 ? (dueOnes[rnd(dueOnes.length)] as Req) : undefined;
        for (const r of reqs)
          r.due = r === focus || !(r.mail === "pending" || r.mail === "retry") ? r.due : false;
        // the others wait a day, the focus is due; the model remembers who was really due
        const real = new Map(dueOnes.map((r) => [r.id, true]));
        await setDue(reqs);
        const th = hash();
        const got = await claimConfirmationMail(pgx.worker, th);
        if (focus === undefined) {
          expect(got, `${log.join(" ")}: nothing is due`).toBeNull();
        } else if (focus.status !== "open") {
          expect(got, `${log.join(" ")}: a closed or expired request is ended, never sent`).toBe(
            "ended",
          );
          focus.mail = "failed";
          count("claim:ended");
        } else {
          if (got === null || got === "ended")
            throw new Error(`${log.join(" ")}: expected a claim, got ${String(got)}`);
          expect(got.requestId).toBe(focus.id);
          expect(got.attempt, log.join(" ")).toBe(focus.attempt + 1);
          focus.attempt += 1;
          focus.mail = "unknown";
          focus.tokens.push(th);
          count("claim:claimed");
        }
        for (const r of reqs)
          if (real.has(r.id) && (r.mail === "pending" || r.mail === "retry")) r.due = true;
      } else if (op === "finish" && reqs.length > 0) {
        const r = reqs[rnd(reqs.length)] as Req;
        const attempt = [r.attempt, r.attempt, r.attempt, r.attempt - 1, r.attempt + 1, 0][
          rnd(6)
        ] as number;
        const verdict = [
          { result: "sent" },
          {
            result: "retry",
            reason: "timeout_before_connect",
            retryAfterSeconds: rnd(3) === 0 ? 3 : undefined,
          },
          { result: "retry", reason: "timeout_before_connect" },
          { result: "unknown", reason: "no_answer_recorded" },
          { result: "failed", reason: "address_refused" },
        ][rnd(5)] as ConfirmationMailVerdict;
        const proper = r.mail === "unknown" && attempt === r.attempt;
        const got = await finishConfirmationMail(pgx.worker, { requestId: r.id, attempt, verdict });
        expect(
          got,
          `${log.join(" ")}: ${verdict.result} for attempt ${String(attempt)} of ${String(r.attempt)}, ${r.mail}`,
        ).toBe(proper ? "recorded" : "stale");
        count(`finish:${proper ? verdict.result : "stale"}`);
        if (proper) {
          if (verdict.result === "sent") r.mail = "sent";
          else if (verdict.result === "unknown") r.mail = "unknown_final" as MailState;
          else if (verdict.result === "failed" || r.attempt >= 5) {
            r.mail = "failed";
            if (r.status === "open") r.status = "voided";
          } else {
            r.mail = "retry";
            r.due = false;
          }
        }
      }
      // the database agrees with the model, step by step
      const now = await rows();
      for (const r of reqs) {
        const d = now.find((x) => x.id === r.id);
        expect(d, log.join(" ")).toBeDefined();
        const mailNow = r.mail === ("unknown_final" as MailState) ? "unknown" : r.mail;
        expect(d?.m, `${log.join(" ")}: mail of ${r.id}`).toBe(mailNow);
        expect(d?.attempt, `${log.join(" ")}: attempt of ${r.id}`).toBe(r.attempt);
        if (r.status === "voided") expect(d?.q, log.join(" ")).toBe("voided");
        else expect(["open", "expired"], log.join(" ")).toContain(d?.q);
        if (r.tokens.length > 0) expect(d?.th, log.join(" ")).toBe(r.tokens[r.tokens.length - 1]);
      }
    }
    return stats;
  }

  it.each([5, 2026, 25122026])(
    "seed %i: 250 steps agree with the model",
    async (seed) => {
      const stats = await walk(seed, 250);
      expect(stats["claim:claimed"]).toBeGreaterThan(3);
      expect(stats["finish:retry"]).toBeGreaterThan(0);
      expect(
        stats["request:confirmation_request_open"],
        "an open request refuses a second",
      ).toBeGreaterThan(0);
      expect(
        stats["request:requested"],
        "a request is made after an earlier one ended",
      ).toBeGreaterThan(4);
    },
    60_000,
  );

  it("a mail whose answer is lost is claimed once, never again, whatever the clock", async () => {
    const [c] = await world(1);
    const { client, agent, receipts } = c as { client: Client; agent: string; receipts: string[] };
    const q = await withOrg(pgx.app, client.org, (tx) =>
      requestClientConfirmation(tx, {
        userId: agent,
        kind: "action",
        receiptId: receipts[0] as string,
      }),
    );
    if (q.outcome !== "requested") throw new Error(q.outcome);
    const first = await claimConfirmationMail(pgx.worker, hash());
    expect(first).toMatchObject({ requestId: q.requestId, attempt: 1 });
    for (let i = 0; i < 5; i++) {
      // the clock runs on: the time to retry has long passed, and so has the claim itself (a lease)
      await w.raw(
        sql`update confirmation_request_mails set next_attempt_at = now() - interval '10 days',
                   claimed_at = now() - interval '10 days' where request_id = ${q.requestId}::uuid`,
      );
      expect(
        await claimConfirmationMail(pgx.worker, hash()),
        "an unknown send is never sent again",
      ).toBeNull();
    }
  });

  it("five provable non-sends end the mail, void the request, and the agency can ask again; the old tokens open nothing", async () => {
    const [c] = await world(1);
    const { client, agent, receipts } = c as { client: Client; agent: string; receipts: string[] };
    const ask = () =>
      withOrg(pgx.app, client.org, (tx) =>
        requestClientConfirmation(tx, {
          userId: agent,
          kind: "action",
          receiptId: receipts[0] as string,
        }),
      );
    const q = await ask();
    if (q.outcome !== "requested") throw new Error(q.outcome);
    const tokens: string[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      await w.raw(sql`update confirmation_request_mails set next_attempt_at = now() - interval '1 second'
                       where request_id = ${q.requestId}::uuid and status in ('pending', 'retry')`);
      const th = hash();
      const got = await claimConfirmationMail(pgx.worker, th);
      expect(got, `attempt ${String(attempt)}`).toMatchObject({ requestId: q.requestId, attempt });
      tokens.push(th);
      // a link of an earlier attempt opens nothing once a new one is made
      for (const old of tokens.slice(0, -1))
        expect(await viewConfirmationLink(pgx.app, old)).toBeNull();
      expect(await viewConfirmationLink(pgx.app, th)).not.toBeNull();
      expect(await ask(), "the request is open meanwhile").toMatchObject({
        outcome: "confirmation_request_open",
      });
      expect(
        await finishConfirmationMail(pgx.worker, {
          requestId: q.requestId,
          attempt,
          verdict: { result: "retry", reason: "timeout_before_connect" },
        }),
      ).toBe("recorded");
    }
    const [m] = await queryRows<{ status: string; reason: string }>(
      pgx.admin,
      sql`select status, reason from confirmation_request_mails where request_id = ${q.requestId}::uuid`,
    );
    expect(m).toEqual({ status: "failed", reason: "retries_exhausted" });
    const [r] = await queryRows<{ status: string }>(
      pgx.admin,
      sql`select status from confirmation_requests where id = ${q.requestId}::uuid`,
    );
    expect(r?.status).toBe("voided");
    for (const t of tokens)
      expect(await viewConfirmationLink(pgx.app, t), "a dead request opens nothing").toBeNull();
    expect((await ask()).outcome, "the agency can ask again").toBe("requested");
  });

  it("twelve due mails, six workers at once, three claims each: every mail is taken exactly once", async () => {
    const W = await world(6);
    for (const c of W)
      for (const receipt of c.receipts)
        await withOrg(pgx.app, c.client.org, (tx) =>
          requestClientConfirmation(tx, { userId: c.agent, kind: "action", receiptId: receipt }),
        );
    const taken = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const mine: string[] = [];
        for (let i = 0; i < 3; i++) {
          const r = await claimConfirmationMail(pgx.worker, hash());
          if (r !== null && r !== "ended") mine.push(r.requestId);
        }
        return mine;
      }),
    );
    const all = taken.flat();
    expect(new Set(all).size, "no mail twice").toBe(all.length);
    const left = (await rows()).filter((x) => x.m === "pending").length;
    expect(all, "all twelve are taken, none lost").toHaveLength(12);
    expect(left, "none is left").toBe(0);
  });
});
