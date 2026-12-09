// REAL POSTGRES, ADR-009a §2.1–2.2 and §5 (tests 1, 3, 4, 5, 6), docs/api-spec-v1.md §4.14 (issue
// #1075 part 2): the `PUT` names the version it was made from in `if_version`, and every
// `WalletLimit` answers its `version`. A stale `if_version` is `409 version_conflict` and writes
// nothing; a missing or malformed one is `400 validation_failed`. Two tenants (A, B) use the same
// wallet key in every case: B's version never meets A's row.
import { randomUUID } from "node:crypto";
import { WalletLimit, WalletLimitList } from "@levyrail/contracts/api";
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
const OTHER_WALLET = "0x00000000000000000000000000000000000000aa";
const PAYEE = "0x1111111111111111111111111111111111111111";

const limits = (ifVersion: unknown, over: Record<string, unknown> = {}) => ({
  network: BASE,
  asset: USDC,
  wallet: WALLET,
  max_per_payment: "250000",
  max_per_day: "1000000",
  max_per_month: null,
  allowed_recipients: [PAYEE],
  if_version: ifVersion,
  ...over,
});

interface Person {
  cookie: string;
  csrf: string;
}

describePg("a wallet-limit save names its version (ADR-009a §2.1–2.2, real Postgres)", () => {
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
    const a = await delegatedTenant(pgx, `WvA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `WvB${k}`, 1_000_000n);
    return { a, b, pa: await signIn(a), pb: await signIn(b) };
  };
  const put = (p: Person, body: unknown) =>
    app.request(PATH, {
      method: "PUT",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const saved = async (r: Response, status: number) => {
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return WalletLimit.parse(JSON.parse(text));
  };
  const list = async (p: Person) => {
    const r = await app.request(PATH, { headers: { Cookie: p.cookie } });
    expect(r.status).toBe(200);
    return WalletLimitList.parse(await r.json()).data;
  };
  /** The org's rows and its event count, as the owner reads them. */
  const state = async (t: DelegatedTenant) => ({
    rows: (
      await queryRows<{ wallet: string; day: string | null; version: number }>(
        pgx.admin,
        sql`select wallet, max_per_day::text as day, version from wallet_limits
             where org_id = ${t.org}::uuid order by wallet`,
      )
    ).map((r) => `${r.wallet.slice(-2)} day=${String(r.day)} v${String(r.version)}`),
    events: (
      await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from wallet_limit_events where org_id = ${t.org}::uuid`,
      )
    )[0]?.n,
  });
  /** `409 version_conflict`, holding nothing of the stored row (ADR-009a §2.2, §5 test 6). */
  const expectConflict = async (r: Response) => {
    const text = await r.text();
    expect(r.status, text).toBe(409);
    const p = JSON.parse(text) as Record<string, unknown>;
    expect(p).toMatchObject({ code: "version_conflict", status: 409, retryable: false });
    expect(Object.keys(p).sort()).toEqual([
      "code",
      "instance",
      "retryable",
      "status",
      "title",
      "type",
    ]);
    for (const value of ["250000", "1000000", "777", PAYEE, WALLET])
      expect(text).not.toContain(value);
  };
  const expectInvalid = async (r: Response, what: string) => {
    const text = await r.text();
    expect([what, r.status, (JSON.parse(text) as { code?: string }).code]).toEqual([
      what,
      400,
      "validation_failed",
    ]);
  };

  it("a create (null) answers version 1; a save from the stored version answers it plus 1, also for the same values", async () => {
    const { a, pa } = await pair();
    const made = await saved(await put(pa, limits(null)), 201);
    expect(made.version).toBe(1);
    expect((await list(pa)).map((w) => w.version)).toEqual([1]);

    const next = await saved(await put(pa, limits(1, { max_per_day: "777" })), 200);
    expect(next).toMatchObject({ version: 2, max_per_day: "777" });
    // The same values again are a change: the event is written and the version moves (§2.1).
    const same = await saved(await put(pa, limits(2, { max_per_day: "777" })), 200);
    expect(same.version).toBe(3);
    expect((await list(pa)).map((w) => w.version)).toEqual([3]);
    expect(await state(a)).toEqual({ rows: ["01 day=777 v3"], events: "3" });
  });

  it("two saves from one version: the second is 409 and writes nothing; B's row of the same key is judged on its own", async () => {
    const { a, b, pa, pb } = await pair();
    await saved(await put(pa, limits(null)), 201);
    await saved(await put(pa, limits(1, { max_per_day: "5" })), 200);
    await saved(await put(pa, limits(2, { max_per_day: "6" })), 200); // A is at version 3
    await saved(await put(pb, limits(null, { max_per_day: "50" })), 201); // B is at version 1
    const aBefore = await state(a);
    expect(aBefore).toEqual({ rows: ["01 day=6 v3"], events: "3" });

    // A's person saves the copy loaded at version 2: refused, nothing moves.
    await expectConflict(await put(pa, limits(2, { max_per_day: "0" })));
    expect(await state(a)).toEqual(aBefore);

    // B sends A's version (3): B's row is at 1, so it is a conflict for B, and A is untouched.
    await expectConflict(await put(pb, limits(3, { max_per_day: "51" })));
    expect(await state(b)).toEqual({ rows: ["01 day=50 v1"], events: "1" });
    expect(await state(a)).toEqual(aBefore);

    // B's own version moves B's row only; A's version 3 still applies to A.
    expect((await saved(await put(pb, limits(1, { max_per_day: "52" })), 200)).version).toBe(2);
    expect((await saved(await put(pa, limits(3, { max_per_day: "7" })), 200)).version).toBe(4);
    expect(await state(a)).toEqual({ rows: ["01 day=7 v4"], events: "4" });
    expect(await state(b)).toEqual({ rows: ["01 day=52 v2"], events: "2" });
  });

  it("null on a wallet that has a row, or a version on a wallet with none, is 409 and writes nothing", async () => {
    const { a, b, pa, pb } = await pair();
    await saved(await put(pa, limits(null)), 201);
    await expectConflict(await put(pa, limits(null, { max_per_day: "0" })));
    await expectConflict(await put(pa, limits(1, { wallet: OTHER_WALLET })));
    expect(await state(a)).toEqual({ rows: ["01 day=1000000 v1"], events: "1" });
    // B has no row for A's key: a version (A's) is a conflict, null creates B's own.
    await expectConflict(await put(pb, limits(1)));
    expect(await state(b)).toEqual({ rows: [], events: "0" });
    expect((await saved(await put(pb, limits(null)), 201)).version).toBe(1);
    expect(await state(a)).toEqual({ rows: ["01 day=1000000 v1"], events: "1" });
  });

  it("a missing or malformed if_version is 400 validation_failed, and a bad limit with a stale version is 400, not 409", async () => {
    const { a, pa } = await pair();
    await saved(await put(pa, limits(null)), 201);
    const without = Object.fromEntries(
      Object.entries(limits(1)).filter(([k]) => k !== "if_version"),
    );
    await expectInvalid(await put(pa, without), "no if_version");
    for (const bad of [0, -1, 1.5, "1", "", true, [], {}, 2147483648])
      await expectInvalid(await put(pa, limits(bad)), `if_version ${JSON.stringify(bad)}`);
    await expectInvalid(await put(pa, { ...without, version: 1 }), "version instead of if_version");
    await expectInvalid(
      await put(pa, limits(7, { max_per_day: "-1" })),
      "bad limit, stale version",
    );
    await expectInvalid(
      await put(pa, limits(7, { network: "eip155:1" })),
      "unlisted network, stale version",
    );
    expect(await state(a)).toEqual({ rows: ["01 day=1000000 v1"], events: "1" });
  });
});
