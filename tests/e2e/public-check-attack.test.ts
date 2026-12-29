// The check of a public page without an account, seen by a stranger over HTTP against a running
// stack and two tenants (ADR-038, hard rule 2): the asker has no credential, so nothing of a
// customer's organization can change the answer or show the check; the secret of a check opens its
// read and its withdrawal and nothing else; a wrong secret, an unknown id and a withdrawn check are
// one and the same answer; what is refused for its shape spends nothing; and one address is limited.
//
// Runs only with E2E_BASE_URL, E2E_OUTBOX_SECRET and E2E_PUBLIC_CHECK=1 against a stack that has the
// check switched on, a human check that accepts `E2E_HUMAN_TOKEN` (default `fake-human-token`), and a
// fresh per-address count (the asking limit is per hour and per address, and a refused address is
// remembered by the API process until its window ends, so a second run inside the hour is refused
// early unless the API is restarted and the stored counts are cleared). The page itself is not read here: the worker's
// reader refuses private addresses even in development, so the verdict is not asserted beyond its
// closed form. One run makes 2 sign-ups and asks 5 checks.
import { describe, expect, it } from "vitest";
import { json } from "./client.js";
import { agentKey, humanToken, outboxSecret, signUp, stack, target } from "./support.js";
import type { Session } from "./support.js";

const enabled = target !== null && outboxSecret !== "" && process.env.E2E_PUBLIC_CHECK === "1";
const describeCheck = describe.skipIf(!enabled);

const run = Math.random().toString(36).slice(2, 10);
const ASK = "/public/checks";
const PAGE = "https://api.notion.com/journey-ok";
const TEXT = "levyrail journey page ok";
const SECRET_FORM = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const UNKNOWN_ID = "AAAAAAAAAAAAAAAAAAAAAA";
// An ask waits up to ten seconds for the verdict (ADR-038), so the client's own deadline is longer.
const ASK_DEADLINE_MS = 30_000;

interface Asked {
  readonly verification_id: string;
  readonly public_id: string;
  readonly state: string;
  readonly verdict: string | null;
  readonly code: string | null;
  readonly retention_until: string;
  readonly salt: string;
  readonly check_secret: string;
}

const ask = (body: unknown, extra: { raw?: string; type?: string } = {}) =>
  stack()
    .request(
      ASK,
      extra.raw === undefined ? { body, timeoutMs: ASK_DEADLINE_MS } : { body: undefined },
    )
    .then(async (r) => {
      if (extra.raw === undefined) return r;
      // A body the client helper would not send as written: the raw text, under the type asked for.
      const res = await fetch(new URL(ASK, stack().baseUrl), {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": extra.type ?? "application/json" },
        body: extra.raw,
        signal: AbortSignal.timeout(15_000),
      });
      return { status: res.status, headers: res.headers, text: await res.text() };
    });
const valid = (over: Record<string, unknown> = {}) => ({
  url: PAGE,
  contains: TEXT,
  turnstile_token: humanToken,
  ...over,
});
const secretBody = (check_secret: string) => ({ check_secret });
const read = (publicId: string, secret: string) =>
  stack().request(`${ASK}/${publicId}/result`, { body: secretBody(secret) });
const withdraw = (publicId: string, secret: string) =>
  stack().request(`${ASK}/${publicId}/withdrawal`, { body: secretBody(secret) });
/**
 * Waits until a new window of the per-address limit on `/public/*` has just begun, by the server's
 * own answer (`RateLimit-Reset`, on the database's clock): this file makes more calls than one window
 * allows, and the point of it is the limit on asking, not that one.
 */
const freshWindow = async () => {
  const r = await stack().request(`/public/receipts/${UNKNOWN_ID}`);
  const left = Number(r.headers.get("ratelimit-reset"));
  expect(left, "RateLimit-Reset in seconds").toBeGreaterThan(0);
  await new Promise((done) => setTimeout(done, left * 1000 + 600));
};
const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("an earlier step did not run");
  return v;
};
/** The refusal as a stranger sees it: its status and its error code, never a text that names an id. */
const refusal = (r: { status: number; text: string }) => {
  const body = JSON.parse(r.text) as { code?: string; type?: string };
  return { status: r.status, code: body.code, type: body.type };
};

const t: {
  a?: Session;
  b?: Session;
  keyA?: string;
  keyB?: string;
  first?: Asked;
  second?: Asked;
  spent: number;
} = { spent: 0 };

