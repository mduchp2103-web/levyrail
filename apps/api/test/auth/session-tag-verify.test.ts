// ADR-005 §9 item 2 (issue #340): the answer of verify that sets the cookies carries the tag of the
// NEW session, and only that one; a failed verify has no session to name. PGlite, all migrations.
// Two tenants: two addresses sign in; each answer names its own session, and the tag is the one
// `GET /v1/session` then answers with.
import type { PGlite } from "@electric-sql/pglite";
import { type Db, createMagicLink } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshPglite } from "../../../../packages/db/test/pglite.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { keyedHash, newToken, normalizeEmail, tokenHash } from "../../src/auth/identity.js";
import type { AuthDeps } from "../../src/auth/magic-link.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { SESSION_COOKIE, readCookie, sessionTag } from "../../src/auth/session-cookie.js";
import { createApp } from "../../src/index.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "s".repeat(40);
const KEY = "k".repeat(32);
let client: PGlite;
let db: Db;
beforeEach(async () => {
  await awaitSafeWindow();
  ({ client, db } = await freshPglite());
});
afterEach(async () => {
  await client.close();
});

const auth = (over: Partial<AuthDeps> = {}): AuthDeps => ({
  authDb: db,
  limitDb: db,
  humanCheck: fakeHumanCheck(),
  emailSender: new FakeEmailSender(),
  ipHashKey: KEY,
  appOrigin: "https://app.example.com",
  verify: { signupsPerIpDay: 5, freeBudgetMicros: 5_000_000n },
  ...over,
});
const app = (a: AuthDeps | { disabled: true } | undefined, ip = "203.0.113.7") =>
  createApp({
    db,
    apiKey: { pepper: "p".repeat(40) },
    session: { sessionSecret: SECRET },
    rateLimit: { ipHashKey: KEY, socketAddress: () => ip, ipPerMinute: 120 },
    ...(a === undefined ? {} : { auth: a }),
  });
/** An app whose sign-in routes see `ip` as the client address. */
const appFrom = (ip: string, over: Partial<AuthDeps> = {}) =>
  app(auth({ socketAddress: () => ip, ...over }), ip);

async function issue(email: string): Promise<string> {
  const token = newToken();
  const hash = tokenHash(token);
  const address = normalizeEmail(email);
  if (hash === null || address === null) throw new Error("no hash");
  expect(
    await createMagicLink(db, {
      email: address,
      tokenHash: hash,
      ipHmac: keyedHash(KEY, "ip", "198.51.100.1"),
      ttlSeconds: 900,
      maxLive: 3,
    }),
  ).toBe(true);
  return token;
}
const verify = (a: ReturnType<typeof app>, body: unknown, headers: Record<string, string> = {}) =>
  a.request("/v1/auth/magic-link/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const cookieHeader = (res: Response): string =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

const TAG = "Levyrail-Session";
const sessionIdOf = (res: Response): string => {
  const value = readCookie(cookieHeader(res), SESSION_COOKIE);
  if (value === null) throw new Error("no session cookie");
  return value.split(".")[0] ?? "";
};

describe("the verify answer names the new session (ADR-005 §9)", () => {
  it("two sign-ins: each answer carries the tag of its own session, and GET /v1/session says the same", async () => {
    const ann = await verify(appFrom("203.0.113.7"), { token: await issue("ann@example.com") });
    const bob = await verify(appFrom("198.51.100.9"), { token: await issue("bob@example.com") });
    expect([ann.status, bob.status]).toEqual([200, 200]);
    const tags = [ann, bob].map((r) => r.headers.get(TAG));
    expect(tags).toEqual([
      sessionTag(SECRET, sessionIdOf(ann)),
      sessionTag(SECRET, sessionIdOf(bob)),
    ]);
    expect(tags[0]).not.toBe(tags[1]);
    for (const [res, tag] of [
      [ann, tags[0]],
      [bob, tags[1]],
    ] as const) {
      const me = await appFrom("203.0.113.7").request("/v1/session", {
        headers: { Cookie: cookieHeader(res) },
      });
      expect([me.status, me.headers.get(TAG)]).toEqual([200, tag]);
    }
  });

  it("tab 2 signs in while the jar still holds tab 1's cookie: the answer names the NEW session", async () => {
    const first = await verify(appFrom("203.0.113.7"), { token: await issue("ann@example.com") });
    const second = await verify(
      appFrom("198.51.100.9"),
      { token: await issue("bob@example.com") },
      { Cookie: cookieHeader(first) },
    );
    expect(second.status).toBe(200);
    expect(second.headers.get(TAG)).toBe(sessionTag(SECRET, sessionIdOf(second)));
    expect(second.headers.get(TAG)).not.toBe(first.headers.get(TAG));
  });

  it("a verify that fails has no session to name: no tag", async () => {
    const a = appFrom("203.0.113.7");
    const bad = await verify(a, { token: "not-a-token" });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.headers.get(TAG)).toBeNull();
    expect(bad.headers.getSetCookie()).toEqual([]);
  });
});
