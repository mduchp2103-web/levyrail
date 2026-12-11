import { createHash, randomBytes } from "node:crypto";
// REAL POSTGRES: ADR-005 §8 item 1, the whole path the end-to-end test walks — the wired process
// takes a sign-in request, keeps the message in its outbox, the route hands it to the test, and
// the token in its link is consumed exactly once (reading the outbox consumes nothing).
// Two addresses stand for two people: each reads only their own message and token.
import { type Db, signInWithMagicLink } from "@levyrail/db";
import * as schema from "@levyrail/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { tokenHash } from "../src/auth/identity.js";
import { createAuthPool, loadApiConfig, main } from "../src/main.js";

const E2E = "e2e-canary-".padEnd(40, "e");
const base = {
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "s".repeat(40),
  LEVYRAIL_IP_HASH_KEY: "i".repeat(40),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  LEVYRAIL_ENV: "development",
  LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
  LEVYRAIL_HUMAN_CHECK: "fake",
  PORT: "0",
};

describePg("the e2e outbox route in the wired process (real Postgres)", () => {
  let pg: FreshPostgres;
  let url: string;
  beforeAll(async () => {
    pg = await freshPostgres();
    const r: unknown = await pg.admin.execute(sql`select current_database() as name`);
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${(r as { rows: { name: string }[] }).rows[0]?.name ?? ""}`;
    url = u.toString();
  });
  afterAll(async () => {
    await pg.close();
  });

  const started = async (
    env: Record<string, string | undefined>,
    probe: (origin: string) => Promise<void>,
  ) => {
    const api = await main({ ...base, DATABASE_URL: url, ...env });
    try {
      await probe(`http://127.0.0.1:${String(api.port)}`);
    } finally {
      await api.close();
    }
  };
  const request = (origin: string, email: string) =>
    fetch(`${origin}/v1/auth/magic-link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, turnstile_token: "fake-human-token" }),
    });
  const read = (origin: string, email: string, secret: string | null = E2E) =>
    fetch(`${origin}/internal/e2e/outbox?to=${encodeURIComponent(email)}`, {
      headers: secret === null ? {} : { Authorization: `Bearer ${secret}` },
    });
  /** The message is sent after the answer, so the test waits for it (up to 5 s). */
  const waitFor = async (origin: string, email: string) => {
    for (let i = 0; i < 100; i++) {
      const res = await read(origin, email);
      if (res.status === 200) return (await res.json()) as { to: string; text: string };
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the message never reached the outbox");
  };
  const tokenOf = (text: string): string => {
    const m = /#token=([A-Za-z0-9_-]+)/.exec(text);
    if (m?.[1] === undefined) throw new Error("no token in the message");
    return m[1];
  };

  it("request → outbox → the link's token is consumed once, each address its own", async () => {
    const outbox = { ...base, LEVYRAIL_EMAIL_PROVIDER: "outbox", LEVYRAIL_E2E_SECRET: E2E };
    const authPool = createAuthPool(loadApiConfig({ ...outbox, DATABASE_URL: url }), {
      authDatabaseUrl: null,
      appOrigin: base.LEVYRAIL_APP_ORIGIN,
      email: { provider: "fake" },
      humanCheck: { kind: "fake" },
    });
    const auth = drizzle(authPool, { schema }) as unknown as Db;
    try {
      await started(outbox, async (origin) => {
        expect((await request(origin, "Ann@Example.com")).status).toBe(202);
        expect((await request(origin, "bob@example.com")).status).toBe(202);
        const ann = await waitFor(origin, "ann@example.com");
        const bob = await waitFor(origin, "bob@example.com");
        expect(ann.to).toBe("ann@example.com");
        expect(bob.to).toBe("bob@example.com");
        expect(tokenOf(ann.text)).not.toBe(tokenOf(bob.text));
        // Reading again, and reading the other address, changes nothing about the token.
        expect((await waitFor(origin, "ann@example.com")).text).toBe(ann.text);
        // The secret is required: without it the message is not reachable at all.
        expect((await read(origin, "ann@example.com", null)).status).toBe(404);
        expect((await read(origin, "ann@example.com", `${E2E}x`)).status).toBe(404);
        // The token of each address works once, and only for that address. 0105 (#385): a token
        // is spent by the sign-in step, so "it is real" means it signs that person in.
        const signIn = async (token: string | undefined) => {
          const s = await signInWithMagicLink(auth, {
            tokenHash: tokenHash(token) ?? "",
            sessionSecretHash: createHash("sha256").update(randomBytes(32)).digest("hex"),
            ipHmac: createHash("sha256").update("ip").digest("hex"),
            sessionTtlSeconds: 3600,
            signupsPerIpDay: 1000,
            budgetLimitMicros: 1_000_000n,
            budgetCurrency: "USD",
          });
          if (s === null) return null;
          const r: unknown = await pg.admin.execute(
            sql`select email from people where id = ${s.personId}`,
          );
          return (r as { rows: { email: string }[] }).rows[0]?.email ?? null;
        };
        expect(await signIn(tokenOf(ann.text))).toBe("ann@example.com");
        expect(await signIn(tokenOf(ann.text))).toBeNull();
        expect(await signIn(tokenOf(bob.text))).toBe("bob@example.com");
      });
    } finally {
      await authPool.end();
    }
  });

  it("with any other e-mail provider the route is absent, secret or not", async () => {
    await started(
      { ...base, LEVYRAIL_EMAIL_PROVIDER: "fake", LEVYRAIL_E2E_SECRET: E2E },
      async (origin) => {
        expect((await request(origin, "ann@example.com")).status).toBe(202);
        const res = await read(origin, "ann@example.com");
        expect(res.status).toBe(404);
        expect(((await res.json()) as { code: string }).code).toBe("not_found");
      },
    );
  });
});
