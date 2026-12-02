// Issues #458 and #542 (docs/lev-012/spec.md §5.1, docs/lev-005/deploy-spec.md §8 check 1). A value
// a client sends when it connects replaces the role's default, so the API pools must never ask for
// a longer idle-in-transaction limit than the runtime roles carry (15 s, issue #435): an idle
// transaction holds the lock the kill switch waits on. And LEVYRAIL_KILL_SWITCH_WAIT_MS is read at
// start-up and reaches the app. Two-tenant data: N/A (configuration only, no row is read).
import { afterEach, describe, expect, it, vi } from "vitest";

const seen: Record<string, unknown>[] = [];
vi.mock("../src/app.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/app.js")>();
  return {
    ...real,
    createApp: (deps: Record<string, unknown>) => {
      seen.push(deps);
      return real.createApp(deps as unknown as Parameters<typeof real.createApp>[0]);
    },
  };
});
const {
  ApiConfigError,
  IDLE_IN_TRANSACTION_MAX_MS,
  createAuthPool,
  createPool,
  loadApiConfig,
  main,
} = await import("../src/main.js");
const { loadAuthConfig } = await import("../src/auth/config.js");

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const AUTH_URL = "postgres://auth_runtime:pw-canary-78@127.0.0.1:1/none";
const good = {
  LEVYRAIL_ENV: "production",
  DATABASE_URL: URL_,
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
};
const signIn = {
  authDatabaseUrl: AUTH_URL,
  appOrigin: "https://app.example.com",
  email: { provider: "fake" },
  humanCheck: { kind: "fake" },
} as const;
afterEach(() => {
  seen.length = 0;
});

describe("the idle-in-transaction limit of the API pools (#458)", () => {
  const idleOf = async (budget: string | undefined) => {
    const config = loadApiConfig(
      budget === undefined ? good : { ...good, LEVYRAIL_REQUEST_TIMEOUT_MS: budget },
    );
    const [pool, auth] = [createPool(config), createAuthPool(config, signIn)];
    const read = (p: typeof pool) =>
      (p.options as { idle_in_transaction_session_timeout?: number })
        .idle_in_transaction_session_timeout;
    const both = [read(pool), read(auth)];
    await Promise.all([pool.end(), auth.end()]);
    return both;
  };

  it("is the role's 15 s at the default budget, not 2 x 10 s", async () => {
    expect(IDLE_IN_TRANSACTION_MAX_MS).toBe(15_000);
    expect(await idleOf(undefined)).toEqual([15_000, 15_000]);
  });

  it("never rises above 15 s, whatever the request budget", async () => {
    expect(await idleOf("7500")).toEqual([15_000, 15_000]); // exactly at the cap
    expect(await idleOf("7501")).toEqual([15_000, 15_000]);
    expect(await idleOf("60000")).toEqual([15_000, 15_000]); // the largest budget: was 120 s
  });

  it("stays 2 x the budget below the cap: a short budget still frees its connection early", async () => {
    expect(await idleOf("1000")).toEqual([2_000, 2_000]);
    expect(await idleOf("7499")).toEqual([14_998, 14_998]);
  });

  it("is always sent: an absent or 0 value would leave a session with no limit where the role has none", async () => {
    for (const budget of [undefined, "1000", "60000"])
      for (const idle of await idleOf(budget)) {
        expect(idle).toBeGreaterThan(0);
        expect(idle).toBeLessThanOrEqual(15_000);
      }
  });
});

// Independent review of #617: node-postgres merges the parsed URL over the pool's settings.
describe("a connection URL may not replace the pools' limits (#458)", () => {
  const LIMITS = ["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout"];
  const deployed = {
    LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
    LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
    LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
    LEVYRAIL_APP_ORIGIN: "https://app.example.com",
    LEVYRAIL_EMAIL_PROVIDER: "fake",
    LEVYRAIL_HUMAN_CHECK: "fake",
  };

  it("DATABASE_URL with one of them refuses the start, naming the variable and never the value", () => {
    for (const name of LIMITS)
      for (const url of [`${URL_}?${name}=120000`, `${URL_}?sslmode=require&${name}=77`])
        expect(() => loadApiConfig({ ...good, DATABASE_URL: url })).toThrow(
          /^DATABASE_URL must not set [a-z_, ]+$/,
        );
    expect(() => loadApiConfig({ ...good, DATABASE_URL: `${URL_}?lock_timeout=120000` })).toThrow(
      ApiConfigError,
    );
  });

  it("DATABASE_URL_AUTH with one of them refuses the start too", () => {
    for (const name of LIMITS)
      expect(() =>
        loadAuthConfig(
          { ...deployed, DATABASE_URL_AUTH: `${AUTH_URL}?${name}=120000` },
          "staging",
          URL_,
        ),
      ).toThrow(/^DATABASE_URL_AUTH must not set [a-z_, ]+$/);
    // the same settings with a plain URL start
    expect(
      loadAuthConfig({ ...deployed, DATABASE_URL_AUTH: AUTH_URL }, "staging", URL_).signIn
        ?.authDatabaseUrl,
    ).toBe(AUTH_URL);
  });

  it("other parameters stay allowed", () => {
    const url = `${URL_}?sslmode=require&application_name=x`;
    expect(loadApiConfig({ ...good, DATABASE_URL: url }).databaseUrl).toBe(url);
  });
});

describe("LEVYRAIL_KILL_SWITCH_WAIT_MS is read at start-up (#542)", () => {
  it("defaults to the spec's 20 000 and takes a whole number of ms from 500 to 60 000", () => {
    expect(loadApiConfig(good).killSwitchWaitMs).toBe(20_000);
    for (const [raw, ms] of [
      ["500", 500],
      ["3000", 3_000],
      ["60000", 60_000],
    ] as const)
      expect(loadApiConfig({ ...good, LEVYRAIL_KILL_SWITCH_WAIT_MS: raw }).killSwitchWaitMs).toBe(
        ms,
      );
  });

  it("refuses the start on a value that is not one: never a silent default", () => {
    for (const bad of ["", "0", "499", "60001", "1e3", "-1", "20s", " 3000", "3000.5"])
      expect(() => loadApiConfig({ ...good, LEVYRAIL_KILL_SWITCH_WAIT_MS: bad })).toThrow(
        ApiConfigError,
      );
    // the message names the variable and never the value
    expect(() => loadApiConfig({ ...good, LEVYRAIL_KILL_SWITCH_WAIT_MS: "canary-77" })).toThrow(
      /^LEVYRAIL_KILL_SWITCH_WAIT_MS must be [^7]*$/,
    );
  });

  const env = {
    ...good,
    LEVYRAIL_ENV: "development",
    LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
    LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
    LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
    LEVYRAIL_SIGNUPS_ENABLED: "false",
    PORT: "0",
  };
  const started = async (extra: Record<string, string>) => {
    const api = await main({ ...env, ...extra });
    await api.close();
    expect(seen).toHaveLength(1);
    return seen[0] ?? {};
  };

  it("main() gives createApp the configured wait, next to the request budget", async () => {
    const deps = await started({
      LEVYRAIL_KILL_SWITCH_WAIT_MS: "3000",
      LEVYRAIL_REQUEST_TIMEOUT_MS: "9000",
    });
    expect(deps.killSwitchWaitMs).toBe(3_000);
    expect(deps.timeoutMs).toBe(9_000);
  });

  it("unset: main() passes the default 20 000 (the route still holds it under its budget)", async () => {
    expect((await started({})).killSwitchWaitMs).toBe(20_000);
  });
});
