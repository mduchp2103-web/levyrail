// F16-55 (round 6): a Slack that never answers ends the install callback in the redirect to the
// settings page with `error=provider_unavailable` after the exchange deadline, not in the request's
// own 503. Fake store and fetch; no database. Two tenants: not applicable (the flow is read, the
// grant never comes).
import { createHash } from "node:crypto";
import type { FetchLike } from "@levyrail/oauth-core";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/auth.js";
import { type SlackInstallDeps, registerSlackInstallRoutes } from "../src/routes/slack-install.js";

const ORIGIN = "https://app.levyrail.test";
const STATE = "b".repeat(43);

describe("the Slack install callback has one deadline for its exchange (F16-55)", () => {
  it("a Slack that never answers: 303 to the settings page, provider_unavailable", async () => {
    const hang: FetchLike = () => new Promise<never>(() => undefined);
    const slack = {
      client: { clientId: "1234567890.0987654321", clientSecret: "slack-secret-0123456789" },
      store: {
        begin: () => Promise.resolve("begun"),
        find: (hash: string) =>
          Promise.resolve(
            hash === createHash("sha256").update(STATE).digest("hex") ? { orgId: "org-a" } : null,
          ),
        complete: () => Promise.reject(new Error("not reached")),
      },
      fetch: hang,
      appOrigin: ORIGIN,
      signedIn: () => Promise.reject(new Error("not reached")),
      sealInstallation: () => {
        throw new Error("not reached");
      },
      exchangeDeadlineMs: 300,
    } as unknown as SlackInstallDeps;
    const app = new Hono<Env>();
    registerSlackInstallRoutes(app, slack);
    const started = Date.now();
    const r = await app.request(`/v1/chat/slack/install/callback?code=c1&state=${STATE}`, {
      headers: { Cookie: `__Host-levyrail_oauth=${STATE}` },
    });
    expect(r.status).toBe(303);
    expect(r.headers.get("Location")).toBe(
      `${ORIGIN}/settings/notifications?error=provider_unavailable`,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(Date.now() - started).toBeLessThan(1_500);
  }, 5_000);
});
