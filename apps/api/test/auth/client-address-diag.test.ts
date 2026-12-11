// ADR-005 §13: `GET /public/diag/client-address` says, for one request, which entry of
// X-Forwarded-For and which of True-Client-IP / CF-Connecting-IP / X-Real-IP carries which
// address, as keyed tags only. Registered only with `LEVYRAIL_CLIENT_ADDRESS_DIAG=true` outside
// production, and answers only to the E2E secret. No database, no tenant data (two tenants: N/A;
// two visitors below stand for two clients behind one proxy).
import type { Db } from "@levyrail/db";
import type { Context } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";
import { freshPglite } from "../../../../packages/db/test/pglite.js";
import { createApp } from "../../src/index.js";

const SECRET = "e2e-canary-".padEnd(40, "e");
const SESSION = "session-canary-".padEnd(40, "s");
const IP_KEY = "iphash-canary-".padEnd(40, "i");
const PATH = "/public/diag/client-address";
let stubDb: Db;
let closeDb: () => Promise<void>;
beforeAll(async () => {
  const { client, db } = await freshPglite();
  stubDb = db;
  closeDb = () => client.close();
});
afterAll(async () => closeDb());
const socketOf = (c: Context) => c.req.header("X-Test-Socket");

const appWith = (diag: boolean) =>
  createApp({
    db: stubDb,
    apiKey: { pepper: "p".repeat(40) },
    ...(diag ? { clientAddressDiag: { secret: SECRET } } : {}),
    rateLimit: { ipHashKey: IP_KEY, trustedProxyHops: 2, socketAddress: socketOf },
  });

interface Answer {
  hops: number;
  forwarded_for_count: number;
  forwarded_for_tags: (string | null)[];
  counted_tag: string | null;
  header_tags: Record<string, string | null>;
}
const ask = async (
  app: ReturnType<typeof appWith>,
  headers: Record<string, string>,
  auth: string | null = `Bearer ${SECRET}`,
) => {
  const res = await app.request(PATH, {
    headers: {
      ...(auth === null ? {} : { Authorization: auth }),
      "X-Test-Socket": "10.0.0.9",
      "X-Forwarded-For": "192.0.2.1, 192.0.2.2",
      ...headers,
    },
  });
  const text = await res.text();
  return { res, text, body: res.status === 200 ? (JSON.parse(text) as Answer) : null };
};

