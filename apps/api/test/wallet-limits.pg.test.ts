// REAL POSTGRES, ADR-009 §2.7 and docs/api-spec-v1.md §4.14: the two wallet-limit routes under role
// levyrail_app. Two tenants (A, B), each with a user, a session and keys. What is proved: an agent
// key can never raise its own limit, the org and the user come from the session and nowhere else,
// the whole object is replaced, amounts are strings, and a refused request writes nothing.
import { randomUUID } from "node:crypto";
import { WalletLimit, WalletLimitList } from "@levyrail/contracts/api";
import { type ApiKeyScope, createApiKey } from "@levyrail/db";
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
import { PEPPER, call } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const PATH = "/v1/wallets/limits";
const BASE = "eip155:8453";
const SEPOLIA = "eip155:84532";
const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const USDC_SEPOLIA = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const WALLET = "0xAbCdEf0123456789abcdef0123456789ABCDEF01";
const PAYEE_1 = "0x1111111111111111111111111111111111111111";

const limits = (over: Record<string, unknown> = {}) => ({
  network: BASE,
  asset: USDC_BASE,
  wallet: WALLET,
  max_per_payment: "250000",
  max_per_day: "1000000",
  max_per_month: null,
  allowed_recipients: [PAYEE_1.toUpperCase().replace("0X", "0x")],
  if_version: null, // ADR-009a §2.2 (#1075): a create; a replace names the version it read
  ...over,
});

interface Person {
  cookie: string;
  csrf: string;
  user: string;
}

