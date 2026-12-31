// ADR-005 §13 item 2 (b): the trusted forwarder, rule by rule. Two tenants / two sites: N/A (it reads no
// tenant data; credentials pass through unread).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ForwarderEnv, forward } from "../src/forwarder.js";

const SECRET = "secret-canary-".padEnd(40, "s");
const VISITOR = "198.51.100.7";
const ENV: ForwarderEnv = { UPSTREAM_ORIGIN: "https://api.example.test", FORWARD_SECRET: SECRET };
const EDGE = { "CF-Connecting-IP": VISITOR };

let sent: Request[];
const upstream = (r: Request): Promise<Response> => {
  sent.push(r);
  return Promise.resolve(new Response("ok"));
};
const req = (path: string, init: RequestInit = {}): Request =>
  new Request(`https://app.example.test${path}`, { headers: EDGE, ...init });
const only = (): Request => {
  expect(sent).toHaveLength(1);
  const [r] = sent;
  if (r === undefined) throw new Error("nothing was forwarded");
  return r;
};

const printed: string[] = [];
beforeEach(() => {
  sent = [];
  printed.length = 0;
  for (const m of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void printed.push(a.join(" ")));
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(printed).toEqual([]); // in every case: it logs nothing
});

describe("off by default", () => {
  const { UPSTREAM_ORIGIN, FORWARD_SECRET } = ENV as Required<ForwarderEnv>;
  it.each<[string, ForwarderEnv]>([
    ["nothing set", {}],
    ["no secret", { UPSTREAM_ORIGIN }],
    ["empty secret", { UPSTREAM_ORIGIN, FORWARD_SECRET: "" }],
    ["31 characters", { UPSTREAM_ORIGIN, FORWARD_SECRET: "s".repeat(31) }],
    ["a space in the secret", { UPSTREAM_ORIGIN, FORWARD_SECRET: `${SECRET} x` }],
    ["a non-ASCII secret", { UPSTREAM_ORIGIN, FORWARD_SECRET: "é".repeat(40) }],
    ["no origin", { FORWARD_SECRET }],
    ["empty origin", { FORWARD_SECRET, UPSTREAM_ORIGIN: "" }],
    ["an origin that is no URL", { FORWARD_SECRET, UPSTREAM_ORIGIN: "api.example.test" }],
    ["a plain http origin", { FORWARD_SECRET, UPSTREAM_ORIGIN: "http://api.example.test" }],
    ["an origin with a path", { FORWARD_SECRET, UPSTREAM_ORIGIN: "https://api.example.test/x" }],
  ])("%s: 503 and upstream is not called", async (_name, env) => {
    const r = await forward(req("/v1/me"), env, upstream);
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: { code: "service_unavailable" } });
    expect(sent).toHaveLength(0);
  });

  it("a secret of exactly 32 characters is enough", async () => {
    const env = { UPSTREAM_ORIGIN, FORWARD_SECRET: "s".repeat(32) };
    expect((await forward(req("/v1/me"), env, upstream)).status).toBe(200);
  });
});

describe("paths", () => {
  it.each([
    "/v1/me",
    "/public/receipts/r1",
    "/.well-known/levyrail-receipt-keys.json",
    "/.well-known/levyrail-receipt-keys.json?v=1",
  ])("%s is forwarded", async (path) => {
    expect((await forward(req(path), ENV, upstream)).status).toBe(200);
    expect(only().url).toBe(`https://api.example.test${path}`);
  });
  it.each([
    "/",
    "/v1",
    "/v10/me",
    "/V1/me",
    "/ready",
    "/internal/v1/me",
    "//v1/me",
    "/v1/../ready",
    "/v1/%2e%2e/ready",
    "/v1/..%2fready",
    "/v1/..%5Cready",
    // One exact path under /.well-known, as in the web's rewrites (ADR-018 §6), and nothing beside it.
    "/.well-known/",
    "/.well-known/security.txt",
    "/.well-known/levyrail-receipt-keys.json/",
    "/.well-known/levyrail-receipt-keys.json/x",
    "/.well-known/levyrail-receipt-keys.jsonx",
    "/.well-known/levyrail-receipt-keys%2ejson",
    "/.well-known/Levyrail-Receipt-Keys.json",
    "/x/.well-known/levyrail-receipt-keys.json",
  ])("%s is 404 and not forwarded", async (path) => {
    expect((await forward(req(path), ENV, upstream)).status).toBe(404);
    expect(sent).toHaveLength(0);
  });
});

describe("methods", () => {
  /** Node refuses to build a request with some methods that another runtime lets in. */
  const withMethod = (method: string, path = "/v1/me"): Request =>
    Object.defineProperty(req(path), "method", { value: method });

  it.each(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])(
    "%s is forwarded",
    async (method) => {
      expect((await forward(req("/v1/me", { method }), ENV, upstream)).status).toBe(200);
      expect(only().method).toBe(method);
    },
  );

  it.each(["TRACE", "TRACK", "CONNECT", "PURGE", "PROPFIND", "QUERY", "patch", "", "GET "])(
    "%j is 405 with the allowed methods, and not forwarded",
    async (method) => {
      const r = await forward(withMethod(method), ENV, upstream);
      expect(r.status).toBe(405);
      expect(r.headers.get("Allow")).toBe("GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
      expect(await r.json()).toEqual({ error: { code: "method_not_allowed" } });
      expect(sent).toHaveLength(0);
    },
  );

  it("an unknown path stays 404 whatever the method", async () => {
    expect((await forward(withMethod("TRACE", "/ready"), ENV, upstream)).status).toBe(404);
    expect(sent).toHaveLength(0);
  });
});

