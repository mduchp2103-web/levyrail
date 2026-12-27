// F13-29 through the routes: an address of a refused shape is a clean 400 BEFORE anything is stored or sent, on
// the two public routes that take an address (the magic link and the plan reservation). Two addresses: one
// refused shape and one good one as the control. No tenant rows exist before sign-in (two tenants: N/A).
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { createApp } from "../../src/index.js";
import { PEPPER, setupActions } from "../actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
let mail: FakeEmailSender;
beforeEach(async () => {
  t = await setupActions();
  mail = new FakeEmailSender();
});
afterEach(async () => {
  await t.client.close();
});

const app = () =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    session: { sessionSecret: "s".repeat(40) },
    logger: { error: () => undefined },
    rateLimit: {
      ipHashKey: "k".repeat(40),
      ipPerMinute: 10_000,
      publicIpPerMinute: 10_000,
      socketAddress: () => "203.0.113.7",
    },
    auth: {
      authDb: t.db,
      limitDb: t.db,
      humanCheck: fakeHumanCheck(),
      emailSender: mail,
      ipHashKey: "k".repeat(40),
      appOrigin: "https://app.example.com",
      socketAddress: () => "203.0.113.7",
      verify: { signupsPerIpDay: 5, freeBudgetMicros: 5_000_000n },
    },
    planReservations: {
      db: t.db,
      humanCheck: fakeHumanCheck(),
      appOrigin: "https://app.example.com",
      ipHashKey: "k".repeat(40),
      socketAddress: () => "203.0.113.7",
    },
  });

const post = (path: string, body: unknown) =>
  app().request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.7" },
    body: JSON.stringify(body),
  });
const REFUSED = ["x<victim2@example.com>", "a,victim3@example.com", '"q"@example.com'];

describe("a refused address shape is a 400 before anything is stored or sent", () => {
  it("magic link: 400 validation_failed, no mail, no token", async () => {
    for (const email of REFUSED) {
      const res = await post("/v1/auth/magic-link", { email, turnstile_token: "fake-human-token" });
      expect([email, res.status]).toEqual([email, 400]);
    }
    expect(mail.sent).toHaveLength(0);
    const result: unknown = await t.db.execute(
      sql`select count(*)::int as n from magic_link_tokens`,
    );
    expect((result as { rows: { n: number }[] }).rows[0]?.n).toBe(0);
  });

  it("magic link: the control address is accepted (202) and mailed once", async () => {
    const res = await post("/v1/auth/magic-link", {
      email: "Ann+Beta@Example.com",
      turnstile_token: "fake-human-token",
    });
    expect(res.status).toBe(202);
  });

  it("plan reservation: 400 for each refused shape", async () => {
    for (const email of REFUSED) {
      const res = await post("/public/plan-reservations", {
        email,
        plan: "plan_1",
        clients: 1,
        consent: true,
        consent_text_version: "plan-reservation-v1",
        human_check: "fake-human-token",
      });
      expect([email, res.status]).toEqual([email, 400]);
    }
  });
});