describeCheck("the check of a public page without an account, two tenants", () => {
  it("A and B each have an org and an agent key", async () => {
    t.a = await signUp(`e2e-pcheck-a-${run}@example.com`);
    t.b = await signUp(`e2e-pcheck-b-${run}@example.com`);
    t.keyA = await agentKey(t.a);
    t.keyB = await agentKey(t.b);
    expect(t.a.org).not.toBe(t.b.org);
  }, 60_000);

  it("a body of the wrong shape is refused with 400 and spends nothing of the asker's count", async () => {
    await freshWindow();
    // Twelve refusals, more than the asks an address may make in an hour: if any of them were counted,
    // the real asks below would be refused.
    const bad: unknown[] = [
      valid({ url: "http://api.notion.com/journey-ok" }),
      valid({ url: "https://api.notion.com:8443/journey-ok" }),
      valid({ url: "https://user:pass@api.notion.com/journey-ok" }),
      valid({ url: "https://api.notion.com/journey-ok?x=1" }),
      valid({ url: "https://api.notion.com/journey-ok#top" }),
      valid({ url: "https://127.0.0.1/journey-ok" }),
      valid({ url: "https://localhost/journey-ok" }),
      valid({ url: "https://intranet.internal/journey-ok" }),
      valid({ url: "https://api.notion.com/a/../journey-ok" }),
      valid({ contains: "too short" }),
      valid({ org_id: need(t.a).org }), // an organization is never a field: the body is closed
      valid({ turnstile_token: undefined }),
    ];
    for (const body of bad) {
      const r = await ask(body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(refusal(r).code).toBe("validation_failed");
    }
    const wrongType = await ask(undefined, { raw: JSON.stringify(valid()), type: "text/plain" });
    expect(wrongType.status).toBe(400);
    const notJson = await ask(undefined, { raw: "{ not json" });
    expect(notJson.status).toBe(400);
    const tooBig = await ask(undefined, {
      raw: JSON.stringify(valid({ contains: "x".repeat(5000) })),
    });
    expect(tooBig.status).toBe(400);
  }, 120_000);

  it("a well-formed ask answers with an identifier, a salt and a secret, once, and says it is not to be cached", async () => {
    // An organization's key or session sent along changes nothing: the check has no organization.
    const r = await stack().request(ASK, {
      bearer: need(t.keyA),
      body: valid(),
      timeoutMs: ASK_DEADLINE_MS,
    });
    t.spent += 1;
    expect([201, 202], r.text).toContain(r.status);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("access-control-allow-origin")).not.toBe("*");
    const a = json(r) as Asked;
    expect(a.check_secret).toMatch(SECRET_FORM);
    expect(a.salt).toMatch(SECRET_FORM);
    expect(a.check_secret).not.toBe(a.salt);
    expect(Object.keys(a).sort()).toEqual(
      [
        "check_secret",
        "code",
        "public_id",
        "retention_until",
        "salt",
        "state",
        "verdict",
        "verification_id",
      ].sort(),
    );
    t.first = a;
    // The same ask again is a new check with its own id and its own secret.
    const again = await stack().request(ASK, { body: valid(), timeoutMs: ASK_DEADLINE_MS });
    t.spent += 1;
    expect([201, 202]).toContain(again.status);
    const b = json(again) as Asked;
    expect(b.public_id).not.toBe(a.public_id);
    expect(b.verification_id).not.toBe(a.verification_id);
    expect(b.check_secret).not.toBe(a.check_secret);
    t.second = b;
  }, 60_000);

  it("the asker reads its own check with the secret; the read never repeats the secret or the salt", async () => {
    const first = need(t.first);
    const r = await read(first.public_id, first.check_secret);
    expect(r.status, r.text).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const body = json(r) as Record<string, unknown>;
    expect(body.public_id).toBe(first.public_id);
    expect(body.verification_id).toBe(first.verification_id);
    expect(Object.keys(body)).not.toContain("check_secret");
    expect(Object.keys(body)).not.toContain("salt");
    expect(r.text).not.toContain(first.check_secret);
    expect(r.text).not.toContain(first.salt);
    // The state is closed: still reading, or done with a verdict of the four and its code.
    expect(["reading", "done"]).toContain(body.state);
    if (body.state === "done")
      expect(["VERIFIED", "MISMATCH", "NOT_FOUND", "UNVERIFIABLE"]).toContain(body.verdict);
    else expect([body.verdict, body.code]).toEqual([null, null]);
  }, 60_000);

  it("a wrong secret, the other check's secret, a body of another form and an unknown id are one answer", async () => {
    await freshWindow();
    const first = need(t.first);
    const second = need(t.second);
    const wrong = await read(first.public_id, "A".repeat(42) + "A");
    const swapped = await read(first.public_id, second.check_secret);
    const unknown = await read(UNKNOWN_ID, first.check_secret);
    const malformed = await read("not-an-id", first.check_secret);
    const shortSecret = await read(first.public_id, "short");
    const noBody = await stack().request(`${ASK}/${first.public_id}/result`, { body: {} });
    for (const r of [wrong, swapped, unknown, malformed, shortSecret, noBody]) {
      expect(r.status, r.text).toBe(404);
      expect(r.text).not.toContain(first.check_secret);
      expect(r.text).not.toContain(second.check_secret);
    }
    const shape = refusal(wrong);
    for (const r of [swapped, unknown, malformed, shortSecret, noBody])
      expect(refusal(r)).toEqual(shape);
    // The same for the withdrawal: a wrong secret withdraws nothing and says no more than for no check.
    const wrongWithdraw = await withdraw(first.public_id, second.check_secret);
    const unknownWithdraw = await withdraw(UNKNOWN_ID, first.check_secret);
    expect(wrongWithdraw.status).toBe(404);
    expect(refusal(wrongWithdraw)).toEqual(shape);
    expect(refusal(unknownWithdraw)).toEqual(shape);
    // And the first check is untouched by all of it.
    expect((await read(first.public_id, first.check_secret)).status).toBe(200);
  }, 120_000);

  it("neither organization sees the check: it is in no key's read and no list", async () => {
    const first = need(t.first);
    for (const key of [need(t.keyA), need(t.keyB)]) {
      const byId = await stack().request(`/v1/verifications/${first.verification_id}`, {
        bearer: key,
      });
      expect(byId.status, byId.text).toBe(404);
      expect(byId.text).not.toContain(first.public_id);
    }
    // A signed-in person of either org is no better placed, and a session is no secret.
    for (const session of [need(t.a), need(t.b)]) {
      const asSession = await stack().request(`${ASK}/${first.public_id}/result`, {
        session,
        body: secretBody("A".repeat(42) + "A"),
      });
      expect(asSession.status).toBe(404);
    }
    // The public receipt page of a customer is not a way in either: this id is no receipt.
    const page = await stack().request(`/public/receipts/${first.public_id}`);
    expect(page.status).toBe(404);
  }, 60_000);

  it("a withdrawal with the secret: 204 once; then the read, the withdrawal and the other check's read behave", async () => {
    const first = need(t.first);
    const second = need(t.second);
    const gone = await withdraw(first.public_id, first.check_secret);
    expect(gone.status, gone.text).toBe(204);
    expect(gone.text).toBe("");
    const afterRead = await read(first.public_id, first.check_secret);
    const afterWithdraw = await withdraw(first.public_id, first.check_secret);
    const unknown = await read(UNKNOWN_ID, first.check_secret);
    expect(afterRead.status).toBe(404);
    expect(afterWithdraw.status).toBe(404);
    // A withdrawn check answers exactly as an id nobody has: it cannot be told apart.
    expect(refusal(afterRead)).toEqual(refusal(unknown));
    expect(refusal(afterWithdraw)).toEqual(refusal(unknown));
    // The other check is not touched.
    expect((await read(second.public_id, second.check_secret)).status).toBe(200);
  }, 60_000);

  it("a failed human check is a 400 that stores nothing, and it spends the address's count", async () => {
    const r = await ask(valid({ turnstile_token: "not-the-token" }));
    t.spent += 1;
    expect(r.status, r.text).toBe(400);
    expect(refusal(r).code).toBe("turnstile_failed");
    expect(r.text).not.toContain("check_secret");
  }, 30_000);

  it("a flood from one address meets 429 with a Retry-After, and a refused shape is still 400, not 429", async () => {
    await freshWindow();
    // The address has asked `spent` times; the hourly limit is a handful. Keep asking with a bad
    // token (which stores nothing) until the first 429; it must come within the next few asks.
    let first429: { status: number; headers: Headers; text: string } | undefined;
    for (let i = 0; i < 12 && first429 === undefined; i += 1) {
      const r = await ask(valid({ turnstile_token: `bad-${String(i)}` }));
      t.spent += 1;
      if (r.status === 429) first429 = r;
      else expect(r.status, r.text).toBe(400);
    }
    const refused = need(first429);
    expect(Number(refused.headers.get("retry-after")), "Retry-After in seconds").toBeGreaterThan(0);
    expect(refusal(refused).code).toBe("rate_limited");
    // An agent key does not move the address's count: the same address is still refused.
    const withKey = await stack().request(ASK, {
      bearer: need(t.keyB),
      body: valid(),
      timeoutMs: ASK_DEADLINE_MS,
    });
    expect(withKey.status, "the limit is the address's, whatever key is sent").toBe(429);
    // A body that is refused for its shape is refused before the count, as before.
    const shape = await ask(valid({ url: "http://api.notion.com/journey-ok" }));
    expect(shape.status).toBe(400);
    // The asker's own read is a separate count and still works for the check it holds.
    const second = need(t.second);
    expect((await read(second.public_id, second.check_secret)).status).toBe(200);
    // Nothing of the secrets is in the refusal.
    expect(refused.text).not.toContain(second.check_secret);
  }, 120_000);

  it("the preflight names the web origin only, never a wildcard", async () => {
    const r = await fetch(new URL(ASK, stack().baseUrl), {
      method: "OPTIONS",
      redirect: "manual",
      headers: { Origin: "https://evil.example.org", "Access-Control-Request-Method": "POST" },
      signal: AbortSignal.timeout(10_000),
    });
    expect([204, 404]).toContain(r.status);
    expect(r.headers.get("access-control-allow-origin")).not.toBe("*");
    expect(r.headers.get("access-control-allow-origin")).not.toBe("https://evil.example.org");
    expect(r.headers.get("access-control-allow-credentials")).toBeNull();
  }, 30_000);
});
