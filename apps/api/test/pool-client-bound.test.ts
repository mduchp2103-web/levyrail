// F13-21 (C13, API half): a connection that goes silent with no reset (a firewall that drops
// packets, a failover without a FIN) must not hold a request or a pool slot for ever. The server's
// `statement_timeout` cannot help when the server is not heard; the client needs its own bound on a
// query (`query_timeout`, a little above the server's so the server's answer wins when it can speak)
// and TCP keep-alive so a dead peer is found while a connection idles. Configuration only: no row is
// read, so the two-tenant rule does not apply.
import { describe, expect, it } from "vitest";
import { createAuthPool, createPool, loadApiConfig } from "../src/main.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const AUTH_URL = "postgres://auth_runtime:pw-canary-78@127.0.0.1:1/none";
const config = loadApiConfig({
  LEVYRAIL_ENV: "production",
  DATABASE_URL: URL_,
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
});
const signIn = {
  authDatabaseUrl: AUTH_URL,
  appOrigin: "https://app.example.com",
  email: { provider: "fake" },
  humanCheck: { kind: "fake" },
} as unknown as Parameters<typeof createAuthPool>[1];

type Opts = { query_timeout?: number; keepAlive?: boolean; statement_timeout?: number };
const opts = (p: { options: unknown }) => p.options as Opts;

describe("the API pools bound a query on the client too (F13-21)", () => {
  for (const [name, make] of [
    ["tenant pool", () => createPool(config)],
    ["auth pool", () => createAuthPool(config, signIn)],
  ] as const) {
    it(`${name}: query_timeout is a little above the server's statement_timeout, keep-alive is on`, async () => {
      const pool = make();
      try {
        const o = opts(pool);
        expect(o.statement_timeout).toBe(config.requestTimeoutMs);
        expect(o.query_timeout).toBe(config.requestTimeoutMs + 5_000);
        expect(o.keepAlive).toBe(true);
      } finally {
        await pool.end();
      }
    });
  }
});
