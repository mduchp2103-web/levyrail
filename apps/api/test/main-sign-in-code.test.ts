// ADR-005b, C4's gate (levyrail-ops #5 8069787252): the path from `LEVYRAIL_SIGNIN_CODE_ENABLED`
// through the real config loader and `main()` to the verify settings `createApp` gets, and to the
// routes it registers. Development: sign-in on with the fake sender and the fake human check, a
// lazy pool, no database needed.
import { afterEach, describe, expect, it, vi } from "vitest";

const seen: { deps: Record<string, unknown>; routes: string[] }[] = [];
vi.mock("../src/app.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/app.js")>();
  return {
    ...real,
    createApp: (deps: Record<string, unknown>) => {
      const app = real.createApp(deps as unknown as Parameters<typeof real.createApp>[0]);
      seen.push({ deps, routes: app.routes.map((r) => `${r.method} ${r.path}`) });
      return app;
    },
  };
});
const { main } = await import("../src/main.js");

const env = {
  LEVYRAIL_ENV: "development",
  DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
  LEVYRAIL_EMAIL_PROVIDER: "fake",
  LEVYRAIL_HUMAN_CHECK: "fake",
  PORT: "0",
};
afterEach(() => {
  seen.length = 0;
});

const started = async (extra: Record<string, string>) => {
  const api = await main({ ...env, ...extra });
  await api.close();
  expect(seen).toHaveLength(1);
  return seen[0] ?? { deps: {}, routes: [] };
};
const CODE_ROUTE = "POST /v1/auth/sign-in-code/verify";
const LINK_ROUTE = "POST /v1/auth/magic-link/verify";

describe("LEVYRAIL_SIGNIN_CODE_ENABLED reaches the app through main() (ADR-005b)", () => {
  it.each([
    ["unset", {}],
    ["false", { LEVYRAIL_SIGNIN_CODE_ENABLED: "false" }],
  ])("%s: the code route is not registered and the link's is", async (_name, extra) => {
    const { deps, routes } = await started(extra);
    const verify = (deps.auth as { verify: { signInCode?: boolean } }).verify;
    expect(verify.signInCode).toBe(false);
    expect(routes).not.toContain(CODE_ROUTE);
    expect(routes).toContain(LINK_ROUTE);
  });

  it("true: both routes are registered", async () => {
    const { deps, routes } = await started({ LEVYRAIL_SIGNIN_CODE_ENABLED: "true" });
    expect((deps.auth as { verify: { signInCode?: boolean } }).verify.signInCode).toBe(true);
    expect(routes).toContain(CODE_ROUTE);
    expect(routes).toContain(LINK_ROUTE);
  });

  it("any other value stops the start-up, and the message holds no value", async () => {
    await expect(main({ ...env, LEVYRAIL_SIGNIN_CODE_ENABLED: "yes-canary" })).rejects.toThrow(
      "LEVYRAIL_SIGNIN_CODE_ENABLED must be true or false",
    );
    expect(seen).toHaveLength(0);
  });
});
