// REAL POSTGRES, ADR-009a §2.2 and docs/api-spec-v1.md §4.14 (issue #1075): a save of a wallet limit
// that another save overtook answers `409 version_conflict`, never a 500, and writes nothing. Two
// tenants (A, B) use the same wallet key in every case: B's row and version never meet A's.
// The race is made certain, not likely: the owner holds A's row (or A's new row, uncommitted) while
// the PUT runs, and changes it before letting go.
import { randomUUID } from "node:crypto";
import { WalletLimit } from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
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

const SECRET = "s".repeat(40);
const PATH = "/v1/wallets/limits";
const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const WALLET = "0xabcdef0123456789abcdef0123456789abcdef01";
const PAYEE = "0x1111111111111111111111111111111111111111";

// `ifVersion`: the version the save was made from, `null` a create (ADR-009a §2.2, #1075 part 2).
const limits = (day: string, ifVersion: number | null) => ({
  network: BASE,
  asset: USDC,
  wallet: WALLET,
  max_per_payment: "250000",
  max_per_day: day,
  max_per_month: null,
  allowed_recipients: [PAYEE],
  if_version: ifVersion,
});

interface Person {
  cookie: string;
  csrf: string;
}

describePg("a wallet-limit save that another save overtook (ADR-009a §2.2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({ db: pgx.app, session: { sessionSecret: SECRET } });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid)`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  const pair = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `WcA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `WcB${k}`, 1_000_000n);
    return { a, b, pa: await signIn(a), pb: await signIn(b) };
  };
  const put = (p: Person, body: unknown) =>
    app.request(PATH, {
      method: "PUT",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  /** The org's row and its events, as the owner reads them. */
  const state = async (t: DelegatedTenant) => ({
    rows: (
      await queryRows<{ day: string | null; version: number }>(
        pgx.admin,
        sql`select max_per_day::text as day, version from wallet_limits where org_id = ${t.org}::uuid`,
      )
    ).map((r) => `day=${String(r.day)} v${String(r.version)}`),
    events: (
      await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from wallet_limit_events where org_id = ${t.org}::uuid`,
      )
    )[0]?.n,
  });
  const settle = () => new Promise((r) => setTimeout(r, 300));

  /** The answer is the documented problem, and it shows nothing of the stored row (§2.2, test 6). */
  const expectConflict = async (r: Response) => {
    const text = await r.text();
    expect(r.status, text).toBe(409);
    expect(r.headers.get("Content-Type")).toContain("application/problem+json");
    const p = JSON.parse(text) as Record<string, unknown>;
    expect(p).toMatchObject({ code: "version_conflict", status: 409, retryable: false });
    // RFC 9457 members only: no limit, recipient, wallet or version of the stored row.
    expect(Object.keys(p).sort()).toEqual([
      "code",
      "instance",
      "retryable",
      "status",
      "title",
      "type",
    ]);
    for (const value of ["250000", "1000000", "999", PAYEE, WALLET])
      expect(text, value).not.toContain(value);
  };

  it("a replace overtaken by another change answers 409 and writes nothing; B's wallet of the same key is untouched", async () => {
    const { a, b, pa, pb } = await pair();
    expect((await put(pa, limits("1000000", null))).status).toBe(201);
    expect((await put(pb, limits("999", null))).status).toBe(201);
    const bBefore = await state(b);

    let racing: Promise<Response> | Response | undefined;
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from wallet_limits where org_id = ${a.org}::uuid for update`);
      // A's save, made from the version it read (1), waits for the change in flight.
      racing = put(pa, limits("7", 1));
      await settle();
      // B's save of the same key is judged against B's own row: A's lock does not hold it.
      const mine = await put(pb, limits("998", 1));
      expect(mine.status).toBe(200);
      expect(WalletLimit.parse(await mine.json()).max_per_day).toBe("998");
      await tx.execute(
        sql`update wallet_limits set max_per_day = 0, version = 2 where org_id = ${a.org}::uuid`,
      );
    });
    if (racing === undefined) throw new Error("the racing save was not sent");
    await expectConflict(await racing);
    // Nothing of the refused save: the row is the one the other change left, no new event.
    expect(await state(a)).toEqual({ rows: ["day=0 v2"], events: "1" });
    expect(await state(b)).toEqual({
      rows: ["day=998 v2"],
      events: String(Number(bBefore.events) + 1),
    });
  });

  it("two creates of one wallet: the one that lost answers 409, one row, one event; B creates its own", async () => {
    const { a, b, pa, pb } = await pair();
    let racing: Promise<Response> | Response | undefined;
    await pgx.admin.transaction(async (tx) => {
      // Another create of A's wallet, not yet committed.
      await tx.execute(sql`
        insert into wallet_limits (org_id, network, asset, wallet, max_per_day, updated_by_user_id)
        values (${a.org}::uuid, ${BASE}, ${USDC}, ${WALLET}, 5, ${a.user}::uuid)`);
      racing = put(pa, limits("7", null));
      await settle();
      const mine = await put(pb, limits("999", null));
      expect(mine.status).toBe(201);
    });
    if (racing === undefined) throw new Error("the racing save was not sent");
    await expectConflict(await racing);
    expect(await state(a)).toEqual({ rows: ["day=5 v1"], events: "0" });
    expect(await state(b)).toEqual({ rows: ["day=999 v1"], events: "1" });
  });
});
