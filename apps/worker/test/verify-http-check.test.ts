// `http_check` (docs/lev-013/spec.md §5) against a local HTTPS server: every result of the spec's
// list, the bounds of the read, and what the evidence may hold.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkHttp } from "../src/verify/index.js";
import { BIG, ORDER_BODY, checkLookup, startHttpCheckSite } from "./http-check-site.js";

describe("http_check", () => {
  let site: Awaited<ReturnType<typeof startHttpCheckSite>>;
  const now = () => new Date("2027-03-04T10:01:00Z");
  const opts = (over: Record<string, unknown> = {}) => ({
    devPrivateHosts: new Set(["shop-a.example", "shop-b.example"]),
    ca: site.ca,
    lookup: checkLookup,
    env: { LEVYRAIL_ENV: "development" },
    maxBytes: BIG,
    ...over,
  });
  const body = (host: string) => `${ORDER_BODY} @${host}`;
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const check = (
    path: string,
    expect: Record<string, unknown> = { status: 200 },
    over: Record<string, unknown> = {},
    host = "shop-a.example",
  ) => checkHttp({ check: "http_check", url: site.url(host, path), expect }, opts(over), now);

  beforeAll(async () => {
    site = await startHttpCheckSite();
  });
  afterAll(async () => {
    await site.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
  });

  it("pass: the status and every declared expectation hold; the evidence has no body and no expected text", async () => {
    const r = await check("/orders/1234", {
      status: 200,
      // Declared in NFD: matched as the UTF-8 bytes of its NFC form.
      body_contains: "shipped ✓ — Zażółć".normalize("NFD"),
      body_sha256: sha(body("shop-a.example")),
    });
    expect(r).toEqual({
      check: "http_check",
      result: "pass",
      addressClass: "dev_allowed",
      checkedAt: now(),
      evidence: {
        fetched_at: now().toISOString(),
        url: site.url("shop-a.example", "/orders/1234"),
        final_url: site.url("shop-a.example", "/orders/1234"),
        redirects: [],
        http_status: 200,
        address_class: "dev_allowed",
        body_bytes: Buffer.byteLength(body("shop-a.example")),
        body_sha256: sha(body("shop-a.example")),
        expected: { status: 200, body_contains: true, body_sha256: true },
        checks: { status: true, body_contains: true, body_sha256: true },
        error: null,
      },
    });
    const stored = JSON.stringify(r.evidence);
    expect(stored).not.toContain("shipped");
    expect(stored).not.toContain("order 1234");
    // Status only: nothing else was declared, nothing else is claimed.
    const plain = await check("/orders/1");
    expect(plain.result).toBe("pass");
    expect(plain.evidence).toMatchObject({
      expected: { status: 200, body_contains: false, body_sha256: false },
      checks: { status: true, body_contains: null, body_sha256: null },
    });
    // A redirect inside the declared host is followed and recorded.
    const moved = await check("/moved", { status: 200, body_contains: "order 1234" });
    expect(moved.result).toBe("pass");
    expect(moved.evidence).toMatchObject({
      redirects: [{ status: 302, location: site.url("shop-a.example", "/orders/1") }],
      final_url: site.url("shop-a.example", "/orders/1"),
    });
    // A body exactly at the cap is read completely.
    expect((await check("/exact")).evidence).toMatchObject({ body_bytes: BIG, error: null });
  });

  it("fail only on positive evidence: the expected status, the whole body, a declared expectation that does not hold", async () => {
    const text = await check("/orders/1", { status: 200, body_contains: "cancelled" });
    expect(text.result).toBe("fail");
    expect(text.evidence).toMatchObject({
      checks: { status: true, body_contains: false, body_sha256: null },
      error: null,
    });
    expect(JSON.stringify(text.evidence)).not.toContain("cancelled");
    const hash = await check("/orders/1", { status: 200, body_sha256: sha("something else") });
    expect(hash.result).toBe("fail");
    expect(hash.evidence).toMatchObject({ checks: { status: true, body_sha256: false } });
    // One expectation holds and one does not: still a proven mismatch.
    const mixed = await check("/orders/1", {
      status: 200,
      body_contains: "order 1234",
      body_sha256: sha("something else"),
    });
    expect(mixed.result).toBe("fail");
  });

  it("unknown, never fail: another status, an error status, a body above the cap, a timeout", async () => {
    // Another 2xx: the effect may not be visible yet. A text that is not there proves nothing.
    const other = await check("/created", { status: 200, body_contains: "order" });
    expect(other).toMatchObject({ result: "unknown", addressClass: "dev_allowed" });
    expect(other.evidence).toMatchObject({
      http_status: 201,
      checks: { status: false, body_contains: false },
      error: null,
    });
    const missing = await check("/missing", { status: 200, body_contains: "nothing" });
    expect(missing).toMatchObject({ result: "unknown", addressClass: "dev_allowed" });
    expect(missing.evidence).toMatchObject({
      http_status: 404,
      final_url: site.url("shop-a.example", "/missing"),
      checks: { status: false, body_contains: null, body_sha256: null },
      error: "http_error",
    });
    // One byte above the cap: the body was not read completely, so a missing text is no proof.
    const big = await check("/big", { status: 200, body_contains: "order" });
    expect(big).toMatchObject({ result: "unknown", addressClass: "dev_allowed" });
    expect(big.evidence).toMatchObject({
      checks: { status: null, body_contains: null, body_sha256: null },
      error: "too_large",
    });
    const hang = await check("/hang", { status: 200 }, { timeoutMs: 300 });
    expect(hang).toMatchObject({ result: "unknown", addressClass: "dev_allowed" });
    expect(hang.evidence).toMatchObject({ error: "timeout" });
    expect((await check("/loop")).evidence).toMatchObject({ error: "redirect_limit" });
  });

  it("a redirect to another host, to http or to a private address is refused, and no request is sent to it", async () => {
    for (const [path, error] of [
      ["/to-other-host", "blocked_host"],
      ["/to-private", "blocked_host"],
      ["/to-http", "blocked_host"],
    ] as const) {
      site.seen.length = 0;
      const r = await check(path);
      expect(r, path).toMatchObject({ result: "unknown", addressClass: "dev_allowed" });
      expect(r.evidence, path).toMatchObject({ error });
      expect(site.seen.map((s) => `${s.host}${s.path}`)).toEqual([`shop-a.example${path}`]);
    }
    // The declared host itself answers from a private address on the second lookup (DNS
    // rebinding between hops): refused before any connection.
    site.seen.length = 0;
    let lookups = 0;
    const rebinding = (host: string) =>
      Promise.resolve([
        { address: ++lookups === 1 ? "127.0.0.1" : "169.254.169.254", family: 4 },
      ]).then((a) => (host === "shop-a.example" ? a : []));
    const rebound = await check("/moved", { status: 200 }, { lookup: rebinding });
    expect(rebound.evidence).toMatchObject({ error: "blocked_address" });
    expect(site.seen.map((s) => s.path)).toEqual(["/moved"]);
    // A declared host on a private address, and a development host outside development.
    site.seen.length = 0;
    const priv = await check("/orders/1", { status: 200 }, {}, "private.example");
    expect(priv.evidence).toMatchObject({ error: "blocked_address" });
    expect(priv.addressClass).toBeUndefined(); // no hop passed: null in the column, never "public"
    const prod = await checkHttp(
      {
        check: "http_check",
        url: site.url("shop-a.example", "/orders/1"),
        expect: { status: 200 },
      },
      { devPrivateHosts: new Set(["shop-a.example"]), lookup: checkLookup, env: {} },
      now,
    );
    expect(prod.evidence).toMatchObject({ error: "blocked_address" });
    expect(site.seen).toEqual([]);
  });

  it("anonymous: no Authorization and no Cookie header is ever sent; a URL with credentials or a query is not read as written", async () => {
    await check("/orders/1");
    await check("/moved");
    expect(site.seen.length).toBe(3);
    for (const s of site.seen) {
      expect(s.headers.authorization).toBeUndefined();
      expect(s.headers.cookie).toBeUndefined();
      expect(Object.keys(s.headers).sort()).toEqual(["accept", "connection", "host"]);
    }
    site.seen.length = 0;
    const withUser = await checkHttp(
      {
        check: "http_check",
        url: site.url("shop-a.example", "/orders/1").replace("https://", "https://user:secret@"),
        expect: { status: 200 },
      },
      opts(),
      now,
    );
    expect(withUser.evidence).toMatchObject({ error: "blocked_host" });
    expect(JSON.stringify(withUser.evidence)).not.toContain("secret");
    expect(site.seen).toEqual([]);
    // Not a stored plan this check understands: nothing is read.
    for (const params of [
      null,
      {},
      { url: "not a url", expect: { status: 200 } },
      { url: site.url("shop-a.example", "/orders/1") },
      { url: site.url("shop-a.example", "/orders/1"), expect: { status: "200" } },
      { url: site.url("shop-a.example", "/orders/1"), expect: { status: 200, body_contains: 1 } },
    ]) {
      const r = await checkHttp(params, opts(), now);
      expect(r).toMatchObject({ result: "unknown", evidence: { error: "invalid_url" } });
    }
    expect(site.seen).toEqual([]);
  });
});
