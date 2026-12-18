// The transport against a fake `fetch`: what one request looks like, what comes back, what is thrown
// (docs/api-spec-v1.md §1.6–§1.8). It sends once; the retry loop is a later PR.
import { describe, expect, it } from "vitest";
import { LevyrailError, LevyrailNetworkError } from "../src/index.js";
import {
  checkBaseUrl,
  checkId,
  createTransport,
  type Call,
  type TransportOptions,
} from "../src/transport.js";

const KEY = "lr_test_abcd1234_" + "A".repeat(43);
const ID = "01900000-0000-7000-8000-000000000000";
interface Seen {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly redirect: RequestRedirect | undefined;
}
type Reply = Response | Error | "hang";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
const problem = (status: number, code: string, retryable: boolean, extra: object = {}) =>
  json({ type: `urn:p:${code}`, title: code, status, code, retryable, ...extra }, status, {
    "Content-Type": "application/problem+json",
  });

function setup(replies: Reply[], over: Partial<TransportOptions> = {}) {
  const seen: Seen[] = [];
  const queue = [...replies];
  let n = 0;
  const transport = createTransport({
    apiKey: KEY,
    baseUrl: "https://api.example.test/",
    newIdempotencyKey: () => `key-${String(++n)}`,
    fetch: (url, init) => {
      seen.push({
        url: typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
        method: init?.method,
        headers: init?.headers as Record<string, string>,
        body: typeof init?.body === "string" ? init.body : undefined,
        redirect: init?.redirect,
      });
      const next = queue.shift();
      if (next === undefined) return Promise.reject(new Error("no reply left"));
      if (next === "hang")
        return new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    ...over,
  });
  return { transport, seen };
}
const get: Call = { method: "GET", path: "/v1/usage" };
const create: Call = { method: "POST", path: "/v1/actions", body: { a: 1 }, creates: true };
const err = async (p: Promise<unknown>) => (await p.catch((e: unknown) => e)) as LevyrailError;

describe("what a request looks like", () => {
  it("sends the key as a bearer token, JSON in and out, to the base URL without a double slash", async () => {
    const { transport, seen } = setup([json({ ok: 1 }, 201)]);
    expect(await transport.send(create)).toEqual({ ok: 1 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      url: "https://api.example.test/v1/actions",
      method: "POST",
      body: '{"a":1}',
      redirect: "manual",
    });
    expect(seen[0]?.headers).toMatchObject({
      Authorization: `Bearer ${KEY}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    });
  });

  it("sends an RFC 9651 Idempotency-Key on a route that creates, and none on a read", async () => {
    const { transport, seen } = setup([json({}, 201), json({}), json({}, 201), json({}, 201)]);
    await transport.send(create);
    await transport.send(get);
    await transport.send({ ...create, options: { idempotencyKey: 'run "7" a\\b' } });
    await transport.send({ ...create, options: { idempotencyKey: "mine-1" } });
    expect(seen.map((s) => s.headers["Idempotency-Key"])).toEqual([
      '"key-1"',
      undefined,
      '"run \\"7\\" a\\\\b"',
      '"mine-1"',
    ]);
    expect(seen[1]?.headers).not.toHaveProperty("Content-Type"); // no body, no content type
    for (const bad of ["", "x".repeat(256), "tab\there", "é"])
      expect(
        () => setup([]).transport.prepare({ ...create, options: { idempotencyKey: bad } }),
        bad,
      ).toThrow(TypeError);
  });

  it("puts the query in the URL, encoded, and leaves out what is not a string or a number", async () => {
    const { transport, seen } = setup([json({})]);
    await transport.send({
      ...get,
      query: {
        type: "http.request",
        limit: 5,
        cursor: "a b&c",
        gone: undefined,
        no: null,
        x: true,
      },
    });
    expect(seen[0]?.url).toBe(
      "https://api.example.test/v1/usage?type=http.request&limit=5&cursor=a%20b%26c",
    );
  });

  it("puts a UUID where {id} is, in either case, and nothing else", async () => {
    const { transport, seen } = setup([json({}), json({})]);
    await transport.send({ method: "GET", path: "/v1/actions/{id}", id: ID.toUpperCase() });
    await transport.send({ method: "DELETE", path: "/v1/actions/{id}/x", id: ID });
    expect(seen.map((s) => [s.method, s.url.replace("https://api.example.test", "")])).toEqual([
      ["GET", `/v1/actions/${ID.toUpperCase()}`],
      ["DELETE", `/v1/actions/${ID}/x`],
    ]);
    for (const id of [
      "..",
      ".",
      "",
      "a/b",
      "x?y=1",
      "%2e%2e",
      " ",
      ID + "/..",
      "../" + ID,
      ID.slice(1),
    ])
      expect(() => checkId(id), JSON.stringify(id)).toThrow(TypeError);
    const { transport: t, seen: none } = setup([json({})]);
    expect(() => t.prepare({ method: "GET", path: "/v1/actions/{id}", id: ".." })).toThrow(
      TypeError,
    );
    expect(none).toHaveLength(0); // nothing was sent
  });

  it("uses the global fetch and the production host when none is given", async () => {
    const real = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = ((url: string) => {
      urls.push(url);
      return Promise.resolve(json({}));
    }) as typeof fetch;
    try {
      await createTransport({ apiKey: "k" }).send(get);
      const key = createTransport({ apiKey: "k" }).prepare(create).idempotencyKey;
      expect(key).toMatch(/^[0-9a-f-]{36}$/); // crypto.randomUUID when none is injected
    } finally {
      globalThis.fetch = real;
    }
    expect(urls).toEqual(["https://api.levyrail.com/v1/usage"]);
  });
});

describe("where a key may be sent, and what a setting may be", () => {
  it("refuses an API key that is empty or has a space or a line break, without echoing it", () => {
    for (const apiKey of ["", " ", "lr key", "lr\nkey", "lr_test_é"])
      expect(() => createTransport({ apiKey })).toThrow(TypeError);
    expect(() => createTransport({ apiKey: "secret value" })).toThrow(/apiKey/);
    try {
      createTransport({ apiKey: "secret value" });
    } catch (e) {
      expect(String(e)).not.toContain("secret");
    }
  });

  it("sends the key only over https, or over http to this computer", () => {
    for (const ok of [
      "https://api.example.test",
      "https://api.example.test/",
      "https://api.example.test:8443/prefix",
      "http://localhost:3000",
      "http://127.0.0.1:41999",
      "http://[::1]:8080",
    ])
      expect(() => checkBaseUrl(ok), ok).not.toThrow();
    for (const bad of [
      "http://api.example.test",
      "http://localhost.evil.test",
      "http://127.0.0.1.evil.test",
      "http://127.0.0.2",
      "ftp://api.example.test",
      "api.example.test",
      "",
      "https://user:pw@api.example.test",
      "https://user@api.example.test",
      "https://:pw@api.example.test",
      "https://api.example.test/?a=1",
      "https://api.example.test/#x",
      "//api.example.test",
    ])
      expect(() => checkBaseUrl(bad), JSON.stringify(bad)).toThrow(TypeError);
    try {
      checkBaseUrl("https://user:hunter2@api.example.test");
    } catch (e) {
      expect(String(e)).not.toContain("hunter2"); // the message never repeats the address
    }
  });

  it("refuses a timeout that is not a number of milliseconds from 1 to one day", () => {
    for (const timeoutMs of [0, 0.5, -1, NaN, Infinity, 86_400_001, 1e300])
      expect(() => setup([], { timeoutMs }), String(timeoutMs)).toThrow(TypeError);
    expect(() => setup([], { timeoutMs: 86_400_000 })).not.toThrow();
  });
});

describe("what comes back", () => {
  it("returns the body of a 200, a 201 and a 202 alike, and nothing for an empty 204", async () => {
    const { transport } = setup([
      json({ a: 1 }, 200),
      json({ a: 1 }, 201),
      json({ a: 1 }, 202),
      new Response(null, { status: 204 }),
    ]);
    for (let i = 0; i < 3; i++) expect(await transport.send(create)).toEqual({ a: 1 });
    expect(await transport.send(create)).toBeUndefined();
  });

  it("never turns an accepted answer or an UNKNOWN outcome into an error to retry (review N2 of #635)", async () => {
    const pending = { action_id: ID, execution: { status: "UNKNOWN" }, retryable: true };
    const { transport } = setup([json(pending, 202), json(pending, 200)]);
    const first = await transport.attempt(transport.prepare(create));
    expect(first).toEqual({ ok: true, value: pending });
    expect(await transport.send(create)).toEqual(pending);
  });

  it("turns a problem into a LevyrailError that carries its code, never the key", async () => {
    const { transport } = setup([
      problem(400, "validation_failed", false, {
        detail: "bad",
        remediation: "fix it",
        errors: [{ path: "/payload", message: "required" }, { nope: 1 }, "x"],
      }),
    ]);
    const e = await err(transport.send(create));
    expect(e).toBeInstanceOf(LevyrailError);
    expect([e.status, e.code, e.retryable, e.title, e.detail, e.remediation, e.attempts]).toEqual([
      400,
      "validation_failed",
      false,
      "validation_failed",
      "bad",
      "fix it",
      1,
    ]);
    expect(e.errors).toEqual([{ path: "/payload", message: "required" }]);
    // an answer of the API itself is a refusal: it is not an unknown outcome, and the key comes back
    expect([e.outcomeUnknown, e.idempotencyKey]).toEqual([false, "key-1"]);
    expect(JSON.stringify(e) + e.message + String(e.stack)).not.toContain("lr_test_");
  });

  it("keeps the members a problem carries for its code: scope, limit and held (api-spec §4.6, §4.14)", async () => {
    const { transport } = setup([
      problem(409, "wallet_limit_exceeded", false, {
        limit: "per_day",
        held: "100000000000000000001",
      }),
      problem(409, "wallet_limit_exceeded", false, { limit: "per_payment" }),
      problem(403, "kill_switch_active", false, { scope: "org" }),
      // members of the wrong type are dropped, never coerced: held is never a JSON number
      problem(409, "wallet_limit_exceeded", false, { limit: 1, held: 100, scope: ["org"] }),
      problem(409, "wallet_limit_exceeded", false, { limit: "per_day", held: "1.5" }),
      ...["01", "0\n", "1".repeat(79), "0", "9".repeat(78)].map((held) =>
        problem(409, "wallet_limit_exceeded", false, { limit: "per_day", held }),
      ),
    ]);
    const rows = [];
    for (let i = 0; i < 10; i++) {
      const e = await err(transport.send(get));
      rows.push([e.code, e.scope, e.limit, e.held]);
    }
    expect(rows).toEqual([
      ["wallet_limit_exceeded", undefined, "per_day", "100000000000000000001"],
      ["wallet_limit_exceeded", undefined, "per_payment", undefined],
      ["kill_switch_active", "org", undefined, undefined],
      ["wallet_limit_exceeded", undefined, undefined, undefined],
      ["wallet_limit_exceeded", undefined, "per_day", undefined],
      // the shape of an atomic amount: no leading zero, no trailing newline, at most 78 digits
      ...[undefined, undefined, undefined, "0", "9".repeat(78)].map((held) => [
        "wallet_limit_exceeded",
        undefined,
        "per_day",
        held,
      ]),
    ]);
  });

  it("keeps a code it has never heard of, and reads a problem with no extras", async () => {
    const bare = json(
      { type: "t", status: 400, code: "validation_failed", retryable: false },
      400,
      {
        "Content-Type": "application/problem+json; charset=utf-8",
      },
    );
    const { transport } = setup([
      problem(409, "brand_new_code", false),
      bare,
      problem(400, "validation_failed", false, { errors: "x" }),
    ]);
    const a = await err(transport.send(get));
    expect([a.code, a.status, a.errors, a.detail]).toEqual([
      "brand_new_code",
      409,
      undefined,
      undefined,
    ]);
    const b = await err(transport.send(get));
    expect([b.code, b.title]).toEqual(["validation_failed", undefined]);
    expect((await err(transport.send(get))).errors).toBeUndefined();
  });

  it("calls an error answer without a problem body `unknown`, and a success that is not JSON `invalid_response`", async () => {
    const { transport } = setup([
      new Response("<html>bad gateway</html>", { status: 500 }),
      new Response("<html>hello</html>", { status: 200 }),
      new Response("", { status: 404 }),
      new Response(JSON.stringify([1]), { status: 400 }),
    ]);
    const seen: [string, number][] = [];
    for (let i = 0; i < 4; i++) {
      const e = await err(transport.send(get));
      seen.push([e.code, e.status]);
      expect(e.retryable).toBe(false);
    }
    expect(seen).toEqual([
      ["unknown", 500],
      ["invalid_response", 200],
      ["unknown", 404],
      ["unknown", 400],
    ]);
  });

  it("says which failure `decideRetry` is to judge, and what Retry-After asked", async () => {
    const at = Date.parse("2026-12-02T10:00:00Z");
    const { transport } = setup(
      [
        problem(503, "kill_switch_busy", true, {}),
        new Response("x", { status: 503, headers: { "Retry-After": "7" } }),
        new Response("x", {
          status: 429,
          headers: { "Retry-After": "Wed, 02 Dec 2026 10:00:30 GMT" },
        }),
        new Response("x", { status: 503, headers: { "Retry-After": "soon" } }),
        problem(429, "rate_limited", true),
      ].map((r, i) =>
        i === 4
          ? new Response(r.body, {
              status: 429,
              headers: { "Content-Type": "application/problem+json", "Retry-After": "3" },
            })
          : r,
      ),
      { now: () => at },
    );
    const failures = [];
    for (let i = 0; i < 5; i++) {
      const r = await transport.attempt(transport.prepare(get));
      if (!r.ok) failures.push(r.failure);
    }
    expect(failures).toEqual([
      { kind: "problem", retryable: true },
      { kind: "http", status: 503, retryAfterSeconds: 7 },
      { kind: "http", status: 429, retryAfterSeconds: 30 },
      { kind: "http", status: 503, retryAfterUnreadable: true },
      { kind: "problem", retryable: true, retryAfterSeconds: 3 },
    ]);
  });
});

describe("a request that may have been done is never called a failure", () => {
  const down = () => new TypeError("fetch failed");

  it("says no answer on a network error, unknown for a request that changes state, not for a read", async () => {
    const { transport } = setup([down(), down(), down()]);
    const r = await transport.attempt(transport.prepare(create));
    expect(r.ok).toBe(false);
    const e = (!r.ok ? r.error : undefined) as LevyrailNetworkError;
    expect(e).toBeInstanceOf(LevyrailNetworkError);
    expect([e.timedOut, e.outcomeUnknown, e.attempts, e.idempotencyKey]).toEqual([
      false,
      true,
      1,
      "key-1",
    ]);
    expect(!r.ok && [r.failure, r.unanswered]).toEqual([{ kind: "network" }, true]);
    const read = await transport.attempt(transport.prepare(get));
    expect(
      !read.ok && [read.unanswered, (read.error as LevyrailNetworkError).outcomeUnknown],
    ).toEqual([false, false]);
    const plain = (await err(
      transport.send({ method: "POST", path: "/v1/kill-switch", body: {} }),
    )) as unknown as LevyrailNetworkError;
    expect([plain.outcomeUnknown, plain.idempotencyKey]).toEqual([true, undefined]);
  });

  it("times out an attempt, and says so", async () => {
    const { transport } = setup(["hang"], { timeoutMs: 5 });
    const e = (await err(transport.send(create))) as unknown as LevyrailNetworkError;
    expect([e.name, e.timedOut, e.outcomeUnknown]).toEqual(["LevyrailNetworkError", true, true]);
  });

  it("calls a gateway 5xx on a request that changes state unknown, and a clean refusal not", async () => {
    const gw = (status: number) => new Response("<html/>", { status });
    const { transport } = setup([
      gw(502),
      gw(502),
      gw(404),
      problem(500, "internal", false),
      problem(409, "conflict", false),
      problem(502, "cms_unavailable", true),
      problem(503, "kill_switch_busy", true),
      problem(500, "internal", false),
    ]);
    const flags = [];
    for (const call of [create, get, create, create, create, create, create, get])
      flags.push((await err(transport.send(call))).outcomeUnknown);
    // a 5xx of the API that does not say "nothing was written" may have been committed (review 1)
    expect(flags).toEqual([true, false, false, true, false, false, false, false]);
  });

  it("keeps it unknown after an earlier attempt that got no answer, whatever this one is answered", async () => {
    const info = { attempts: 2, earlierUnanswered: true };
    const { transport } = setup([
      problem(409, "conflict", false),
      new Response("<html/>", { status: 404 }),
      new Response("{}", { status: 302, headers: { Location: "/" } }),
      new Response("{}", { status: 200 }),
    ]);
    const outs = [];
    for (let i = 0; i < 3; i++) {
      const r = await transport.attempt(transport.prepare(create), info);
      const e = !r.ok ? (r.error as LevyrailError) : undefined;
      outs.push([e?.attempts, e?.outcomeUnknown, e?.idempotencyKey]);
    }
    expect(outs).toEqual([
      [2, true, "key-1"],
      [2, true, "key-2"],
      [2, true, "key-3"],
    ]);
    expect(await transport.attempt(transport.prepare(create), info)).toEqual({
      ok: true,
      value: {},
    });
  });

  it("calls a success that is not JSON, or too big, an unreadable answer: unknown for a change of state", async () => {
    const big = "x".repeat(1_048_577);
    const { transport } = setup([
      new Response("<html>ok</html>", { status: 200 }),
      new Response("<html>ok</html>", { status: 200 }),
      new Response(big, { status: 500 }),
      new Response("{}", { status: 200, headers: { "Content-Length": "2000000" } }),
      new Response(JSON.stringify({ filler: big }), { status: 200 }),
      new Response(big, { status: 404 }),
    ]);
    const rows = [];
    for (const call of [create, get, create, get, create, create]) {
      const e = await err(transport.send(call));
      rows.push([e.code, e.status, e.retryable, e.outcomeUnknown]);
    }
    expect(rows).toEqual([
      ["invalid_response", 200, false, true],
      ["invalid_response", 200, false, false],
      ["invalid_response", 500, false, true],
      ["invalid_response", 200, false, false],
      ["invalid_response", 200, false, true],
      ["invalid_response", 404, false, false],
    ]);
  });

  it("reads a body of exactly 1 MiB, and a declared length of exactly 1 MiB", async () => {
    const exact = JSON.stringify({ filler: "y".repeat(1_048_576 - 13) });
    expect(exact.length).toBe(1_048_576);
    const { transport } = setup([
      new Response(exact, { status: 200 }),
      new Response("{}", { status: 200, headers: { "Content-Length": "1048576" } }),
    ]);
    expect(await transport.send(get)).toMatchObject({ filler: expect.any(String) as string });
    expect(await transport.send(get)).toEqual({});
  });
});

describe("a request is never sent to a place the caller did not name", () => {
  it("asks fetch not to follow a redirect, and refuses one, whatever the method and the key", async () => {
    for (const status of [300, 301, 302, 303, 307, 308, 399]) {
      const { transport, seen } = setup([
        new Response(null, { status, headers: { Location: "/v1/kill-switch" } }),
        json({}),
      ]);
      const e = await err(transport.send(create));
      expect([e.code, e.status, e.retryable, e.outcomeUnknown, e.attempts]).toEqual([
        "unexpected_redirect",
        status,
        false,
        false,
        1,
      ]);
      expect(seen.map((s) => s.redirect)).toEqual(["manual"]);
    }
    // a browser's "manual" answer is opaque: a status of 0, and the same refusal
    const opaque = {
      type: "opaqueredirect",
      status: 0,
      ok: false,
      headers: new Headers(),
      text: () => Promise.resolve(""),
    } as unknown as Response;
    const { transport, seen } = setup([opaque, json({})]);
    const e = await err(transport.send(get));
    expect([e.code, e.status, seen.length]).toEqual(["unexpected_redirect", 0, 1]);
  });
});

describe("review: what is the API's own answer, and what is not", () => {
  it("takes a JSON body with a `code` for a problem only when it is a problem document", async () => {
    const asJson = (status: number) =>
      json({ code: "origin_timeout", retryable: true, message: "x" }, status);
    const { transport } = setup([asJson(504), asJson(504), asJson(409)]);
    const rows = [];
    for (const call of [create, get, create]) {
      const e = await err(transport.send(call));
      rows.push([e.code, e.retryable, e.outcomeUnknown]);
    }
    // a proxy's JSON is not the API: no problem code, no trusted `retryable`, a change of state may be done
    expect(rows).toEqual([
      ["unknown", false, true],
      ["unknown", false, false],
      ["unknown", false, false],
    ]);
    const { transport: t } = setup([asJson(504)]);
    const r = await t.attempt(t.prepare(create));
    expect(!r.ok && r.failure).toEqual({ kind: "http", status: 504 });
  });

  it("reads the problem content type in any case and with parameters, and nothing that only starts with it", async () => {
    const ct = (value: string) =>
      json({ code: "c", retryable: false }, 409, { "Content-Type": value });
    const { transport } = setup([
      ct("Application/Problem+JSON"),
      ct("application/problem+json;charset=utf-8"),
      ct("application/problem+jsonp"),
      ct("text/application/problem+json"),
    ]);
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await err(transport.send(get))).code);
    expect(codes).toEqual(["c", "c", "unknown", "unknown"]);
  });

  it("does not read an empty 200, 201 or 202 as an answer; only a 204 is empty", async () => {
    const { transport } = setup([
      new Response("", { status: 200 }),
      new Response("", { status: 201 }),
      new Response("", { status: 202 }),
      new Response(null, { status: 204 }),
    ]);
    const rows = [];
    for (let i = 0; i < 3; i++) {
      const e = await err(transport.send(create));
      rows.push([e.code, e.status, e.outcomeUnknown]);
    }
    expect(rows).toEqual([
      ["invalid_response", 200, true],
      ["invalid_response", 201, true],
      ["invalid_response", 202, true],
    ]);
    expect(await transport.send(create)).toBeUndefined();
  });
});

describe("review: an answer is not buffered past the limit", () => {
  /** A body with no declared length that never ends: counts what was pulled and whether it was cancelled. */
  function endless() {
    const state = { pulled: 0, cancelled: false };
    const chunk = new TextEncoder().encode("x".repeat(65_536));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        state.pulled += chunk.byteLength;
        if (state.pulled > 64 * 1_048_576) throw new Error("read without end");
        controller.enqueue(chunk);
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return { state, response: (status: number) => new Response(body, { status }) };
  }

  it("stops reading a chunked body at 1 MiB and cancels it", async () => {
    const { state, response } = endless();
    const { transport } = setup([response(200)]);
    const e = await err(transport.send(create));
    expect([e.code, e.status, e.outcomeUnknown]).toEqual(["invalid_response", 200, true]);
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(4 * 1_048_576); // a few chunks past the limit, not the stream
  });

  it("counts bytes, so a multi-byte body over the limit is refused, and reads one under it", async () => {
    const wide = JSON.stringify({ f: "é".repeat(524_288) }); // 2 bytes a character
    expect(wide.length).toBeLessThan(1_048_576); // fewer characters than the limit, more bytes
    const { transport } = setup([
      new Response(wide, { status: 200 }),
      new Response(JSON.stringify({ f: "é".repeat(500_000) }), { status: 200 }),
    ]);
    expect((await err(transport.send(get))).code).toBe("invalid_response");
    expect(await transport.send(get)).toMatchObject({ f: expect.any(String) as string });
  });

  it("reads a body that arrives in pieces, with a character split between two of them", async () => {
    const bytes = new TextEncoder().encode('{"f":"é"}');
    const cut = bytes.indexOf(0xc3) + 1; // between the two bytes of é
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, cut));
        c.enqueue(bytes.slice(cut));
        c.close();
      },
    });
    const { transport } = setup([new Response(body, { status: 200 })]);
    expect(await transport.send(get)).toEqual({ f: "é" });
  });

  it("times out while the body is being read, and says so", async () => {
    // a fake fetch that honours the signal in the body, as a real one does
    const transport = createTransport({
      apiKey: KEY,
      timeoutMs: 5,
      fetch: (_url, init) =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                init?.signal?.addEventListener("abort", () => {
                  c.error(new DOMException("aborted", "AbortError"));
                });
              },
            }),
            { status: 200 },
          ),
        ),
    });
    const e = (await err(transport.send(create))) as unknown as LevyrailNetworkError;
    expect([e.name, e.timedOut, e.outcomeUnknown]).toEqual(["LevyrailNetworkError", true, true]);
  });
});

describe("review: nits", () => {
  it("refuses a base address with an empty `?` or `#`, which would swallow every path", () => {
    for (const bad of [
      "https://api.example.test/#",
      "https://api.example.test/?",
      "https://api.example.test?",
    ])
      expect(() => checkBaseUrl(bad), bad).toThrow(TypeError);
  });

  it("refuses a path that does not start with a single /, so it never names another host", () => {
    const { transport, seen } = setup([]);
    for (const path of ["@evil.test/x", "v1/x", "", "//evil.test/x", ".evil.test"])
      expect(() => transport.prepare({ method: "GET", path }), path).toThrow(TypeError);
    expect(seen).toHaveLength(0);
    expect(() => transport.prepare({ method: "GET", path: "/" })).not.toThrow();
  });

  it("keeps the key out of what is prepared, and adds it only to the request", async () => {
    const { transport, seen } = setup([json({})]);
    const prepared = transport.prepare(get);
    expect(JSON.stringify(prepared)).not.toContain("lr_test_");
    await transport.attempt(prepared);
    expect(seen[0]?.headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  it("leaves out a query number that is not finite", async () => {
    const { transport, seen } = setup([json({})]);
    await transport.send({ ...get, query: { a: NaN, b: Infinity, c: -Infinity, d: 0, e: -1 } });
    expect(seen[0]?.url).toBe("https://api.example.test/v1/usage?d=0&e=-1");
  });
});

describe("ADR-020 §2.1: a key that starts with user: is a person's", () => {
  it("refuses an idempotencyKey that starts with user: before anything is sent", async () => {
    for (const bad of ["user:", "user:x", "user:0190a7c2-1111-7000-8000-000000000001:k"])
      expect(
        () => setup([]).transport.prepare({ ...create, options: { idempotencyKey: bad } }),
        bad,
      ).toThrow(TypeError);
    const { transport, seen } = setup([json({}), json({}), json({})]);
    for (const ok of ["User:x", "xuser:x", "user-x"])
      await transport.send({ ...create, options: { idempotencyKey: ok } });
    expect(seen.map((s) => s.headers["Idempotency-Key"])).toEqual([
      '"User:x"',
      '"xuser:x"',
      '"user-x"',
    ]);
  });
});