describe("GET /public/diag/client-address (ADR-005 §13)", () => {
  it("does not exist without the flag: the answer of any unknown path, secret or not", async () => {
    const off = await ask(appWith(false), {});
    const unknown = await appWith(false).request("/public/diag/nothing", {
      headers: { "X-Test-Socket": "10.0.0.9", "X-Forwarded-For": "192.0.2.1, 192.0.2.2" },
    });
    expect(off.res.status).toBe(404);
    expect(off.res.status).toBe(unknown.status);
  });

  it("with the flag, a wrong or missing secret gets the same 404 as the route being off", async () => {
    const off = await ask(appWith(false), {}, null);
    for (const auth of [null, "Bearer wrong", "Bearer ", `Bearer ${SECRET}x`, SECRET]) {
      const r = await ask(appWith(true), {}, auth);
      expect(r.res.status).toBe(404);
      expect(JSON.parse(r.text)).toMatchObject({ code: "not_found" });
      expect(r.res.headers.get("content-type")).toBe(off.res.headers.get("content-type"));
    }
  });

  it("answers the chain tags and the header tags, and never an address or a header value", async () => {
    const { res, body, text } = await ask(appWith(true), {
      "X-Forwarded-For": "203.0.113.77, 198.51.100.99",
      "True-Client-IP": "203.0.113.77",
      "CF-Connecting-IP": "198.51.100.99",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(body?.hops).toBe(2);
    expect(body?.forwarded_for_count).toBe(2);
    expect(Object.keys(body?.header_tags ?? {}).sort()).toEqual([
      "CF-Connecting-IP",
      "True-Client-IP",
      "X-Real-IP",
    ]);
    // The tag of a header equals the tag of the chain entry with the same address: that is the point.
    expect(body?.header_tags["True-Client-IP"]).toBe(body?.forwarded_for_tags[0]);
    expect(body?.header_tags["CF-Connecting-IP"]).toBe(body?.forwarded_for_tags[1]);
    expect(body?.header_tags["X-Real-IP"]).toBeNull();
    expect(body?.counted_tag).toBe(body?.forwarded_for_tags[0]);
    expect(text).not.toMatch(/203\.0\.113\.77|198\.51\.100\.99/);
    expect(text).not.toMatch(/canary/);
  });

  it("two visitors behind one proxy have two tags; a value that is not an address has none", async () => {
    const a = (await ask(appWith(true), { "True-Client-IP": "203.0.113.1" })).body;
    const b = (await ask(appWith(true), { "True-Client-IP": "203.0.113.2" })).body;
    const junk = (await ask(appWith(true), { "True-Client-IP": "not-an-ip" })).body;
    expect(a?.header_tags["True-Client-IP"]).toMatch(/^[0-9a-f]{8}$/);
    expect(a?.header_tags["True-Client-IP"]).not.toBe(b?.header_tags["True-Client-IP"]);
    expect(junk?.header_tags["True-Client-IP"]).toBeNull();
  });

  it("is not part of the API contract", async () => {
    const { buildOpenApi } = await import("../../src/openapi.js");
    expect(JSON.stringify(buildOpenApi())).not.toMatch(/diag\/client-address/);
  });
});

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const deployed = {
  DATABASE_URL: URL_,
  LEVYRAIL_SESSION_SECRET: SESSION,
  LEVYRAIL_IP_HASH_KEY: IP_KEY,
  LEVYRAIL_TRUSTED_PROXY_HOPS: "2",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};
const load = (mode: "staging" | "production", extra: Record<string, string>) =>
  loadAuthConfig({ ...deployed, LEVYRAIL_ENV: mode, ...extra }, mode, URL_);
const refusal = (mode: "staging" | "production", extra: Record<string, string>) => {
  try {
    load(mode, extra);
  } catch (e) {
    expect(e).toBeInstanceOf(AuthConfigError);
    expect((e as Error).message).not.toMatch(/canary/);
    return (e as Error).message;
  }
  throw new Error("accepted");
};

describe("LEVYRAIL_CLIENT_ADDRESS_DIAG at start-up (ADR-005 §13)", () => {
  it("is off when unset or false", () => {
    expect(load("staging", {}).clientAddressDiag).toBeNull();
    expect(load("staging", { LEVYRAIL_CLIENT_ADDRESS_DIAG: "false" }).clientAddressDiag).toBeNull();
    expect(load("production", {}).clientAddressDiag).toBeNull();
  });

  it("is on with true and the E2E secret outside production", () => {
    const env = { LEVYRAIL_CLIENT_ADDRESS_DIAG: "true", LEVYRAIL_E2E_SECRET: SECRET };
    expect(load("staging", env).clientAddressDiag).toEqual({ secret: SECRET });
  });

  it("is refused in production, with or without a secret", () => {
    expect(refusal("production", { LEVYRAIL_CLIENT_ADDRESS_DIAG: "true" })).toMatch(
      /LEVYRAIL_CLIENT_ADDRESS_DIAG must not be set to true in production/,
    );
    expect(
      refusal("production", { LEVYRAIL_CLIENT_ADDRESS_DIAG: "true", LEVYRAIL_E2E_SECRET: SECRET }),
    ).toMatch(/must not be set in production/);
  });

  it.each(["yes", "TRUE", "1", ""])("refuses the value %j (a typo is not 'off')", (v) => {
    expect(refusal("staging", { LEVYRAIL_CLIENT_ADDRESS_DIAG: v })).toMatch(
      /LEVYRAIL_CLIENT_ADDRESS_DIAG must be true or false/,
    );
  });

  it("needs a secret of 32 bytes that is not the session secret nor the IP hash key", () => {
    const on = { LEVYRAIL_CLIENT_ADDRESS_DIAG: "true" };
    expect(refusal("staging", on)).toMatch(/LEVYRAIL_E2E_SECRET must be set to at least 32 bytes/);
    expect(refusal("staging", { ...on, LEVYRAIL_E2E_SECRET: "short-canary" })).toMatch(/32 bytes/);
    expect(refusal("staging", { ...on, LEVYRAIL_E2E_SECRET: SESSION })).toMatch(/must differ/);
    expect(refusal("staging", { ...on, LEVYRAIL_E2E_SECRET: IP_KEY })).toMatch(/must differ/);
  });
});
