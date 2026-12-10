// Issue #515 (review): `main()` gives the app the settings it read. Nothing reads `dailyActionLimit`
// yet (the propose route and GET /v1/usage will), so the wiring is seen where it happens: the
// options `createApp` is called with. Development: no role gate, a lazy pool, no database needed.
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
const { apiKeyOptions, main } = await import("../src/main.js");

const env = {
  LEVYRAIL_ENV: "development",
  DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
  PORT: "0",
};
afterEach(() => {
  seen.length = 0;
});

describe("main() wires the daily quota and the key limit to the app (#515)", () => {
  const started = async (extra: Record<string, string>) => {
    const api = await main({ ...env, ...extra });
    await api.close();
    expect(seen).toHaveLength(1);
    return seen[0] ?? {};
  };

  it("LEVYRAIL_FREE_DAILY_ACTIONS reaches createApp as dailyActionLimit, apart from the key limit", async () => {
    const deps = await started({ LEVYRAIL_FREE_DAILY_ACTIONS: "7", LEVYRAIL_FREE_MAX_KEYS: "3" });
    expect(deps.dailyActionLimit).toBe(7);
    expect(deps.maxLiveKeys).toBe(3);
  });

  it("unset: the ADR's 100, never an absent limit", async () => {
    expect((await started({})).dailyActionLimit).toBe(100);
  });

  it("0 is passed as 0 (closed), not as a default", async () => {
    expect((await started({ LEVYRAIL_FREE_DAILY_ACTIONS: "0" })).dailyActionLimit).toBe(0);
  });

  it("LEVYRAIL_FREE_MAX_CLIENTS and LEVYRAIL_RL_CLIENTS_PER_HOUR reach createApp (ADR-005 §12)", async () => {
    const set = await started({
      LEVYRAIL_FREE_MAX_CLIENTS: "5",
      LEVYRAIL_RL_CLIENTS_PER_HOUR: "9",
    });
    expect([set.maxClients, set.clientsPerHour]).toEqual([5, 9]);
  });

  it("unset: the client limits are the ADR's 3 and 30", async () => {
    const unset = await started({});
    expect([unset.maxClients, unset.clientsPerHour]).toEqual([3, 30]);
  });
});

describe("the mode of the keys the app mints (Codex round 4: production minted lr_test_)", () => {
  it("only production mints live keys; every other runtime env mints test keys", () => {
    const pepper = "p".repeat(32);
    expect(apiKeyOptions("production", pepper)).toEqual({ pepper, mode: "live" });
    for (const e of ["development", "test", "staging", ""])
      expect(apiKeyOptions(e, pepper)).toEqual({ pepper, mode: "test" });
  });

  it("main() hands the app the pepper and the mode, not the pepper alone", async () => {
    const api = await main({ ...env });
    await api.close();
    expect(seen[0]?.apiKey).toEqual({ pepper: env.LEVYRAIL_API_KEY_PEPPER, mode: "test" });
  });
});

describe("main() wires the chat link key to the app (F2 spec §4.15)", () => {
  it("LEVYRAIL_CHAT_CODE_KEY reaches createApp decoded, as chat.codeKey", async () => {
    const api = await main({
      ...env,
      LEVYRAIL_CHAT_CODE_KEY: Buffer.alloc(32, 0x21).toString("base64"),
    });
    await api.close();
    const chat = seen[0]?.chat as { codeKey: Uint8Array } | undefined;
    expect(Buffer.from(chat?.codeKey ?? [])).toEqual(Buffer.alloc(32, 0x21));
  });

  it("unset: no chat key is passed, so the chat routes are not registered", async () => {
    const api = await main({ ...env });
    await api.close();
    expect(seen[0]).toBeDefined();
    expect(seen[0]).not.toHaveProperty("chat");
  });
});

describe("main() wires the e-mail check routes to the sign-in sender (F2 spec §4.15)", () => {
  const signInOn = {
    LEVYRAIL_SIGNUPS_ENABLED: "true",
    LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
    LEVYRAIL_EMAIL_PROVIDER: "fake",
    LEVYRAIL_HUMAN_CHECK: "fake",
  };

  it("sign-in on: createApp gets emailChecks with the sender of the sign-in message and its origin", async () => {
    const api = await main({ ...env, ...signInOn });
    await api.close();
    const checks = seen[0]?.emailChecks as { emailSender: unknown; appOrigin: string } | undefined;
    expect(checks?.appOrigin).toBe("http://localhost:5173");
    const auth = seen[0]?.auth as { emailSender: unknown; appOrigin: string };
    // the same sender object: a check mail leaves by the route the sign-in mail takes
    expect(checks?.emailSender).toBe(auth.emailSender);
    expect(auth.appOrigin).toBe(checks?.appOrigin);
  });

  it("sign-in off: no emailChecks, so the routes are not registered", async () => {
    const api = await main({ ...env });
    await api.close();
    expect(seen[0]).not.toHaveProperty("emailChecks");
  });
});

describe("main() wires the login providers to the app (ADR-011 §2.7)", () => {
  const signInOn = {
    LEVYRAIL_SIGNUPS_ENABLED: "true",
    LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
    LEVYRAIL_EMAIL_PROVIDER: "fake",
    LEVYRAIL_HUMAN_CHECK: "fake",
  };
  const github = {
    LEVYRAIL_OAUTH_GITHUB_CLIENT_ID: "Iv1.0123456789abcdef",
    LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET: "gh-secret-0123456789abcdef0123456789abcdef",
  };

  it("with sign-in on and a pair set, createApp gets oauthLogin with that provider", async () => {
    const api = await main({ ...env, ...signInOn, ...github });
    await api.close();
    expect(seen[0]?.oauthLogin).toEqual({
      providers: {
        github: {
          clientId: github.LEVYRAIL_OAUTH_GITHUB_CLIENT_ID,
          clientSecret: github.LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET,
        },
      },
    });
  });

  it("no pair set: no oauthLogin property", async () => {
    const api = await main({ ...env, ...signInOn });
    await api.close();
    expect(seen[0]).not.toHaveProperty("oauthLogin");
  });

  it("sign-in off: a pair set is not passed (the routes need the sign-in ones)", async () => {
    const api = await main({ ...env, ...github });
    await api.close();
    expect(seen[0]).not.toHaveProperty("oauthLogin");
  });
});

describe("main() wires the Telegram webhook secret to the app (F2 spec §6)", () => {
  const secret = "ab".repeat(32);
  const chat = { LEVYRAIL_CHAT_CODE_KEY: Buffer.alloc(32, 0x21).toString("base64") };

  it("LEVYRAIL_TELEGRAM_WEBHOOK_SECRET reaches createApp as telegram.webhookSecret", async () => {
    const api = await main({ ...env, ...chat, LEVYRAIL_TELEGRAM_WEBHOOK_SECRET: secret });
    await api.close();
    expect(seen[0]?.telegram).toEqual({ webhookSecret: secret });
  });

  it("unset: no telegram property, so the webhook route is not registered", async () => {
    const api = await main({ ...env, ...chat });
    await api.close();
    expect(seen[0]).not.toHaveProperty("telegram");
  });
});
