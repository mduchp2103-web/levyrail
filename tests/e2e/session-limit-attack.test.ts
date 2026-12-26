// The per-session limit of the dashboard routes over HTTP, against a running stack and two tenants
// (ADR-005 §2.5, api-spec §6.3b, hard rule 2): one session is limited over all the routes behind the
// session gate, another org's session and an agent key are not, and a request that is refused before
// the count (no CSRF token) never spends the session's calls.
//
// Runs only with E2E_BASE_URL, E2E_OUTBOX_SECRET and E2E_SESSION_LIMIT=1; otherwise it is skipped.
// The limit is the stack's own (60 a minute by default); the burst is long enough for a fixed
// window that rolls over once. One run makes 2 sign-ups.
import { describe, expect, it } from "vitest";
import { json } from "./client.js";
import { agentKey, outboxSecret, signUp, stack, target } from "./support.js";
import type { Session } from "./support.js";

const enabled = target !== null && outboxSecret !== "" && process.env.E2E_SESSION_LIMIT === "1";
const describeLimit = describe.skipIf(!enabled);

const run = Math.random().toString(36).slice(2, 10);
const ACCOUNTS = "/v1/connectors/accounts";

const t: { a?: Session; b?: Session; keyA?: string } = {};
/**
 * Waits until a new window of the limit has just begun, by the server's own answer: a call on the
 * session says in `RateLimit-Reset` how many seconds its window has left. The window is on the
 * database's clock, so the runner's clock is not trusted.
 */
const startOfWindow = async (session: Session) => {
  const r = await stack().request(ACCOUNTS, { session });
  expect(r.status, "a call to read the window").toBe(200);
  const left = Number(r.headers.get("ratelimit-reset"));
  expect(left, "RateLimit-Reset in seconds").toBeGreaterThan(0);
  await new Promise((done) => setTimeout(done, left * 1000 + 600));
};
const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("an earlier step did not run");
  return v;
};

describeLimit("the per-session limit, two tenants", () => {
  it("A and B sign in, and A has an agent key", async () => {
    t.a = await signUp(`e2e-slimit-a-${run}@example.com`);
    t.b = await signUp(`e2e-slimit-b-${run}@example.com`);
    t.keyA = await agentKey(t.a);
    expect((await stack().request(ACCOUNTS, { session: t.a })).status).toBe(200);
    expect((await stack().request(ACCOUNTS, { session: t.b })).status).toBe(200);
  }, 60_000);

  it("a refused request is not counted: 62 calls without the CSRF token leave B's session whole", async () => {
    const b = need(t.b);
    await startOfWindow(b);
    // More refusals than the session's limit; the per-IP limit of the stack (120 a minute) is shared by
    // all of this file, so the numbers stay under it.
    for (let i = 0; i < 62; i++) {
      const r = await stack().request(ACCOUNTS, {
        session: { cookie: b.cookie },
        body: { provider: "notion" },
      });
      expect([i, r.status, (json(r) as { code: string }).code]).toEqual([i, 403, "csrf_failed"]);
    }
    // If those had been counted, B would now be over its 60.
    for (let i = 0; i < 30; i++)
      expect([i, (await stack().request(ACCOUNTS, { session: b })).status]).toEqual([i, 200]);
  }, 60_000);

  it("a burst on A's session ends in 429 rate_limited with a Retry-After; B's session and A's key are not touched", async () => {
    const a = need(t.a);
    const b = need(t.b);
    // Start with a new window, so that one does not roll over in the burst.
    await startOfWindow(a);
    let ok = 0;
    let limited = 0;
    for (let i = 0; i < 75; i++) {
      const r = await stack().request(ACCOUNTS, { session: a });
      if (r.status === 200) ok++;
      else {
        expect([r.status, (json(r) as { code: string }).code]).toEqual([429, "rate_limited"]);
        expect(Number(r.headers.get("retry-after")), "a Retry-After in seconds").toBeGreaterThan(0);
        limited++;
      }
    }
    expect(limited, "the burst was refused").toBeGreaterThan(0);
    expect(ok, "the calls that were let through").toBeLessThanOrEqual(60);
    expect(ok, "the calls that were let through").toBeGreaterThanOrEqual(55);
    // Another org's session is its own count, and so is an agent key.
    expect((await stack().request(ACCOUNTS, { session: b })).status).toBe(200);
    const viaKey = await stack().request("/v1/actions?limit=1", { bearer: need(t.keyA) });
    expect(viaKey.status).toBe(200);
  }, 120_000);
});
