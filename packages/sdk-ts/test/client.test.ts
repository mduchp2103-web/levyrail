// The client against a fake `fetch`: what it sends, what it returns, what it throws, and above all
// what it will and will not send twice (docs/api-spec-v1.md §1.6, §1.8).
import { describe, expect, it } from "vitest";
import {
  LevyrailError,
  LevyrailNetworkError,
  createClient,
  type ClientOptions,
} from "../src/index.js";

interface Seen {
  readonly url: string;
  readonly method: string;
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
  json(
    {
      type: `https://levyrail.com/problems/${code}`,
      title: code,
      status,
      code,
      retryable,
      ...extra,
    },
    status,
    { "Content-Type": "application/problem+json" },
  );

/** A client whose `fetch` plays the given replies in order, and remembers every request. */
function setup(replies: Reply[], over: Partial<ClientOptions> = {}) {
  const seen: Seen[] = [];
  const slept: number[] = [];
  const queue = [...replies];
  let n = 0;
  const fakeFetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    seen.push({
      url: typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
      method: init?.method ?? "GET",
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
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(next);
  };
  const client = createClient({
    apiKey: "lr_test_abcd1234_" + "A".repeat(43),
    baseUrl: "https://api.example.test/",
    fetch: fakeFetch,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
    newIdempotencyKey: () => `key-${String(++n)}`,
    ...over,
  });
  return { client, seen, slept };
}
const PROPOSE = {
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "Create order" },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: "2026-12-11T10:00:00Z",
} as const;
const ID = "01900000-0000-7000-8000-000000000000";

describe("what a request looks like", () => {
  it("sends the key as a bearer token, JSON in and out, to the base URL without a double slash", async () => {
    const { client, seen } = setup([json({ action_id: ID }, 201)]);
    await client.actions.propose(PROPOSE);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://api.example.test/v1/actions");
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.headers.Authorization).toBe("Bearer lr_test_abcd1234_" + "A".repeat(43));
    expect(seen[0]?.headers.Accept).toBe("application/json");
    expect(seen[0]?.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual(PROPOSE);
  });

  it("sends an RFC 9651 Idempotency-Key on a route that creates, and none on a read or a cancel", async () => {
    const { client, seen } = setup([json({}, 201), json({}), json({}), json({})]);
    await client.actions.propose(PROPOSE);
    await client.actions.get(ID);
    await client.actions.cancel(ID);
    await client.actions.decide(ID, { decision: "approve", snapshot_hash: "a".repeat(64) });
    expect(seen[0]?.headers["Idempotency-Key"]).toBe('"key-1"');
    for (const s of seen.slice(1)) expect(s.headers).not.toHaveProperty("Idempotency-Key");
    expect(seen.slice(1).map((s) => s.url)).toEqual([
      `https://api.example.test/v1/actions/${ID}`,
      `https://api.example.test/v1/actions/${ID}/cancel`,
      `https://api.example.test/v1/approvals/${ID}/decision`,
    ]);
  });

  it("writes a key with a quote or a backslash as an RFC 9651 string, escaped", async () => {
    const { client, seen } = setup([json({}, 201)]);
    await client.actions.propose(PROPOSE, { idempotencyKey: 'run "7" a\\b' });
    expect(seen[0]?.headers["Idempotency-Key"]).toBe('"run \\"7\\" a\\\\b"');
  });

  it("makes a new key for each call and honours one the caller chose", async () => {
    const { client, seen } = setup([json({}, 201), json({}, 201), json({}, 201)]);
    await client.actions.propose(PROPOSE);
    await client.actions.propose(PROPOSE);
    await client.actions.propose(PROPOSE, { idempotencyKey: "mine-1" });
    expect(seen.map((s) => s.headers["Idempotency-Key"])).toEqual([
      '"key-1"',
      '"key-2"',
      '"mine-1"',
    ]);
    for (const bad of ["", "x".repeat(256), "tab\there", "é"])
      await expect(client.actions.propose(PROPOSE, { idempotencyKey: bad })).rejects.toThrow(
        TypeError,
      );
  });

  it("puts the query in the URL, encoded, and leaves out what is undefined", async () => {
    const { client, seen } = setup([json({ data: [], next_cursor: null })]);
    await client.actions.list({
      type: "http.request",
      limit: 5,
      cursor: "a b&c",
    });
    expect(seen[0]?.url).toBe(
      "https://api.example.test/v1/actions?type=http.request&limit=5&cursor=a%20b%26c",
    );
  });

  it("routes every operation to its path", async () => {
    const { client, seen } = setup(Array.from({ length: 10 }, () => json({}, 200)));
    await client.actions.receipt(ID);
    await client.actions.issueExecutionToken(ID);
    await client.actions.reportResult(ID, {
      execution_token: "t",
      outcome: "succeeded",
      cost: { state: "unknown" },
    });
    await client.actions.resolveUnknown(ID, {
      resolution: "confirmed_not_written",
      note: "checked by hand",
    });
    await client.budget.get({ currency: "USD" });
    await client.policy.get();
    await client.policy.publish({
      document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
    });
    await client.killSwitch.get();
    await client.killSwitch.set({ scope: "org", state: "on", reason: "stop" });
    await client.usage.get();
    expect(seen.map((s) => `${s.method} ${s.url.replace("https://api.example.test", "")}`)).toEqual(
      [
        `GET /v1/actions/${ID}/receipt`,
        `POST /v1/actions/${ID}/execution-token`,
        `POST /v1/actions/${ID}/result`,
        `POST /v1/actions/${ID}/resolution`,
        "GET /v1/budget?currency=USD",
        "GET /v1/policy",
        "POST /v1/policy/versions",
        "GET /v1/kill-switch",
        "POST /v1/kill-switch",
        "GET /v1/usage",
      ],
    );
    expect(
      seen.filter((s) => "Idempotency-Key" in s.headers).map((s) => s.url.split("/").pop()),
    ).toEqual(["execution-token", "result"]);
    expect(seen[1]?.body).toBeUndefined(); // an optional body left out is not sent as `undefined`
  });

  it("refuses an API key that is empty or has a space or a line break, without echoing it", () => {
    for (const apiKey of ["", " ", "lr key", "lr\nkey", "lr_test_é"])
      expect(() => createClient({ apiKey })).toThrow(TypeError);
    try {
      createClient({ apiKey: "secret value" });
    } catch (e) {
      expect(String(e)).not.toContain("secret");
    }
  });

  it("uses the global fetch and the production host when none is given", async () => {
    const real = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = ((url: string) => {
      urls.push(url);
      return Promise.resolve(json({}));
    }) as typeof fetch;
    try {
      await createClient({ apiKey: "k" }).usage.get();
    } finally {
      globalThis.fetch = real;
    }
    expect(urls).toEqual(["https://api.levyrail.com/v1/usage"]);
  });
});

describe("the parts a caller may leave to the defaults, or fill in", () => {
  it("makes a UUID key and waits on a real timer when none is injected", async () => {
    const seen: string[] = [];
    let n = 0;
    const client = createClient({
      apiKey: "k",
      fetch: ((_url: string, init?: RequestInit) => {
        seen.push((init?.headers as Record<string, string>)["Idempotency-Key"] ?? "");
        n += 1;
        return Promise.resolve(
          n === 1
            ? new Response(
                JSON.stringify({
                  type: "t",
                  title: "t",
                  status: 503,
                  code: "service_unavailable",
                  retryable: true,
                }),
                {
                  status: 503,
                  headers: { "Content-Type": "application/problem+json", "Retry-After": "0" },
                },
              )
            : json({ ok: 1 }, 201),
        );
      }) as typeof fetch,
    });
    expect(await client.actions.propose(PROPOSE)).toEqual({ ok: 1 });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatch(/^"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"$/);
    expect(seen[1]).toBe(seen[0]);
  });

  it("sends an optional body and a chosen key where the route takes them", async () => {
    const { client, seen } = setup([json({}), json({}), json({})]);
    await client.actions.cancel(ID, { reason: "changed my mind" });
    await client.actions.issueExecutionToken(ID, { ttl_seconds: 60 }, { idempotencyKey: "tok-1" });
    await client.actions.reportResult(
      ID,
      { execution_token: "t", outcome: "unknown", cost: { state: "unknown" } },
      { idempotencyKey: "res-1" },
    );
    expect(
      seen.map((s) => (s.body === undefined ? undefined : (JSON.parse(s.body) as unknown))),
    ).toEqual([
      { reason: "changed my mind" },
      { ttl_seconds: 60 },
      { execution_token: "t", outcome: "unknown", cost: { state: "unknown" } },
    ]);
    expect(seen.map((s) => s.headers["Idempotency-Key"])).toEqual([
      undefined,
      '"tok-1"',
      '"res-1"',
    ]);
  });
});

describe("what comes back", () => {
  it("returns the body of a 200 and of a 201 alike", async () => {
    const { client } = setup([json({ a: 1 }, 201), json({ a: 1 }, 200)]);
    expect(await client.actions.propose(PROPOSE)).toEqual({ a: 1 });
    expect(await client.actions.propose(PROPOSE)).toEqual({ a: 1 });
  });

  it("turns a problem into a LevyrailError that carries its code, never the key", async () => {
    const { client } = setup([
      problem(400, "validation_failed", false, {
        detail: "bad",
        remediation: "fix it",
        errors: [{ path: "/payload", message: "required" }, { nope: 1 }, "x"],
      }),
    ]);
    const err = await client.actions.propose(PROPOSE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LevyrailError);
    const e = err as LevyrailError;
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
    expect(JSON.stringify(e) + e.message + String(e.stack)).not.toContain("lr_test_");
  });

  it("keeps a code it has never heard of, and reads a problem with no extras", async () => {
    const { client } = setup([problem(409, "brand_new_code", false)]);
    const e = (await client.actions.cancel(ID).catch((x: unknown) => x)) as LevyrailError;
    expect([e.code, e.status, e.errors, e.detail]).toEqual([
      "brand_new_code",
      409,
      undefined,
      undefined,
    ]);
    const bare = json(
      { type: "t", status: 400, code: "validation_failed", retryable: false },
      400,
      {
        "Content-Type": "application/problem+json",
      },
    );
    const { client: c1 } = setup([bare]);
    const e1 = (await c1.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect([e1.code, e1.title]).toEqual(["validation_failed", undefined]);
    const { client: c2 } = setup([problem(400, "validation_failed", false, { errors: "x" })]);
    expect(
      ((await c2.usage.get().catch((x: unknown) => x)) as LevyrailError).errors,
    ).toBeUndefined();
  });

  it("calls an error answer without a problem body `unknown`, and a success that is not JSON `invalid_response`", async () => {
    const { client } = setup([
      new Response("<html>bad gateway</html>", { status: 500 }),
      new Response("<html>hello</html>", { status: 200 }),
      new Response("", { status: 404 }),
      new Response(JSON.stringify([1]), { status: 400 }),
    ]);
    const first = (await client.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect([first.code, first.status, first.retryable]).toEqual(["unknown", 500, false]);
    const second = (await client.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect([second.code, second.status]).toEqual(["invalid_response", 200]);
    const third = (await client.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect([third.code, third.status]).toEqual(["unknown", 404]);
    const fourth = (await client.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect(fourth.code).toBe("unknown");
  });

  it("returns nothing for an empty success, as a 204 is", async () => {
    const { client } = setup([new Response(null, { status: 204 })]);
    expect(await client.usage.get()).toBeUndefined();
  });

  it("follows next_cursor over every page", async () => {
    const page = (data: number[], next_cursor: string | null) => json({ data, next_cursor });
    const { client, seen } = setup([page([1, 2], "c1"), page([3], "c2"), page([], null)]);
    const all: unknown[] = [];
    for await (const a of client.actions.listAll({ type: "http.request" })) all.push(a);
    expect(all).toEqual([1, 2, 3]);
    expect(seen.map((s) => s.url.split("?")[1])).toEqual([
      "type=http.request",
      "type=http.request&cursor=c1",
      "type=http.request&cursor=c2",
    ]);
  });
});

describe("what it will send again, and what never", () => {
  it("retries a GET after a network error, and returns what the second try gives", async () => {
    const { client, seen, slept } = setup([new TypeError("fetch failed"), json({ plan: "free" })]);
    expect(await client.usage.get()).toEqual({ plan: "free" });
    expect(seen).toHaveLength(2);
    expect(slept).toHaveLength(1);
  });

  it("resends a create with the SAME Idempotency-Key, and the same body", async () => {
    const { client, seen } = setup([
      new TypeError("fetch failed"),
      problem(503, "service_unavailable", true),
      json({ ok: 1 }, 201),
    ]);
    expect(await client.actions.propose(PROPOSE)).toEqual({ ok: 1 });
    expect(seen).toHaveLength(3);
    expect(new Set(seen.map((s) => s.headers["Idempotency-Key"]))).toEqual(new Set(['"key-1"']));
    expect(new Set(seen.map((s) => s.body)).size).toBe(1);
  });

  it("never resends a request that changes state and has no key: it says the outcome is unknown", async () => {
    for (const run of [
      (c: ReturnType<typeof setup>["client"]) => c.actions.cancel(ID),
      (c: ReturnType<typeof setup>["client"]) =>
        c.actions.decide(ID, { decision: "approve", snapshot_hash: "a".repeat(64) }),
      (c: ReturnType<typeof setup>["client"]) =>
        c.killSwitch.set({ scope: "org", state: "on", reason: "x" }),
    ]) {
      const { client, seen } = setup([new TypeError("fetch failed"), json({})]);
      const err = (await run(client).catch((e: unknown) => e)) as LevyrailNetworkError;
      expect(err).toBeInstanceOf(LevyrailNetworkError);
      expect([err.outcomeUnknown, err.timedOut, err.attempts]).toEqual([true, false, 1]);
      expect(seen).toHaveLength(1);
    }
    // the same for a problem the server calls retryable
    const { client, seen } = setup([problem(503, "service_unavailable", true), json({})]);
    const e = (await client.actions.cancel(ID).catch((x: unknown) => x)) as LevyrailError;
    expect([e.code, e.retryable, e.attempts]).toEqual(["service_unavailable", true, 1]);
    expect(seen).toHaveLength(1);
  });

  it("says the outcome is unknown when a create with a key ran out of retries, and gives the key", async () => {
    // Reversal of an expectation of this unmerged branch ("does not say the outcome is unknown when
    // the request carried a key"): the independent review showed it was wrong. Three sent attempts
    // that got no answer leave the outcome unknown whatever the key; the key is what lets the caller
    // resend safely, so it is handed back.
    const { client } = setup([new TypeError("x"), new TypeError("x"), new TypeError("x")], {
      maxRetries: 2,
    });
    const post = (await client.actions
      .propose(PROPOSE)
      .catch((e: unknown) => e)) as LevyrailNetworkError;
    expect([post.outcomeUnknown, post.attempts, post.idempotencyKey]).toEqual([true, 3, "key-1"]);
    // resending with that key sends that key
    const { client: again, seen } = setup([json({ action_id: ID })]);
    await again.actions.propose(PROPOSE, { idempotencyKey: post.idempotencyKey as string });
    expect(seen[0]?.headers["Idempotency-Key"]).toBe('"key-1"');
    // a read has nothing to settle, and no key
    const { client: c2 } = setup([new TypeError("x")], { maxRetries: 0 });
    const get = (await c2.usage.get().catch((e: unknown) => e)) as LevyrailNetworkError;
    expect([get.outcomeUnknown, get.idempotencyKey]).toEqual([false, undefined]);
  });

  it("calls a bare gateway error on a request that changes state an unknown outcome", async () => {
    const bad = (status: number) => new Response("gateway", { status });
    // no key: never resent, and the outcome is unknown
    for (const status of [500, 502, 503, 504]) {
      const { client, seen } = setup([bad(status), json({})]);
      const e = (await client.actions.cancel(ID).catch((x: unknown) => x)) as LevyrailError;
      expect([e.code, e.status, e.outcomeUnknown, e.idempotencyKey, seen.length]).toEqual([
        "unknown",
        status,
        true,
        undefined,
        1,
      ]);
    }
    // a key: resent, and when the retries run out the outcome is still unknown, with the key
    const { client, seen } = setup([bad(504), bad(504), bad(504)]);
    const e = (await client.actions.propose(PROPOSE).catch((x: unknown) => x)) as LevyrailError;
    expect([e.outcomeUnknown, e.idempotencyKey, e.attempts, seen.length]).toEqual([
      true,
      "key-1",
      3,
      3,
    ]);
    // a bare answer that is not a server error says "not done"; a read has nothing to settle
    const { client: c2 } = setup([bad(404), bad(502), bad(502), bad(502)]);
    const notDone = (await c2.actions.cancel(ID).catch((x: unknown) => x)) as LevyrailError;
    expect(notDone.outcomeUnknown).toBe(false);
    const read = (await c2.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect([read.code, read.status, read.attempts, read.outcomeUnknown]).toEqual([
      "unknown",
      502,
      3,
      false,
    ]);
  });

  it("does not call a problem the API itself answered an unknown outcome, and still hands back the key", async () => {
    const { client } = setup([
      problem(503, "service_unavailable", true),
      problem(503, "service_unavailable", true),
      problem(503, "service_unavailable", true),
    ]);
    const e = (await client.actions.propose(PROPOSE).catch((x: unknown) => x)) as LevyrailError;
    expect([e.code, e.outcomeUnknown, e.idempotencyKey, e.attempts]).toEqual([
      "service_unavailable",
      false,
      "key-1",
      3,
    ]);
    // Reversal of an expectation of this unmerged branch ("a success whose body cannot be read is
    // done": outcomeUnknown false): the second independent review said an answer the SDK cannot
    // read leaves nothing to rely on. The remedy is the same as for no answer: replay with the key.
    const { client: c2 } = setup([new Response("<html>", { status: 201 })]);
    const bad = (await c2.actions.propose(PROPOSE).catch((x: unknown) => x)) as LevyrailError;
    expect([bad.code, bad.outcomeUnknown, bad.idempotencyKey]).toEqual([
      "invalid_response",
      true,
      "key-1",
    ]);
    // a read has nothing to settle
    const { client: c3 } = setup([new Response("<html>", { status: 200 })]);
    const readBad = (await c3.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect([readBad.code, readBad.outcomeUnknown]).toEqual(["invalid_response", false]);
  });

  it("never retries a problem that is not retryable", async () => {
    const { client, seen } = setup([
      problem(409, "idempotency_key_mismatch", false),
      json({}, 201),
    ]);
    const e = (await client.actions.propose(PROPOSE).catch((x: unknown) => x)) as LevyrailError;
    expect([e.code, e.attempts]).toEqual(["idempotency_key_mismatch", 1]);
    expect(seen).toHaveLength(1);
  });

  it("waits what Retry-After says, and leaves a long one to the caller", async () => {
    const body = JSON.stringify({
      type: "https://levyrail.com/problems/rate_limited",
      title: "rate_limited",
      status: 429,
      code: "rate_limited",
      retryable: true,
    });
    const limited = (retryAfter: string) =>
      new Response(body, {
        status: 429,
        headers: { "Content-Type": "application/problem+json", "Retry-After": retryAfter },
      });
    const wait = (s: number) => limited(String(s));
    const { client, slept } = setup([wait(3), json({ ok: 1 })]);
    expect(await client.usage.get()).toEqual({ ok: 1 });
    expect(slept).toEqual([3000]);
    const { client: c2, seen, slept: s2 } = setup([wait(3600), json({})]);
    const e = (await c2.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect([e.code, e.retryAfterSeconds, e.attempts]).toEqual(["rate_limited", 3600, 1]);
    expect([seen.length, s2.length]).toEqual([1, 0]);
    // Reversal of an expectation of this unmerged branch ("a Retry-After that is not whole seconds is
    // ignored, and the back-off applies"): the independent review showed it retried sooner than the
    // server asked. An HTTP-date is read; what cannot be read ends the retrying (see the group below).
    const at = Date.parse("2026-12-01T10:00:00Z");
    const { client: c3, slept: s3 } = setup([limited("Tue, 01 Dec 2026 10:00:03 GMT"), json({})], {
      now: () => at,
    });
    await c3.usage.get();
    expect(s3).toEqual([3000]);
  });

  it("retries a bare gateway error on a read, and stops after maxRetries", async () => {
    const bad = () => new Response("bad gateway", { status: 502 });
    const { client, seen } = setup([bad(), bad(), bad(), json({})]);
    const e = (await client.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect([e.code, e.status, e.attempts]).toEqual(["unknown", 502, 3]);
    expect(seen).toHaveLength(3);
    const { client: c2 } = setup([
      new Response("x", { status: 503, headers: { "Retry-After": "1" } }),
      json({ ok: 1 }),
    ]);
    expect(await c2.usage.get()).toEqual({ ok: 1 });
  });

  it("times out an attempt, and then follows the same rules", async () => {
    const { client, seen } = setup(["hang", json({ ok: 1 })], { timeoutMs: 5 });
    expect(await client.usage.get()).toEqual({ ok: 1 });
    expect(seen).toHaveLength(2);
    const { client: c2 } = setup(["hang"], { timeoutMs: 5, maxRetries: 0 });
    const e = (await c2.actions.cancel(ID).catch((x: unknown) => x)) as LevyrailNetworkError;
    expect([e.timedOut, e.outcomeUnknown]).toEqual([true, true]);
  });
});

describe("review: Retry-After that is a date, or cannot be read", () => {
  const limited = (retryAfter: string) =>
    new Response(
      JSON.stringify({ type: "t", title: "t", status: 429, code: "rate_limited", retryable: true }),
      {
        status: 429,
        headers: { "Content-Type": "application/problem+json", "Retry-After": retryAfter },
      },
    );
  const at = Date.parse("2026-12-01T10:00:00Z");

  it("waits until an HTTP date, rounded up to a whole second, and not at all for a date that has passed", async () => {
    for (const [header, waited] of [
      ["Tue, 01 Dec 2026 10:00:03 GMT", 3000],
      ["Tue, 01 Dec 2026 10:00:00 GMT", 0],
      ["Tue, 01 Dec 2026 09:59:00 GMT", 0],
      ["Mon, 30 Nov 2026 10:00:00 GMT", 0],
    ] as const) {
      const { client, slept } = setup([limited(header), json({})], { now: () => at });
      await client.usage.get();
      expect(slept, header).toEqual([waited]);
    }
    // 1.5 s ahead is 2 s
    const { client, slept } = setup([limited("Tue, 01 Dec 2026 10:00:02 GMT"), json({})], {
      now: () => at + 500,
    });
    await client.usage.get();
    expect(slept).toEqual([2000]);
  });

  it("leaves a date further away than the longest wait to the caller, with the seconds it asked", async () => {
    const { client, seen } = setup([limited("Tue, 01 Dec 2026 11:00:00 GMT"), json({})], {
      now: () => at,
    });
    const e = (await client.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect([e.retryAfterSeconds, seen.length]).toEqual([3600, 1]);
  });

  it("does not retry on its own when Retry-After is there and cannot be read", async () => {
    for (const header of [
      "soon",
      "",
      "-1",
      "1.5",
      "1e3",
      "1234567890",
      "Tuesday, 01-Dec-26 10:00:03 GMT",
      "Tue Dec  1 10:00:03 2026",
      "Tue, 01 Dec 2026 10:00:03 PST",
      "Tue, 31 Feb 2026 10:00:03 GMT",
      "Tue, 01 Dec 2026 25:00:03 GMT",
    ]) {
      const { client, seen, slept } = setup([limited(header), json({})], { now: () => at });
      const e = (await client.usage.get().catch((x: unknown) => x)) as LevyrailError;
      expect([e.code, e.retryAfterSeconds, seen.length, slept.length], header).toEqual([
        "rate_limited",
        undefined,
        1,
        0,
      ]);
    }
    // and a bare gateway answer the same
    const { client, seen } = setup(
      [new Response("x", { status: 503, headers: { "Retry-After": "soon" } }), json({})],
      { now: () => at },
    );
    await expect(client.usage.get()).rejects.toBeInstanceOf(LevyrailError);
    expect(seen).toHaveLength(1);
  });

  it("keeps whole seconds as they were, with spaces around them", async () => {
    const { client, slept } = setup([limited(" 4 "), json({})]);
    await client.usage.get();
    expect(slept).toEqual([4000]);
  });
});

describe("review: a request is never sent to a place the caller did not name", () => {
  it("asks fetch not to follow a redirect, and refuses one, whatever the method and the key", async () => {
    const moved = (status: number) =>
      new Response(null, { status, headers: { Location: "/v1/kill-switch" } });
    for (const status of [300, 301, 302, 303, 307, 308, 399]) {
      const { client, seen } = setup([moved(status), json({})]);
      const e = (await client.actions.propose(PROPOSE).catch((x: unknown) => x)) as LevyrailError;
      expect([e.code, e.status, e.retryable, e.outcomeUnknown, e.attempts]).toEqual([
        "unexpected_redirect",
        status,
        false,
        false,
        1,
      ]);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.redirect).toBe("manual");
    }
    // a browser's "manual" answer is opaque: a status of 0, and the same refusal
    const opaque = {
      type: "opaqueredirect",
      status: 0,
      ok: false,
      headers: new Headers(),
      text: () => Promise.resolve(""),
    } as unknown as Response;
    const { client, seen } = setup([opaque, json({})]);
    const e = (await client.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect([e.code, e.status, seen.length]).toEqual(["unexpected_redirect", 0, 1]);
    // every request, read or not, asks the same
    const { client: c2, seen: s2 } = setup([json({}), json({})]);
    await c2.usage.get();
    await c2.actions.cancel(ID);
    expect(s2.map((s) => s.redirect)).toEqual(["manual", "manual"]);
  });

  it("refuses an id that is not a UUID before sending anything: no dot segment leaves its route", async () => {
    type C = ReturnType<typeof setup>["client"];
    const calls: ((c: C, id: string) => Promise<unknown>)[] = [
      (c: ReturnType<typeof setup>["client"], id: string) => c.actions.get(id),
      (c: ReturnType<typeof setup>["client"], id: string) => c.actions.receipt(id),
      (c: ReturnType<typeof setup>["client"], id: string) => c.actions.cancel(id),
      (c: ReturnType<typeof setup>["client"], id: string) =>
        c.actions.decide(id, { decision: "approve", snapshot_hash: "a".repeat(64) }),
      (c: ReturnType<typeof setup>["client"], id: string) => c.actions.issueExecutionToken(id),
      (c: ReturnType<typeof setup>["client"], id: string) =>
        c.actions.reportResult(id, { outcome: "succeeded", token: "t" } as never),
      (c: ReturnType<typeof setup>["client"], id: string) =>
        c.actions.resolveUnknown(id, { resolution: "confirmed_executed" } as never),
    ];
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
      ID.replace(/-/g, ""),
      "01900000-0000-7000-8000-00000000000g",
    ]) {
      for (const call of calls) {
        const { client, seen } = setup([json({})]);
        await expect(
          Promise.resolve().then(() => call(client, id)),
          JSON.stringify(id),
        ).rejects.toBeInstanceOf(TypeError);
        expect(seen).toHaveLength(0);
      }
    }
    // a UUID in either case is an id
    const hex = "0190000a-aaaa-7bbb-8ccc-00000000000d";
    const { client, seen } = setup([json({}), json({})]);
    await client.actions.get(hex.toUpperCase());
    await client.actions.get(hex);
    expect(seen.map((s) => s.url.split("/").pop())).toEqual([hex.toUpperCase(), hex]);
  });
});

describe("review: a server that repeats itself does not keep the SDK looping", () => {
  const page = (data: number[], next_cursor: string | null) => json({ data, next_cursor });

  it("stops at a cursor it has already followed, after handing over what the pages held", async () => {
    const { client, seen } = setup([page([1], "c1"), page([2], "c1"), page([3], "c1")]);
    const got: unknown[] = [];
    const run = async () => {
      for await (const a of client.actions.listAll()) got.push(a);
    };
    const e = (await run().catch((x: unknown) => x)) as LevyrailError;
    expect([e.code, e.retryable]).toEqual(["invalid_response", false]);
    expect(got).toEqual([1, 2]);
    expect(seen).toHaveLength(2);
  });

  it("stops at an empty cursor, which is not the end and not a page", async () => {
    const { client, seen } = setup([page([1], ""), page([2], null)]);
    const run = async () => {
      for await (const a of client.actions.listAll()) expect(a).toBeDefined();
    };
    const e = (await run().catch((x: unknown) => x)) as LevyrailError;
    expect(e.code).toBe("invalid_response");
    expect(seen).toHaveLength(1);
  });
});

describe("review: options that would make it resend without end", () => {
  it("refuses a retry count, a wait or a timeout that is not a sensible number", () => {
    const make = (over: Partial<ClientOptions>) => () => setup([], over);
    for (const maxRetries of [Number.NaN, Infinity, -1, 1.5, 11, "2" as never])
      expect(make({ maxRetries }), String(maxRetries)).toThrow(TypeError);
    for (const maxWaitMs of [Number.NaN, Infinity, -1, "5" as never])
      expect(make({ maxWaitMs }), String(maxWaitMs)).toThrow(TypeError);
    for (const timeoutMs of [Number.NaN, Infinity, -1, 0, "5" as never])
      expect(make({ timeoutMs }), String(timeoutMs)).toThrow(TypeError);
    // the edges that are fine
    expect(make({ maxRetries: 0, maxWaitMs: 0, timeoutMs: 1 })).not.toThrow();
    expect(make({ maxRetries: 10 })).not.toThrow();
  });
});

describe("review: an answer that is too big is not read into memory without end", () => {
  it("refuses a body over 1 MiB, by its length or by what was read, and says the request was answered", async () => {
    const big = "x".repeat(1_048_577);
    const { client } = setup([
      new Response(big, { status: 500 }),
      new Response("{}", { status: 200, headers: { "Content-Length": "2000000" } }),
      new Response(JSON.stringify({ filler: big }), { status: 200 }),
    ]);
    for (const status of [500, 200, 200]) {
      const e = (await client.usage.get().catch((x: unknown) => x)) as LevyrailError;
      expect([e.code, e.status, e.retryable]).toEqual(["invalid_response", status, false]);
    }
    // a body that is too big says the same as any gateway answer about a request that changes state
    const huge = (status: number) => new Response(big, { status });
    const { client: c3 } = setup([huge(502), huge(200), huge(404)]);
    const flags: boolean[] = [];
    for (let i = 0; i < 3; i++) {
      const e = (await c3.actions.cancel(ID).catch((x: unknown) => x)) as LevyrailError;
      flags.push(e.outcomeUnknown);
    }
    expect(flags).toEqual([true, true, false]); // 502 and an unreadable 200 are unknown, a 404 is not
    // a declared length of exactly 1 MiB is not too big
    const { client: c4 } = setup([
      new Response("{}", { status: 200, headers: { "Content-Length": "1048576" } }),
    ]);
    expect(await c4.usage.get()).toEqual({});
    // a body of exactly 1 MiB is read
    const exact = JSON.stringify({ filler: "y".repeat(1_048_576 - 13) });
    expect(exact.length).toBe(1_048_576);
    const { client: c2 } = setup([new Response(exact, { status: 200 })]);
    expect(await c2.usage.get()).toMatchObject({ filler: expect.any(String) as string });
  });
});

describe("review 2: an earlier attempt that got no answer is not forgotten", () => {
  const down = () => new TypeError("fetch failed");

  it("keeps the outcome unknown when a later attempt is answered with a problem", async () => {
    // attempt 1 may have been done; a rate limit on attempts 2 and 3 refused before any work, so
    // the server never looked at the key then. The call's outcome is still unknown.
    const { client } = setup([
      down(),
      problem(429, "rate_limited", true, { retryable: true }),
      problem(429, "rate_limited", true),
    ]);
    const e = (await client.actions.propose(PROPOSE).catch((x: unknown) => x)) as LevyrailError;
    expect([e.code, e.attempts, e.outcomeUnknown, e.idempotencyKey]).toEqual([
      "rate_limited",
      3,
      true,
      "key-1",
    ]);
  });

  it("keeps it unknown after a problem that is not retryable, an unreadable answer and a redirect", async () => {
    const answers: [string, Response][] = [
      ["conflict", problem(409, "idempotency_key_mismatch", false)],
      ["invalid_response", new Response("<html>", { status: 201 })],
      ["unexpected_redirect", new Response(null, { status: 307, headers: { Location: "/x" } })],
    ];
    for (const [code, last] of answers) {
      const { client } = setup([down(), last]);
      const e = (await client.actions.propose(PROPOSE).catch((x: unknown) => x)) as LevyrailError;
      expect([e.attempts, e.outcomeUnknown], code).toEqual([2, true]);
    }
  });

  it("keeps it unknown after a bare gateway error, and does not invent it for a read or a clean refusal", async () => {
    const bad = new Response("gateway", { status: 502 });
    const { client } = setup([bad, problem(400, "validation_failed", false)]);
    const e = (await client.actions.propose(PROPOSE).catch((x: unknown) => x)) as LevyrailError;
    expect([e.code, e.attempts, e.outcomeUnknown]).toEqual(["validation_failed", 2, true]);
    // a bare 404 after an attempt that got no answer: still unknown (it says nothing about attempt 1)
    const { client: c4 } = setup([down(), new Response("not here", { status: 404 })]);
    const bare = (await c4.actions.propose(PROPOSE).catch((x: unknown) => x)) as LevyrailError;
    expect([bare.code, bare.attempts, bare.outcomeUnknown]).toEqual(["unknown", 2, true]);
    // a refusal at the first attempt says nothing is unknown
    const { client: c2 } = setup([problem(400, "validation_failed", false)]);
    const clean = (await c2.actions.propose(PROPOSE).catch((x: unknown) => x)) as LevyrailError;
    expect([clean.attempts, clean.outcomeUnknown]).toEqual([1, false]);
    // a read that failed and was retried has nothing to settle
    const { client: c3 } = setup([down(), problem(400, "validation_failed", false)]);
    const read = (await c3.usage.get().catch((x: unknown) => x)) as LevyrailError;
    expect([read.attempts, read.outcomeUnknown]).toEqual([2, false]);
  });
});

describe("review 2: where a key may be sent, and numbers that would not wait", () => {
  it("sends the key only over https, or over http to this computer", () => {
    const make = (baseUrl: string) => () => setup([], { baseUrl });
    for (const ok of [
      "https://api.example.test",
      "https://api.example.test/",
      "https://api.example.test:8443/prefix",
      "http://localhost:3000",
      "http://localhost",
      "http://127.0.0.1:41999",
      "http://[::1]:8080",
    ])
      expect(make(ok), ok).not.toThrow();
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
      expect(make(bad), JSON.stringify(bad)).toThrow(TypeError);
    // the message does not repeat the address, which may hold a secret
    try {
      setup([], { baseUrl: "https://user:hunter2@api.example.test" });
    } catch (e) {
      expect(String(e)).not.toContain("hunter2");
    }
  });

  it("refuses a wait or a timeout longer than a day: a timer that long fires at once", () => {
    const make = (over: Partial<ClientOptions>) => () => setup([], over);
    expect(make({ maxWaitMs: 86_400_001 })).toThrow(TypeError);
    expect(make({ timeoutMs: 86_400_001 })).toThrow(TypeError);
    expect(make({ maxWaitMs: 1e300 })).toThrow(TypeError);
    expect(make({ maxWaitMs: 86_400_000, timeoutMs: 86_400_000 })).not.toThrow();
  });

  it("reads Retry-After with spaces and tabs around it, and with nothing else", async () => {
    const limited = (h: string) =>
      new Response(
        JSON.stringify({
          type: "t",
          title: "t",
          status: 429,
          code: "rate_limited",
          retryable: true,
        }),
        { status: 429, headers: { "Content-Type": "application/problem+json", "Retry-After": h } },
      );
    for (const [header, read] of [
      [" \t4\t ", true],
      ["\u00a04", false], // a no-break space is not white space here
      ["\u000c4", false],
      ["\u00854", false],
    ] as const) {
      const { client, slept } = setup([limited(header), json({})]);
      const result = await client.usage.get().catch((x: unknown) => x);
      expect(result instanceof LevyrailError, JSON.stringify(header)).toBe(!read);
      expect(slept, JSON.stringify(header)).toEqual(read ? [4000] : []);
    }
  });
});
