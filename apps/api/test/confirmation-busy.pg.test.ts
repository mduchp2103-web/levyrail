// REAL POSTGRES, ADR-034 §3 (docs/api-spec-v1.md §6.6j; audit finding A4-1): the agency's own
// confirmation while the database is busy. A lock that is not free in time, a statement timeout, a
// serialisation failure and a deadlock wrote nothing, so they are `503` with `Retry-After`, never `500`.
// Any other failure stays `500`: its outcome is not known to be "nothing written". Two agencies, a client org each.
import { randomUUID } from "node:crypto";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Client, confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
type Kind = "actions" | "verifications";
type Tx = { execute: (q: unknown) => Promise<unknown> };
type Run = (tx: Tx) => Promise<unknown>;
/** Runs one of the app's transactions; `body` is the app's own callback. */
type Around = (tx: Tx, body: Run) => Promise<unknown>;

describePg("the agency confirms while the database is busy (ADR-034 §3, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let a: Client;
  let b: Client;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "CfB");
    [a, b] = await w.clients();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const appWith = (around: Around) => {
    const db = pgx.app as unknown as { transaction: (f: Run, c?: unknown) => Promise<unknown> };
    const transaction = (f: Run, c?: unknown) => db.transaction((tx) => around(tx, f), c);
    return createApp({
      db: new Proxy(pgx.app, {
        get: (target, prop, receiver) =>
          prop === "transaction" ? transaction : (Reflect.get(target, prop, receiver) as unknown),
      }),
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
  };
  const agency = async (c: Client): Promise<Record<string, string>> => {
    const user = await w.agent(c, "approver");
    const id = randomUUID();
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${c.org}::uuid, ${user}::uuid, ${await w.personOf(user)}::uuid, ${secretHash},
             ${"0".repeat(64)}, x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      "X-CSRF-Token": csrfToken(SECRET, id),
      "Content-Type": "application/json",
    };
  };
  const receipt = (kind: Kind, c: Client) => (kind === "actions" ? w.action(c) : w.verification(c));
  const post = async (
    app: ReturnType<typeof appWith>,
    kind: Kind,
    id: string,
    headers: Record<string, string>,
  ) =>
    app.request(`/v1/${kind}/${id}/confirmations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ as: "agency" }),
    });
  const rowsOf = async (id: string) =>
    (
      await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from receipt_confirmations where ${id}::uuid in (action_id, verification_id)`,
      )
    )[0]?.n;
  const answer = async (r: Response) => [
    r.status,
    ((await r.json()) as { code: string }).code,
    r.headers.get("Retry-After"),
  ];
  const BUSY = [503, "service_unavailable", "1"];

  it.each(["actions", "verifications"] as const)(
    "%s: a lock that is not free in time is 503 with Retry-After, writes nothing, and holds up no other org",
    async (kind) => {
      // The app's transactions give up on a lock after 200 ms (in production, after the pool's own limit).
      const app = appWith(async (tx, body) => {
        await tx.execute(sql`set local lock_timeout = '200ms'`);
        return body(tx);
      });
      const [mine, theirs] = [await receipt(kind, a), await receipt(kind, b)];
      const [who, other] = [await agency(a), await agency(b)];
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${mine}, 0))`);
        expect(await answer(await post(app, kind, mine, who))).toEqual(BUSY);
        expect((await post(app, kind, theirs, other)).status).toBe(201);
      });
      expect([await rowsOf(mine), await rowsOf(theirs)]).toEqual(["0", "1"]);
      // once the lock is free, the same request goes through
      expect((await post(app, kind, mine, who)).status).toBe(201);
      expect(await rowsOf(mine)).toBe("1");
    },
  );

  // The function is asked twice: about the person, then about the receipt.
  it.each([
    ["55P03", 1, BUSY],
    ["55P03", 2, BUSY],
    ["57014", 1, BUSY],
    ["57014", 2, BUSY],
    ["40001", 2, BUSY],
    ["40P01", 2, BUSY],
    ["23514", 1, [500, "internal", null]],
    ["23514", 2, [500, "internal", null]],
    ["08006", 2, [500, "internal", null]],
    // no answer came: whether the row was written is not known, so "try again" would be wrong
    [undefined, 1, [500, "internal", null]],
    [undefined, 2, [500, "internal", null]],
  ] as const)("the database's %s at call %i of the function", async (code, at, expected) => {
    for (const [kind, client] of [
      ["actions", a],
      ["verifications", b],
    ] as const) {
      let calls = 0;
      const app = appWith((tx, body) =>
        body(
          new Proxy(tx, {
            get: (target, prop, receiver) => {
              if (prop !== "execute") return Reflect.get(target, prop, receiver) as unknown;
              return (q: unknown) => {
                if (JSON.stringify(q).includes("confirm_receipt_as_agency") && ++calls === at)
                  return Promise.reject(
                    new DrizzleQueryError(
                      "select",
                      [],
                      Object.assign(new Error("refused"), { code }),
                    ),
                  );
                return target.execute(q);
              };
            },
          }),
        ),
      );
      const id = await receipt(kind, client);
      expect(await answer(await post(app, kind, id, await agency(client)))).toEqual(expected);
      expect(calls).toBe(at);
      expect(await rowsOf(id)).toBe("0");
    }
  });
});
