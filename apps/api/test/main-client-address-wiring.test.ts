// ADR-005 §13: `LEVYRAIL_CLIENT_ADDRESS_SOURCE` reaches every route that counts a client address. Every
// `clientAddress` is optional in its deps type, so a place that drops it would compile and silently count the
// chain again: the wiring is seen where it happens, as in main-wiring.test.ts. Two sources are set in turn;
// each route must see the one that was set, and the default (nothing set) is the chain. No tenant data
// (two tenants: N/A).
import { afterEach, describe, expect, it, vi } from "vitest";

const seen: Record<string, unknown>[] = [];
const verifySeen: Record<string, unknown>[] = [];
const codeSeen: Record<string, unknown>[] = [];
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
vi.mock("../src/auth/magic-link-verify.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/auth/magic-link-verify.js")>();
  return {
    ...real,
    registerMagicLinkVerify: (...a: Parameters<typeof real.registerMagicLinkVerify>) => {
      verifySeen.push(a[1] as unknown as Record<string, unknown>);
      real.registerMagicLinkVerify(...a);
    },
  };
});
vi.mock("../src/auth/sign-in-code-verify.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/auth/sign-in-code-verify.js")>();
  return {
    ...real,
    registerSignInCodeVerify: (...a: Parameters<typeof real.registerSignInCodeVerify>) => {
      codeSeen.push(a[1] as unknown as Record<string, unknown>);
      real.registerSignInCodeVerify(...a);
    },
  };
});
const { main } = await import("../src/main.js");

const env = {
  LEVYRAIL_ENV: "development",
  DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
  DATABASE_URL_AUTH: "postgres://auth:pw-canary-88@127.0.0.1:1/none",
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_SIGNUPS_ENABLED: "true",
  LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
  LEVYRAIL_EMAIL_PROVIDER: "fake",
  LEVYRAIL_HUMAN_CHECK: "fake",
  LEVYRAIL_SIGNIN_CODE_ENABLED: "true",
  PORT: "0",
};
afterEach(() => {
  seen.length = 0;
  verifySeen.length = 0;
  codeSeen.length = 0;
});

const started = async (extra: Record<string, string>) => {
  const api = await main({ ...env, ...extra });
  await api.close();
  expect(seen).toHaveLength(1);
  return seen[0] ?? {};
};
const at = (o: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], o);

describe("main() hands the client address source to every counting route (ADR-005 §13)", () => {
  it("nothing set: the chain, everywhere", async () => {
    const deps = await started({});
    expect(at(deps, "rateLimit", "clientAddress")).toEqual({ kind: "chain" });
    expect(at(deps, "auth", "clientAddress")).toEqual({ kind: "chain" });
    expect(at(verifySeen[0], "clientAddress")).toEqual({ kind: "chain" });
    expect(at(codeSeen[0], "clientAddress")).toEqual({ kind: "chain" });
    expect(at(deps, "planReservations", "clientAddress")).toEqual({ kind: "chain" });
  });

  it("true-client-ip: the per-IP middleware, sign-in, both verify routes and the reservations see it", async () => {
    const want = { kind: "header", header: "true-client-ip" };
    const deps = await started({ LEVYRAIL_CLIENT_ADDRESS_SOURCE: "true-client-ip" });
    expect(at(deps, "rateLimit", "clientAddress")).toEqual(want);
    expect(at(deps, "auth", "clientAddress")).toEqual(want);
    expect(at(verifySeen[0], "clientAddress")).toEqual(want);
    expect(codeSeen).toHaveLength(1);
    expect(at(codeSeen[0], "clientAddress")).toEqual(want);
    expect(at(deps, "planReservations")).toBeDefined();
    expect(at(deps, "planReservations", "clientAddress")).toEqual(want);
  });
});