describe("the address", () => {
  it("the other relay headers of a caller are not forwarded either", async () => {
    const names = [
      "X-Forwarded-Host",
      "X-Forwarded-Proto",
      "X-Forwarded-Port",
      "X-HTTP-Method-Override",
      "Proxy-Connection",
      "CF-Worker",
    ];
    await forward(
      req("/v1/me", { headers: { ...EDGE, ...Object.fromEntries(names.map((n) => [n, "x"])) } }),
      ENV,
      upstream,
    );
    const got = only().headers;
    for (const n of names) expect(got.has(n), n).toBe(false);
  });

  it("a caller's own headers never reach upstream; the edge's address does", async () => {
    const forged = "192.0.2.77";
    const names = [
      "X-Levyrail-Client-Address",
      "X-Forwarded-For",
      "True-Client-IP",
      "X-Real-IP",
      "X-Client-IP",
      "Forwarded",
    ];
    const headers = {
      ...EDGE,
      ...Object.fromEntries(names.map((n) => [n, `${forged}, 192.0.2.78`])),
      "X-Levyrail-Forwarder": "forged-forwarder",
      "X-Levyrail-Mcp-Secret": "forged-mcp",
      Connection: "X-Levyrail-Client-Address",
    };
    await forward(req("/v1/me", { headers }), ENV, upstream);
    const got = only().headers;
    expect(got.get("X-Levyrail-Forwarder")).toBe(SECRET);
    expect(got.get("X-Levyrail-Client-Address")).toBe(VISITOR);
    for (const n of [...names.slice(1), "CF-Connecting-IP", "X-Levyrail-Mcp-Secret", "Connection"])
      expect(got.has(n), n).toBe(false);
    expect(JSON.stringify([...got])).not.toMatch(/192\.0\.2|forged/);
  });

  it.each(["203.0.113.9", "2001:db8::1", "::ffff:203.0.113.9"])("%s is named", async (ip) => {
    await forward(req("/v1/me", { headers: { "CF-Connecting-IP": ip } }), ENV, upstream);
    expect(only().headers.get("X-Levyrail-Client-Address")).toBe(ip);
  });

  it.each<[string, Record<string, string>]>([
    ["missing", {}],
    ["missing, with a caller's chain", { "X-Forwarded-For": VISITOR, "True-Client-IP": VISITOR }],
    ["empty", { "CF-Connecting-IP": "" }],
    ["a name", { "CF-Connecting-IP": "localhost" }],
    ["two values", { "CF-Connecting-IP": `${VISITOR}, 203.0.113.9` }],
    ["out of range", { "CF-Connecting-IP": "198.51.100.256" }],
    ["with a port", { "CF-Connecting-IP": `${VISITOR}:443` }],
    ["broken IPv6", { "CF-Connecting-IP": "2001:db8:::1" }],
  ])("edge address %s: 503 and not forwarded", async (_name, headers) => {
    expect((await forward(req("/v1/me", { headers }), ENV, upstream)).status).toBe(503);
    expect(sent).toHaveLength(0);
  });
});

describe("what passes through", () => {
  it("method, path, query, body and the credential headers", async () => {
    const headers = {
      ...EDGE,
      Authorization: "Bearer key-1",
      Cookie: "__Host-s=1; b=2",
      "Content-Type": "application/json",
    };
    const init = { method: "POST", headers, body: '{"a":"é"}' };
    await forward(req("/v1/actions/a%20b?x=1&x=2&y=%2F", init), ENV, upstream);
    const r = only();
    expect(r.method).toBe("POST");
    expect(r.url).toBe("https://api.example.test/v1/actions/a%20b?x=1&x=2&y=%2F");
    expect(await r.text()).toBe('{"a":"é"}');
    expect(r.headers.get("Authorization")).toBe("Bearer key-1");
    expect(r.headers.get("Cookie")).toBe("__Host-s=1; b=2");
    expect(r.headers.get("Content-Type")).toBe("application/json");
    expect(r.redirect).toBe("manual"); // the secret does not follow a redirect
  });

  it("the answer: status, body and each Set-Cookie on its own", async () => {
    const headers = new Headers({ Location: "/x" });
    headers.append("Set-Cookie", "a=1; Expires=Wed, 30 Dec 2026 00:00:00 GMT; HttpOnly");
    headers.append("Set-Cookie", "b=2; Secure");
    const cookies = headers.getSetCookie();
    const r = await forward(req("/v1/me"), ENV, () =>
      Promise.resolve(new Response("body", { status: 409, headers })),
    );
    expect([r.status, await r.text(), r.headers.get("Location")]).toEqual([409, "body", "/x"]);
    expect(r.headers.getSetCookie()).toEqual(cookies);
    expect(cookies).toHaveLength(2);
  });
});

describe("no secret and no address in an answer", () => {
  it("an upstream that throws is 502 with a fixed body, called once", async () => {
    let calls = 0;
    const r = await forward(req("/v1/me", { method: "POST" }), ENV, (up) => {
      calls += 1;
      return Promise.reject(new Error(JSON.stringify([...up.headers])));
    });
    expect(calls).toBe(1);
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: { code: "upstream_unreachable" } });
  });

  it("no answer of its own holds a canary", async () => {
    const answers = [
      await forward(req("/ready"), ENV, upstream),
      await forward(req("/v1/me"), { FORWARD_SECRET: SECRET }, upstream),
      await forward(
        req("/v1/me", { headers: { "CF-Connecting-IP": `${VISITOR}x` } }),
        ENV,
        upstream,
      ),
      await forward(req("/v1/me"), ENV, () => Promise.reject(new Error(SECRET + VISITOR))),
    ];
    expect(answers.map((r) => r.status)).toEqual([404, 503, 503, 502]);
    for (const r of answers)
      expect(JSON.stringify([...r.headers]) + (await r.text())).not.toMatch(/canary|198\.51/);
  });
});
