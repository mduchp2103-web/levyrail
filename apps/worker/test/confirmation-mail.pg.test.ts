// REAL POSTGRES: the worker sends the e-mail of a client's link (ADR-034 §3.2 step 2, hard rule 5).
// Two agencies with a client org each. The hash is committed before the call; a send whose fate is
// not known is never repeated; the token that arrives opens the page, and is nowhere else.
import { createHash } from "node:crypto";
import { type Db, requestClientConfirmation, viewConfirmationLink, withOrg } from "@levyrail/db";
import type { DeliveryAttempt } from "@levyrail/notify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type Client, confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import type { MailMessage } from "../src/chat-send.js";
import {
  CONFIRMATION_MAIL_BATCH,
  type ConfirmationMailDeps,
  sendConfirmationMails,
} from "../src/confirmation-mail.js";

const APP = "https://app.example.com";
const none = { sent: 0, retry: 0, unknown: 0, failed: 0, unrecorded: 0 };
const answer = (status: number, body: unknown = null, retryAfterSeconds?: number): DeliveryAttempt => ({
  provider: "email",
  outcome: "response",
  status,
  body,
  ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
}); // prettier-ignore
const OK = answer(200, { id: "msg-1" });
const tokenOf = (m: MailMessage | undefined) =>
  /https:\/\/app\.example\.com\/confirm#([A-Za-z0-9_-]{22})\n/.exec(m?.text ?? "")?.[1] ?? "";
const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");

