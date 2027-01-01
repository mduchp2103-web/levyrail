// F16-55 (round 6, ops #2): when a login provider hangs, the callback answered with the request's
// own 503 (problem JSON in the browser window) after the whole budget. The route promises a 303
// to the sign-in page with `error=provider_unavailable`: the whole exchange with the provider
// (token call, key set, identity calls) has one deadline, below the request's limit. No database:
// the exchange fails before the database step. Two tenants: not applicable (no tenant data read).
import type { FetchLike } from "@levyrail/oauth-core";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import type { AuthDeps } from "../../src/auth/magic-link.js";
import {
  OAUTH_COOKIE,
  type OAuthLoginDeps,
  registerOAuthLoginCallback,
} from "../../src/auth/oauth-login.js";

const SECRET = "s".repeat(40);
const ORIGIN = "https://app.example.com";
const STATE = "a".repeat(43);
const deps: AuthDeps = {
  // The one read before the provider (F14-4) answers "live"; nothing else is read or written.
  authDb: { execute: () => Promise.resolve({ rows: [{ live: true }] }) } as never,
  limitDb: {} as never,
  humanCheck: fakeHumanCheck(),
  emailSender: new FakeEmailSender(),
  ipHashKey: "k".repeat(32),
  appOrigin: ORIGIN,
  socketAddress: () => "198.51.100.7",
};
const callback = (fetch: FetchLike, provider: "google" | "github", deadline: number) => {
  const oauth: OAuthLoginDeps = {
    providers: { [provider]: { clientId: "id", clientSecret: "secret" } },
    fetch,
    exchangeDeadlineMs: deadline,
  };
  const app = new Hono();
  registerOAuthLoginCallback(app, deps, oauth, SECRET);
  return app.request(`/v1/auth/oauth/${provider}/callback?code=c0de&state=${STATE}`, {
    headers: { Cookie: `${OAUTH_COOKIE}=${STATE}` },
  });
};

describe("the exchange with a login provider has one deadline (F16-55)", () => {
  it.each(["google", "github"] as const)(
    "%s never answers: 303 to the sign-in page with provider_unavailable",
    async (provider) => {
      const started = Date.now();
      const res = await callback(() => new Promise<never>(() => undefined), provider, 300);
      expect(res.status).toBe(303);
      expect(res.headers.get("Location")).toBe(`${ORIGIN}/sign-in?error=provider_unavailable`);
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      expect(Date.now() - started).toBeLessThan(1_500);
    },
    5_000,
  );
});
