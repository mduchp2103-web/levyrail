import { expect, it, vi } from "vitest";
import { fakeHumanCheck } from "../../apps/api/src/auth/human-check.js";
import { createApp } from "../../apps/api/src/index.js";
import { resendEmailSender } from "../../apps/api/src/auth/resend-sender.js";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";

describePg("login mail provider failure (#1286)", () => {
  it("preserves the public reply and request limit when one address cannot send mail", async () => {
    const db = await freshPostgres();
    try {
      const errors = vi.fn<(message: string, context?: unknown) => void>();
      const makeApp = (ip: string, fetch: typeof globalThis.fetch) =>
        createApp({
          db: db.app,
          apiKey: { pepper: "fixture-mail-api".repeat(3) },
          auth: {
            authDb: db.admin,
            limitDb: db.app,
            magicLinkIpPerHour: 1,
            humanCheck: fakeHumanCheck("fixture-human-check"),
            emailSender: resendEmailSender({
              apiKey: "fixture-mail-key",
              from: "sender@example.test",
              fetch,
            }),
            ipHashKey: "fixture-mail-counter".repeat(3),
            appOrigin: "https://app.example.test",
            socketAddress: () => ip,
            logger: { error: errors },
          },
        });
      const failedFetch = vi.fn<typeof fetch>(() =>
        Promise.resolve(new Response("fixture-provider-body", { status: 503 })),
      );
      const successFetch = vi.fn<typeof fetch>(() =>
        Promise.resolve(new Response(null, { status: 204 })),
      );
      const post = (app: ReturnType<typeof makeApp>, email: string) =>
        app.request("/v1/auth/magic-link", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, turnstile_token: "fixture-human-check" }),
        });
      const a = makeApp("203.0.113.7", failedFetch);
      const b = makeApp("198.51.100.9", successFetch);
      const failed = await post(a, "fail-recipient@example.test");
      const success = await post(b, "ok-recipient@example.test");
      expect(failed.status).toBe(202);
      expect(success.status).toBe(202);
      expect(await failed.text()).toBe(await success.text());
      await expect
        .poll(() => errors.mock.calls)
        .toEqual([["magic link: e-mail provider failed: resend: answered 503"]]);

      const limited = await post(a, "limited-recipient@example.test");
      expect(limited.status).toBe(429);
      expect(await limited.json()).toMatchObject({ code: "rate_limited" });
      expect(failedFetch).toHaveBeenCalledTimes(1);
      await expect.poll(() => successFetch.mock.calls.length).toBe(1);
    } finally {
      await db.close();
    }
  });
});