describePg("the sender of the link e-mails (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Ms");
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await w.raw(sql`delete from confirmation_request_mails`);
  });

  const ask = async (t: Client, email: string) => {
    const userId = await w.agent(t, "admin");
    await w.address(t, userId, email);
    const receiptId = await w.verification(t);
    const r = await withOrg(pgx.app, t.org, (tx) =>
      requestClientConfirmation(tx, { userId, kind: "verification", receiptId }),
    );
    if (r.outcome !== "requested") throw new Error(r.outcome);
    return r.requestId;
  };
  const state = async (id: string) =>
    (
      await queryRows<Record<string, unknown>>(
        pgx.admin,
        sql`select q.status, q.token_hash as hash, m.status as mail, m.attempt, m.reason
              from confirmation_requests q join confirmation_request_mails m on m.request_id = q.id
             where q.id = ${id}::uuid`,
      )
    )[0];
  /** A provider that gives these answers in turn, and what it was asked to send. */
  const provider = (...answers: (DeliveryAttempt | Error)[]) => {
    const got: MailMessage[] = [];
    const email = (m: MailMessage): Promise<DeliveryAttempt> => {
      const a = answers[got.length] ?? OK;
      got.push(m);
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    };
    return { got, email };
  };
  const pass = (email: ConfirmationMailDeps["email"], over: Partial<ConfirmationMailDeps> = {}) =>
    sendConfirmationMails({ db: pgx.worker, email, appOrigin: APP, ...over });
  const due = () => w.raw(sql`update confirmation_request_mails set next_attempt_at = now()`);

  it("each org's e-mail goes to its own address; its token opens that org's page and only its hash is stored", async () => {
    const [A, B] = await w.clients();
    const ids = [await ask(A, "a@example.test"), await ask(B, "b@example.test")];
    const p = provider();
    expect(await pass(p.email)).toEqual({ ...none, sent: 2 });
    expect(p.got.map((m) => m.to)).toEqual(["a@example.test", "b@example.test"]);
    const tokens = p.got.map(tokenOf);
    expect(new Set(tokens).size).toBe(2);
    for (const [i, id] of ids.entries()) {
      const token = tokens[i] ?? "";
      expect(await state(id)).toMatchObject({ status: "open", mail: "sent", hash: hashOf(token) });
      expect(p.got[i]?.idempotencyKey).toBe(`confirmation-${id}-1`);
      const view = await viewConfirmationLink(pgx.app, hashOf(token));
      expect(p.got[i]?.text.startsWith(`${view?.agencyName ?? "?"} asks you to confirm`)).toBe(
        true,
      );
    }
    const [dump] = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select (select string_agg(q::text, '') from confirmation_requests q)
              || (select string_agg(m::text, '') from confirmation_request_mails m)
              || (select string_agg(e::text, '') from confirmation_events e) as t`,
    );
    for (const token of tokens) expect(dump?.t).not.toContain(token);
    expect(await pass(p.email)).toEqual(none);
  });

  it("the hash and the attempt are committed before the call", async () => {
    const [A] = await w.clients();
    const id = await ask(A, "a@example.test");
    let seen: unknown;
    let token = "";
    await pass(async (m) => {
      token = tokenOf(m);
      seen = await state(id); // another connection
      return OK;
    });
    expect(seen).toMatchObject({ hash: hashOf(token), mail: "unknown", attempt: 1 });
  });

  it("an unknown outcome is never sent again and its link still works; a provider that throws is one too", async () => {
    const [A, B] = await w.clients();
    const ids = [await ask(A, "a@example.test"), await ask(B, "b@example.test")];
    const p = provider(answer(500), new Error("boom a@example.test"));
    expect(await pass(p.email)).toEqual({ ...none, unknown: 1 });
    expect(await pass(p.email)).toEqual({ ...none, unknown: 1 });
    await due();
    expect(await pass(p.email)).toEqual(none);
    expect(p.got).toHaveLength(2);
    for (const [i, id] of ids.entries()) {
      expect(await state(id)).toMatchObject({ status: "open", mail: "unknown" });
      expect(await viewConfirmationLink(pgx.app, hashOf(tokenOf(p.got[i])))).not.toBeNull();
    }
  });

  it("a send that provably did not happen is tried again with a new token and a new key; the old one is dead", async () => {
    const [A] = await w.clients();
    const id = await ask(A, "a@example.test");
    const p = provider(
      { provider: "email", outcome: "network_error", stage: "connect" },
      answer(429, null, 600),
    );
    expect(await pass(p.email)).toEqual({ ...none, retry: 1 });
    expect(await pass(p.email)).toEqual(none); // not due yet
    await due();
    expect(await pass(p.email)).toEqual({ ...none, retry: 1 });
    const [r] = await queryRows<{ wait: number }>(
      pgx.admin,
      sql`select extract(epoch from next_attempt_at - now())::int as wait from confirmation_request_mails`,
    );
    expect(r?.wait).toBeGreaterThan(590);
    await due();
    expect(await pass(p.email)).toEqual({ ...none, sent: 1 });
    expect(p.got.map((m) => m.idempotencyKey)).toEqual([1, 2, 3].map((n) => `confirmation-${id}-${String(n)}`)); // prettier-ignore
    const views = await Promise.all(
      p.got.map((m) => viewConfirmationLink(pgx.app, hashOf(tokenOf(m)))),
    );
    expect(views.map((v) => v !== null)).toEqual([false, false, true]);
  });

  it("a refused address voids the request, and the next e-mail still goes out", async () => {
    const [A, B] = await w.clients();
    const [a, b] = [await ask(A, "a@example.test"), await ask(B, "b@example.test")];
    const refused = answer(422, { name: "validation_error", message: "Invalid `to` field." });
    expect(await pass(provider(refused).email)).toEqual({ ...none, failed: 1, sent: 1 });
    expect(await state(a)).toMatchObject({ status: "voided", mail: "failed", reason: "refused" });
    expect(await state(b)).toMatchObject({ status: "open", mail: "sent" });
  });

  it("an outage costs one e-mail per pass: the others wait untouched", async () => {
    const [A, B] = await w.clients();
    const ids = [await ask(A, "a@example.test"), await ask(B, "b@example.test")];
    const down = { provider: "email", outcome: "network_error", stage: "connect" } as const;
    for (const a of [down, answer(429), answer(408), answer(409)]) {
      await w.raw(sql`update confirmation_request_mails set status = 'pending', attempt = 0, reason = null,
                        claimed_at = null, finished_at = null, next_attempt_at = now()`);
      const p = provider(a, a);
      await pass(p.email);
      const mails = [await state(ids[0] ?? ""), await state(ids[1] ?? "")].map((x) => x?.["mail"]);
      expect([p.got.length, mails.filter((m) => m === "pending").length]).toEqual([1, 1]);
    }
  });

  it("a refusal that does not name the address is ours: tried again in an hour, and the others wait", async () => {
    const [A, B] = await w.clients();
    const id = await ask(A, "a@example.test");
    const other = await ask(B, "b@example.test");
    // the other org's mail is not due yet: every try is a turn, so it would go before the second one
    const due = (at: string) =>
      w.raw(sql`update confirmation_request_mails set next_attempt_at = now() + ${at}::interval
                 where request_id = ${other}::uuid`);
    await due("1 day");
    for (const refusal of [
      answer(401),
      answer(403, { message: "The domain is not verified" }),
      answer(422, { name: "invalid_from_address", message: "Invalid `from` field." }),
      answer(404, { message: "Invalid `to` field." }),
    ]) {
      expect(await pass(provider(refusal).email)).toEqual({ ...none, retry: 1 });
      expect(await state(other)).toMatchObject({ status: "open", mail: "pending" });
      expect(await state(id)).toMatchObject({ status: "open", mail: "retry", reason: "sender_refused" }); // prettier-ignore
      const [r] = await queryRows<{ wait: number }>(
        pgx.admin,
        sql`select extract(epoch from next_attempt_at - now())::int as wait from confirmation_request_mails
             where request_id = ${id}::uuid`,
      );
      expect(r?.wait).toBeGreaterThan(3500);
      // due again, and first in the queue
      await w.raw(sql`update confirmation_request_mails set next_attempt_at = now() - interval '1 day'
                       where request_id = ${id}::uuid`);
    }
    // the fifth attempt that provably sent nothing voids it
    expect(await pass(provider(answer(401)).email)).toMatchObject({ sent: 0 });
    expect(await state(id)).toMatchObject({ status: "voided", reason: "retries_exhausted" });
    await due("0");
    expect(await pass(provider().email)).toEqual({ ...none, sent: 1 });
  });

  it("an e-mail whose request is closed is ended without a call; the next one is sent", async () => {
    const [A, B] = await w.clients();
    const [a, b] = [await ask(A, "a@example.test"), await ask(B, "b@example.test")];
    await w.raw(
      sql`update confirmation_requests set status = 'voided', closed_at = now() where id = ${a}::uuid`,
    );
    const p = provider();
    expect(await pass(p.email)).toEqual({ ...none, failed: 1, sent: 1 });
    expect(p.got.map((m) => m.to)).toEqual(["b@example.test"]);
    expect([(await state(a))?.["mail"], (await state(b))?.["mail"]]).toEqual(["failed", "sent"]);
  });

  /** The worker's pool, whose nth statement commits (or is never run) and then loses its answer. */
  const losing = (nth: number, commits = true): Db => {
    let n = 0;
    return new Proxy(pgx.worker, {
      get: (target, prop, receiver) =>
        prop === "execute"
          ? async (q: Parameters<Db["execute"]>[0]) => {
              const lost = ++n === nth;
              const r = lost && !commits ? null : await target.execute(q);
              if (lost) throw new Error("Connection terminated unexpectedly");
              return r;
            }
          : (Reflect.get(target, prop, receiver) as unknown),
    });
  };
  it("a claim whose answer is lost sends nothing, then or later; a verdict whose answer is lost is as stored", async () => {
    const [A, B] = await w.clients();
    const a = await ask(A, "a@example.test");
    const p = provider();
    await expect(pass(p.email, { db: losing(1) })).rejects.toThrow("Connection terminated");
    await due();
    expect(await pass(p.email)).toEqual(none);
    expect([p.got.length, (await state(a))?.["mail"]]).toEqual([0, "unknown"]);
    const b = await ask(B, "b@example.test");
    expect(await pass(p.email, { db: losing(2) })).toEqual({ ...none, sent: 1 });
    await due();
    expect(await pass(p.email)).toEqual(none);
    expect([p.got.length, (await state(b))?.["mail"]]).toEqual([1, "sent"]);
  });

  it("a verdict that was not written is written once more: a send that did not happen is not left unknown", async () => {
    const [A] = await w.clients();
    const id = await ask(A, "a@example.test");
    const down = { provider: "email", outcome: "network_error", stage: "connect" } as const;
    expect(await pass(provider(down).email, { db: losing(2, false) })).toEqual({ ...none, retry: 1 }); // prettier-ignore
    expect(await state(id)).toMatchObject({
      status: "open",
      mail: "retry",
      reason: "not_connected",
    });
  });

  it("a wrong app address sends nothing and voids nothing; a stopping loop claims nothing more; a pass is bounded", async () => {
    const [A, B] = await w.clients();
    const a = await ask(A, "a@example.test");
    const p = provider();
    expect(await pass(p.email, { appOrigin: "ftp://x" })).toEqual({ ...none, retry: 1 });
    expect(p.got).toHaveLength(0);
    expect(await state(a)).toMatchObject({ status: "open", mail: "retry", reason: "not_built" });
    for (const t of [A, B]) await ask(t, "c@example.test");
    let asked = 0;
    expect(await pass(p.email, { stopped: () => asked++ > 0 })).toEqual({ ...none, sent: 1 });
    expect(CONFIRMATION_MAIL_BATCH).toBe(20);
  });
});