describePg("wallet limit routes (ADR-009 §2.7, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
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
      user,
    };
  };
  const pair = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `WlA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `WlB${k}`, 1_000_000n);
    return { a, b, pa: await signIn(a), pb: await signIn(b) };
  };
  const send = (p: Person, method: string, path: string, body?: unknown, raw?: string) =>
    app.request(path, {
      method,
      headers: {
        Cookie: p.cookie,
        "X-CSRF-Token": p.csrf,
        ...(body === undefined && raw === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(raw !== undefined
        ? { body: raw }
        : body === undefined
          ? {}
          : { body: JSON.stringify(body) }),
    });
  const problemOf = async (r: Response) => {
    const text = await r.text();
    return { status: r.status, code: (JSON.parse(text) as { code?: string }).code, text };
  };
  const list = async (p: Person) => {
    const r = await send(p, "GET", PATH);
    expect(r.status).toBe(200);
    return WalletLimitList.parse(await r.json());
  };
  const rows = (t: DelegatedTenant) =>
    queryRows<{ limits: string; events: string }>(
      pgx.admin,
      sql`select (select count(*) from wallet_limits where org_id = ${t.org}::uuid)::text as limits,
                 (select count(*) from wallet_limit_events where org_id = ${t.org}::uuid)::text as events`,
    ).then((r) => r[0]);
  const key = async (t: DelegatedTenant, scopes: ApiKeyScope[], agent: boolean) =>
    (
      await createApiKey(pgx.admin, t.org, scopes, {
        pepper: PEPPER,
        ...(agent ? { agentId: t.agent } : { userId: t.user }),
      })
    ).key;

  it("no key can set or read limits: an agent key by kind, a human key as not a session", async () => {
    const { a, pa } = await pair();
    const agent = await key(a, ["actions:write", "actions:read"], true);
    const human = await key(a, ["actions:read", "policies:write", "kill_switch:write"], false);
    for (const [method, body] of [
      ["GET", undefined],
      ["PUT", limits()],
    ] as const) {
      const byAgent = await problemOf(await call(app, method, PATH, agent, body));
      expect([byAgent.status, byAgent.code]).toEqual([403, "wrong_principal_kind"]);
      const byHuman = await problemOf(await call(app, method, PATH, human, body));
      expect([byHuman.status, byHuman.code]).toEqual([403, "session_required"]);
      expect((await call(app, method, PATH, "lr_test_nope_nope", body)).status).toBe(401);
      expect((await app.request(PATH, { method })).status).toBe(401);
      // A cookie and a key together are two credentials.
      const both = await app.request(PATH, {
        method,
        headers: { Cookie: pa.cookie, "X-CSRF-Token": pa.csrf, Authorization: `Bearer ${human}` },
      });
      expect(both.status).toBe(400);
    }
    expect(await rows(a)).toEqual({ limits: "0", events: "0" });
  });

  it("a write needs the CSRF header, a read does not", async () => {
    const { a, pa } = await pair();
    const put = await problemOf(
      await app.request(PATH, {
        method: "PUT",
        headers: { Cookie: pa.cookie, "Content-Type": "application/json" },
        body: JSON.stringify(limits()),
      }),
    );
    expect([put.status, put.code]).toEqual([403, "csrf_failed"]);
    const wrong = await problemOf(
      await app.request(PATH, {
        method: "PUT",
        headers: { Cookie: pa.cookie, "X-CSRF-Token": "x".repeat(20) },
        body: JSON.stringify(limits()),
      }),
    );
    expect([wrong.status, wrong.code]).toEqual([403, "csrf_failed"]);
    expect(await rows(a)).toEqual({ limits: "0", events: "0" });
    expect((await app.request(PATH, { headers: { Cookie: pa.cookie } })).status).toBe(200);
  });

  it("the first PUT creates (201), the next replaces the whole object (200), and addresses are lower-case", async () => {
    const { a, pa } = await pair();
    expect((await list(pa)).data).toEqual([]);
    const first = await send(pa, "PUT", PATH, limits());
    expect(first.status).toBe(201);
    const made = WalletLimit.parse(await first.json());
    expect(made).toMatchObject({
      network: BASE,
      asset: USDC_BASE,
      wallet: WALLET.toLowerCase(),
      max_per_payment: "250000",
      max_per_day: "1000000",
      max_per_month: null,
      allowed_recipients: [PAYEE_1],
      totals: { held_today: "0", spent_today: "0", held_this_month: "0", spent_this_month: "0" },
    });

    // The same wallet in another spelling is the same wallet; the whole object is replaced.
    const second = await send(
      pa,
      "PUT",
      PATH,
      limits({
        wallet: WALLET.toLowerCase(),
        max_per_payment: null,
        allowed_recipients: null,
        if_version: 1,
      }),
    );
    expect(second.status).toBe(200);
    expect(WalletLimit.parse(await second.json())).toMatchObject({
      max_per_payment: null,
      max_per_day: "1000000",
      allowed_recipients: null,
    });
    const all = await list(pa);
    expect(all).toMatchObject({ more: false });
    expect(all.data).toHaveLength(1);
    expect(await rows(a)).toEqual({ limits: "1", events: "2" });
  });

  it("a change is kept in the history under the user of the session, never one from the request", async () => {
    const { a, pa } = await pair();
    await send(pa, "PUT", PATH, limits());
    await send(pa, "PUT", PATH, limits({ max_per_day: "5", if_version: 1 }));
    const ev = await queryRows<{ actor_user_id: string; has_before: boolean }>(
      pgx.admin,
      sql`select actor_user_id, (before is not null) as has_before from wallet_limit_events
           where org_id = ${a.org}::uuid order by recorded_at, id`,
    );
    expect(ev).toEqual([
      { actor_user_id: pa.user, has_before: false },
      { actor_user_id: pa.user, has_before: true },
    ]);
    // A user or an org in the body is not a field.
    for (const extra of [{ user_id: randomUUID() }, { org_id: randomUUID() }]) {
      const r = await problemOf(await send(pa, "PUT", PATH, limits(extra)));
      expect([r.status, r.code]).toEqual([400, "validation_failed"]);
    }
    expect(await rows(a)).toEqual({ limits: "1", events: "2" });
  });

  it("a wallet is closed by setting every limit to zero, and an empty list allows no recipient", async () => {
    const { pa } = await pair();
    const closed = await send(
      pa,
      "PUT",
      PATH,
      limits({
        max_per_payment: "0",
        max_per_day: "0",
        max_per_month: "0",
        allowed_recipients: [],
      }),
    );
    expect(closed.status).toBe(201);
    expect(WalletLimit.parse(await closed.json())).toMatchObject({
      max_per_payment: "0",
      max_per_day: "0",
      max_per_month: "0",
      allowed_recipients: [],
    });
  });

  it("the list shows the closed list of assets, the same for every org, each one accepted by PUT", async () => {
    const { pa, pb } = await pair();
    const listed = (await list(pa)).assets;
    expect(listed).toEqual([
      { network: BASE, asset: USDC_BASE, symbol: "USDC", decimals: 6, testnet: false },
      { network: SEPOLIA, asset: USDC_SEPOLIA, symbol: "USDC", decimals: 6, testnet: true },
    ]);
    expect((await list(pb)).assets).toEqual(listed);
    for (const x of listed ?? []) {
      const r = await send(pa, "PUT", PATH, limits({ network: x.network, asset: x.asset }));
      expect(r.status).toBe(201);
    }
  });

  it("both networks are accepted, and an asset must be the one of its own network", async () => {
    const { pa } = await pair();
    expect(
      (await send(pa, "PUT", PATH, limits({ network: SEPOLIA, asset: USDC_SEPOLIA }))).status,
    ).toBe(201);
    expect((await send(pa, "PUT", PATH, limits())).status).toBe(201);
    const swapped = await problemOf(await send(pa, "PUT", PATH, limits({ asset: USDC_SEPOLIA })));
    expect([swapped.status, swapped.code]).toEqual([400, "validation_failed"]);
    expect((await list(pa)).data.map((w) => w.network)).toEqual([BASE, SEPOLIA]);
  });

  it("a request that is refused writes nothing", async () => {
    const { a, pa } = await pair();
    const dup = [PAYEE_1, PAYEE_1.toUpperCase().replace("0X", "0x")];
    const bad: [string, unknown?, string?][] = [
      ["an unknown network", limits({ network: "eip155:1" })],
      ["an asset that is not on the list", limits({ asset: PAYEE_1 })],
      ["a malformed wallet", limits({ wallet: "0x123" })],
      ["a malformed recipient", limits({ allowed_recipients: ["nope"] })],
      ["a recipient listed twice", limits({ allowed_recipients: dup })],
      ["more than 100 recipients", limits({ allowed_recipients: Array(101).fill(PAYEE_1) })],
      ["an amount that is a number", limits({ max_per_day: 5 })],
      ["a leading zero", limits({ max_per_day: "05" })],
      ["a negative amount", limits({ max_per_day: "-1" })],
      ["a fraction", limits({ max_per_day: "1.5" })],
      ["a limit past 256 bits", limits({ max_per_month: "9".repeat(78) })],
      ["a missing field", { ...limits(), max_per_day: undefined }],
      ["an unknown field", limits({ extra: 1 })],
      ["a body that is not an object", [limits()]],
      ["a body that is not JSON", undefined, "{nope"],
      ["a body over 16 KiB", undefined, JSON.stringify({ pad: "x".repeat(17 * 1024) })],
    ];
    for (const [what, body, text] of bad) {
      const r = await problemOf(await send(pa, "PUT", PATH, body, text));
      expect([what, r.status, r.code]).toEqual([what, 400, "validation_failed"]);
    }
    expect(await rows(a)).toEqual({ limits: "0", events: "0" });
    // An unknown query parameter on the read is refused too, not ignored.
    const q = await problemOf(await send(pa, "GET", `${PATH}?org_id=${a.org}`));
    expect([q.status, q.code]).toEqual([400, "validation_failed"]);
  });

  it("one org never sees or changes another's wallet, even with the same wallet key", async () => {
    const { a, b, pa, pb } = await pair();
    await send(pa, "PUT", PATH, limits({ max_per_day: "111" }));
    expect((await list(pb)).data).toEqual([]);

    const mine = await send(pb, "PUT", PATH, limits({ max_per_day: "222" }));
    expect(mine.status).toBe(201); // B has no row of its own for that key: the first one is a create
    expect(WalletLimit.parse(await mine.json()).max_per_day).toBe("222");
    expect((await list(pa)).data.map((w) => w.max_per_day)).toEqual(["111"]);
    expect((await list(pb)).data.map((w) => w.max_per_day)).toEqual(["222"]);
    expect(await rows(a)).toEqual({ limits: "1", events: "1" });
    expect(await rows(b)).toEqual({ limits: "1", events: "1" });
  });

  it("the list is ordered by wallet key and says when there are more than 100", async () => {
    const { pa } = await pair();
    for (let i = 0; i < 101; i++) {
      const wallet = `0x${i.toString(16).padStart(40, "0")}`;
      expect((await send(pa, "PUT", PATH, limits({ wallet }))).status).toBe(201);
    }
    const all = await list(pa);
    expect(all.more).toBe(true);
    expect(all.data).toHaveLength(100);
    expect(all.data.map((w) => w.wallet)).toEqual(all.data.map((w) => w.wallet).sort());
    // The 101st wallet is past the first page and still replaces, not creates (200).
    const last = all.data.at(-1)?.wallet ?? "";
    const again = `0x${(100).toString(16).padStart(40, "0")}`;
    expect(
      await queryRows(pgx.admin, sql`select 1 from wallet_limits where wallet = ${again}`),
    ).toHaveLength(1);
    expect(last).not.toBe(again);
    expect(
      (await send(pa, "PUT", PATH, limits({ wallet: again, max_per_day: "9", if_version: 1 })))
        .status,
    ).toBe(200);
  });
});
