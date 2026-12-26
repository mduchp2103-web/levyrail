// REAL POSTGRES, docs/api-spec-v1.md §6.6d: `GET /.well-known/levyrail-receipt-keys.json` under
// role levyrail_app. Three issuers (A, B, C), each with its own keys; the table is global (no
// tenant), so the two-tenant part is two real tenants with a live API key and a live session each,
// whose credentials must change nothing. Proved: only the configured issuer's keys, retired ones
// and a key not yet activated included; a revoked key makes it a 503; the body meets the contract
// and holds no private member; the public cache header; the role gate and the public per-IP limit
// apply; only GET is served; no issuer configured is a 503.
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { ReceiptKeysResponse } from "@levyrail/contracts/api";
import { createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const ISS_A = "https://api.a.example";
const ISS_B = "https://api.b.example";
const ISS_C = "https://api.c.example";
const PATH = "/.well-known/levyrail-receipt-keys.json";
const HOUR = 3_600_000;
const SECRET = "s".repeat(40);

type Key = { kid: string; raw: Buffer };
const newKey = (): Key => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  return { raw, kid: `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}` };
};

describePg("receipt keys route (api-spec §6.6d, real Postgres)", () => {
  let pgx: FreshPostgres;
  let appA: ReturnType<typeof createApp>;
  let appB: ReturnType<typeof createApp>;
  let appC: ReturnType<typeof createApp>;
  let withSession: ReturnType<typeof createApp>;
  let unset: ReturnType<typeof createApp>;
  const [active, retired, revoked, future, ofB, ofC] = Array.from({ length: 6 }, newKey) as [
    Key,
    Key,
    Key,
    Key,
    Key,
    Key,
  ];

  const add = (k: Key, issuer: string, activatedAt: Date) =>
    pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3, $4)", [
      k.kid,
      k.raw,
      issuer,
      activatedAt,
    ]);

  beforeAll(async () => {
    pgx = await freshPostgres();
    const base = { db: pgx.app, apiKey: { pepper: PEPPER } };
    appA = createApp({ ...base, receiptIssuer: ISS_A });
    appB = createApp({ ...base, receiptIssuer: ISS_B });
    appC = createApp({ ...base, receiptIssuer: ISS_C });
    unset = createApp(base);
    withSession = createApp({ ...base, receiptIssuer: ISS_A, session: { sessionSecret: SECRET } });
    const now = Date.now();
    await add(retired, ISS_A, new Date(now + 1000));
    await add(ofC, ISS_C, new Date(now + 1000));
    await add(revoked, ISS_C, new Date(now + 26 * HOUR));
    await add(active, ISS_A, new Date(now + 27 * HOUR));
    await add(future, ISS_A, new Date(now + 48 * HOUR));
    await add(ofB, ISS_B, new Date(now + 1000));
    await pgx.adminPool.query("select retire_receipt_signing_key($1)", [retired.kid]);
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [
      revoked.kid,
    ]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const get = (app: ReturnType<typeof createApp>, init?: RequestInit) => app.request(PATH, init);

  it("lists the keys of the configured issuer only, oldest first, whatever their status", async () => {
    const res = await get(appA);
    expect(res.status).toBe(200);
    const body = ReceiptKeysResponse.parse(await res.json());
    expect(body.issuer).toBe(ISS_A);
    expect(body.keys.map((k) => [k.kid, k.status])).toEqual([
      [retired.kid, "retired"],
      [active.kid, "active"],
      [future.kid, "active"],
    ]);
    const other = ReceiptKeysResponse.parse(await (await get(appB)).json());
    expect(other.issuer).toBe(ISS_B);
    expect(other.keys.map((k) => k.kid)).toEqual([ofB.kid]);
  });

  it("serves the raw public key as base64url, lists a key not yet activated, and no private member", async () => {
    const raw = (await (await get(appA)).json()) as { keys: Record<string, unknown>[] };
    const byKid = new Map(raw.keys.map((k) => [k["kid"], k]));
    expect(byKid.get(active.kid)?.["x"]).toBe(active.raw.toString("base64url"));
    expect(String(byKid.get(active.kid)?.["x"])).toHaveLength(43);
    expect(Date.parse(String(byKid.get(future.kid)?.["activated_at"]))).toBeGreaterThan(Date.now());
    for (const k of raw.keys) {
      expect(Object.keys(k).sort()).toEqual(
        [
          "activated_at",
          "alg",
          "created_at",
          "crv",
          "kid",
          "kty",
          "retired_at",
          "revoked_at",
          "status",
          "untrusted_from",
          "use",
          "x",
        ].sort(),
      );
    }
  });

  it("answers 503, no-store, with a Retry-After and no key at all, when one key is revoked (no untrusted_from yet)", async () => {
    const res = await get(appC);
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("retry-after")).toBe("300");
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const text = await res.text();
    expect(text).not.toContain(ofC.kid);
    expect(text).not.toContain(revoked.kid);
    // Every key of a body served is `untrusted_from: null`: no key of it is revoked.
    const ok = ReceiptKeysResponse.parse(await (await get(appA)).json());
    for (const k of ok.keys) expect([k.status, k.untrusted_from]).toEqual([k.status, null]);
  });

  it("is public: five minutes of cache, and a live key or a live session of a tenant changes nothing", async () => {
    const plain = await get(appA);
    expect(plain.headers.get("cache-control")).toBe("public, max-age=300");
    const text = await plain.text();
    // Two real tenants, each with a live API key and a live session: nothing of either is read.
    const headers: Record<string, string>[] = [];
    for (const name of ["KeysA", "KeysB"]) {
      const t = await delegatedTenant(pgx, name, 1_000_000n);
      const key = (
        await createApiKey(pgx.admin, t.org, ["actions:read"], {
          pepper: PEPPER,
          userId: t.user,
        })
      ).key;
      const [personId, sessionId, userId] = [randomUUID(), randomUUID(), randomUUID()];
      const { secret, secretHash } = newSessionSecret();
      await pgx.admin.execute(
        sql`insert into people (id, email) values (${personId}::uuid, ${`p-${sessionId.slice(0, 8)}@example.com`})`,
      );
      await pgx.admin.execute(
        sql`insert into users (id, org_id, display_name, person_id) values (${userId}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid)`,
      );
      await pgx.admin.execute(sql`
        insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
        select ${sessionId}::uuid, ${t.org}::uuid, ${userId}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
               x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
      headers.push({ Authorization: `Bearer ${key}` });
      headers.push({ Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, sessionId, secret)}` });
    }
    headers.push({ Authorization: "Basic eDp5", "X-CSRF-Token": "x" });
    for (const h of headers) {
      const res = await get(withSession, { headers: h });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(text);
    }
  });

  it("sits behind the role gate and the public per-IP limit like /public", async () => {
    let open = false;
    const gated = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      receiptIssuer: ISS_A,
      roleGate: () => open,
      rateLimit: {
        ipHashKey: "k".repeat(32),
        socketAddress: () => "198.51.100.41",
        publicIpPerMinute: 2,
      },
    });
    await awaitSafeWindow();
    const closed = await get(gated);
    expect(closed.status).toBe(503);
    expect(closed.headers.get("retry-after")).toBe("5");
    open = true;
    expect((await get(gated)).status).toBe(200);
    expect((await get(gated)).status).toBe(200);
    const over = await get(gated);
    expect(over.status).toBe(429);
    expect(over.headers.get("cache-control")).toBe("no-store");
  });

  it("serves GET only", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await appA.request(PATH, { method });
      expect(res.status, method).toBe(404);
    }
  });

  it("answers 503 and never a guessed list when no issuer is configured", async () => {
    const res = await get(unset);
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("retry-after")).toBe("300");
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });
});
