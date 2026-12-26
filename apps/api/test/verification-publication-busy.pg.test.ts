// REAL POSTGRES, audit A14-2 (C14, ops #2 8086476746; C4 8086537723), at the audit SHA b7848d90:
// `POST /v1/verifications/{id}/publication` when the verification's row is locked by another
// transaction longer than the database lets the call wait. `set_verification_publication` takes the
// row `FOR UPDATE` (0185); a wait the database ends (`55P03` lock timeout, `57014` statement
// timeout) must be the retryable `503 service_unavailable` with `Retry-After`, nothing written,
// never a `500`. Two tenants: B's own verification is published while A's row is held, and A's call
// goes through once it is free.
//
// What this pins and what it does not: production sets `lock_timeout` and `statement_timeout` both to
// the request budget (`main.ts`), so PostgreSQL ends a long wait with `57014`, and the app's own time
// budget, which starts earlier, usually answers first (its `503` has no `Retry-After`). This file
// sets the database's timeouts well under the app's budget to reach the route's own mapping, which
// production meets for `57014`, a deadlock (`40P01`) or a serialisation failure (`40001`).
import { randomUUID } from "node:crypto";
import { notionCreatePageAdapter } from "@levyrail/connectors-verified";
import { createRegistry } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);

const read = () => [
  {
    check: "connector_read",
    result: "pass",
    code: null,
    evidence: { title_sha256: "x" },
    checked_at: new Date().toISOString(),
  },
];

describePg("verification publication: a busy row is 503, not 500 (A14-2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  type Timeout = "lock_timeout" | "statement_timeout";
  const apps = new Map<Timeout, ReturnType<typeof createApp>>();
  let kid = "";

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vb");
    const [k] = await queryRows<{ kid: string }>(
      pgx.admin,
      sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat('55', 32), 'hex')), 'hex'), 8),
                  decode(repeat('55', 32), 'hex'), 'https://levyrail.test')).kid`,
    );
    kid = k?.kid ?? "";
    // The app's transactions give up after 200 ms, by one setting or the other, far under the app's
    // own time budget (see the head of this file).
    for (const setting of ["lock_timeout", "statement_timeout"] as const) {
      const quick = (f: unknown, c?: unknown) =>
        (
          pgx.app as unknown as { transaction: (f: unknown, c?: unknown) => Promise<unknown> }
        ).transaction(async (tx: { execute: (q: unknown) => Promise<unknown> }) => {
          await tx.execute(sql.raw(`set local ${setting} = '200ms'`));
          return (f as (t: unknown) => Promise<unknown>)(tx);
        }, c);
      apps.set(
        setting,
        createApp({
          db: new Proxy(pgx.app, {
            get: (target, prop, receiver) =>
              prop === "transaction" ? quick : (Reflect.get(target, prop, receiver) as unknown),
          }),
          apiKey: { pepper: PEPPER },
          session: { sessionSecret: SECRET },
          now: () => new Date(),
          registry: createRegistry([notionCreatePageAdapter]),
          verifyHashKey: new Uint8Array(32).fill(7),
        }),
      );
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** An admin of `o`, signed in. */
  const admin = async (o: Org) => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role)
          values (${user}::uuid, ${o.org}::uuid, 'ann', ${personId}::uuid, 'admin')`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${o.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  const send = (
    p: { cookie: string; csrf: string },
    id: string,
    on: boolean,
    via: Timeout = "lock_timeout",
  ) =>
    (apps.get(via) as ReturnType<typeof createApp>).request(`/v1/verifications/${id}/publication`, {
      method: "POST",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ public: on }),
    });
  const rows = (id: string) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from verification_publications where verification_id = ${id}::uuid`,
    ).then((r) => Number(r[0]?.n));
  const events = (id: string) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from verification_events where verification_id = ${id}::uuid`,
    ).then((r) => Number(r[0]?.n));

  /** A signed VERIFIED verification of `o`: publishable. */
  const publishable = async (o: Org) => {
    const { id } = await w.create(o);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id ?? ""}::uuid, ${job?.claim_token ?? ""}::uuid,
            ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    const payload = Buffer.from('{"schema":"levyrail.verification_receipt.v1"}');
    await queryRows(
      pgx.admin,
      sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature)
          values (gen_random_uuid(), ${o.org}::uuid, ${id}::uuid, ${kid}, ${payload},
                  sha256(${payload}), decode(repeat('22', 64), 'hex'))`,
    );
    return id;
  };

  it.each([
    ["lock_timeout", true],
    ["lock_timeout", false],
    ["statement_timeout", true],
    ["statement_timeout", false],
  ] as const)(
    "%s, public: %s on a row another transaction holds: 503 with Retry-After 1, nothing written; B is not held; free again, it goes through",
    async (via, on) => {
      const [a, b] = await w.pair();
      const [pa, pb] = [await admin(a), await admin(b)];
      const [va, vb] = [await publishable(a), await publishable(b)];
      // Withdrawing needs a page that stands.
      let standing = "";
      if (!on) {
        const first = await send(pa, va, true);
        expect(first.status).toBe(200);
        standing = ((await first.json()) as { public_id: string }).public_id;
      }
      const [rowsBefore, eventsBefore] = [await rows(va), await events(va)];

      let held: Response | undefined;
      let other: Response | undefined;
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select 1 from verifications where id = ${va}::uuid for update`);
        held = await send(pa, va, on, via);
        other = await send(pb, vb, true, via);
      });

      expect(held?.status).toBe(503);
      expect(held?.headers.get("Retry-After")).toBe("1");
      const text = (await held?.text()) ?? "";
      expect((JSON.parse(text) as { code?: string }).code).toBe("service_unavailable");
      // The problem echoes only the path (`instance`); no public id is in it.
      expect(Object.keys(JSON.parse(text) as object)).not.toContain("public_id");
      if (standing !== "") expect(text).not.toContain(standing);
      expect([await rows(va), await events(va)]).toEqual([rowsBefore, eventsBefore]);
      // B's own verification is another row: it is not held by A's lock.
      expect(other?.status).toBe(200);
      // Once the lock is free, the same call goes through.
      expect((await send(pa, va, on, via)).status).toBe(200);
      expect(await rows(va)).toBe(rowsBefore + 1);
    },
  );
});
