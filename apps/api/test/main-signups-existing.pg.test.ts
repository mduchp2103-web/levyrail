// REAL POSTGRES: `LEVYRAIL_SIGNUPS_ENABLED=existing` reaches the verify route through `main()`
// (ADR-005 §8 item 3). Only `main()` can show that the setting is passed on: an address with an
// account signs in, an address without one gets 503 (`Retry-After: 3600`) and nothing is created,
// and Google/GitHub sign-in is still wired (the provider list is not empty). `false` keeps its
// meaning: no sign-in at all. Two addresses, two accounts (rule 16).
import { randomUUID } from "node:crypto";
import { VerifyResponse } from "@levyrail/contracts/api";
import { createMagicLink } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { newToken, normalizeEmail, tokenHash } from "../src/auth/identity.js";
import { main } from "../src/main.js";

const base = {
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "s".repeat(40),
  LEVYRAIL_IP_HASH_KEY: "i".repeat(40),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  PORT: "0",
};
const signIn = {
  LEVYRAIL_ENV: "development",
  LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
  LEVYRAIL_EMAIL_PROVIDER: "fake",
  LEVYRAIL_HUMAN_CHECK: "fake",
  LEVYRAIL_OAUTH_GITHUB_CLIENT_ID: "gh-client-id-0123",
  LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET: "gh-client-secret-4567",
};

describePg("LEVYRAIL_SIGNUPS_ENABLED=existing through main() (real Postgres)", () => {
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
  const issue = async (address: string): Promise<string> => {
    const token = newToken();
    const hash = tokenHash(token);
    const email = normalizeEmail(address);
    if (hash === null || email === null) throw new Error("no hash");
    expect(
      await createMagicLink(pg.admin, {
        email,
        tokenHash: hash,
        ipHmac: "0".repeat(64),
        ttlSeconds: 900,
        maxLive: 5,
      }),
    ).toBe(true);
    return token;
  };
  const post = (origin: string, token: string) =>
    fetch(`${origin}/v1/auth/magic-link/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
  const people = async (): Promise<number> => {
    const r: unknown = await pg.admin.execute(sql`select count(*)::int as n from people`);
    return (r as { rows: { n: number }[] }).rows[0]?.n ?? -1;
  };

  it("existing: a known address signs in, a new one is refused with nothing created; providers stay on", async () => {
    await pg.admin.execute(sql`delete from rate_limit_buckets where bucket like 'verify_ip:%'`);
    const ann = `ann-${randomUUID()}@example.com`;
    const bob = `bob-${randomUUID()}@example.com`;
    // Ann gets her account while sign-ups are open (as before the switch was set).
    let annOrg = "";
    await started({ ...signIn, LEVYRAIL_SIGNUPS_ENABLED: "true" }, async (origin) => {
      const r = await post(origin, await issue(ann));
      expect(r.status).toBe(200);
      annOrg = VerifyResponse.parse(await r.json()).org.id;
    });
    const bobToken = await issue(bob);
    const before = await people();
    await started({ ...signIn, LEVYRAIL_SIGNUPS_ENABLED: "existing" }, async (origin) => {
      const providers = (await (await fetch(`${origin}/v1/auth/providers`)).json()) as {
        providers: string[];
      };
      expect(providers.providers).toEqual(["github"]);
      const again = await post(origin, await issue(ann));
      expect(again.status).toBe(200);
      expect(VerifyResponse.parse(await again.json()).org.id).toBe(annOrg);
      const refused = await post(origin, bobToken);
      expect(refused.status).toBe(503);
      expect(refused.headers.get("Retry-After")).toBe("3600");
      expect(refused.headers.getSetCookie()).toEqual([]);
    });
    expect(await people()).toBe(before);
    // The token was kept: with sign-ups open the same token makes Bob's own account.
    await started({ ...signIn, LEVYRAIL_SIGNUPS_ENABLED: "true" }, async (origin) => {
      const r = await post(origin, bobToken);
      expect(r.status).toBe(200);
      expect(VerifyResponse.parse(await r.json()).org.id).not.toBe(annOrg);
    });
  });

  it("false keeps its meaning: no sign-in at all, no providers, no verify route", async () => {
    await started({ ...signIn, LEVYRAIL_SIGNUPS_ENABLED: "false" }, async (origin) => {
      const providers = (await (await fetch(`${origin}/v1/auth/providers`)).json()) as {
        providers: string[];
      };
      expect(providers.providers).toEqual([]);
      expect((await post(origin, newToken())).status).toBe(404);
    });
  });
});
