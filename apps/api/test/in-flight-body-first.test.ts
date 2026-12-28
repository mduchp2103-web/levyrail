// ADR-005 §16 point 6 (review of #2631 by C14): a request with a body is received before it takes a
// slot, so slow senders cannot close the API. Bounded: 512 KiB, 2 s, and a gate on the reads that
// wait. No database, no tenant data: the check reads no credential (two tenants: not applicable).
import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import type { ApiDeps } from "../src/deps.js";

let dbCalls = 0;
const hanging: unknown = new Proxy(function hang() {}, {
  get: (_t, prop) => {
    if (prop === "then") return () => undefined;
    dbCalls += 1;
    return hanging;
  },
  apply: () => {
    dbCalls += 1;
    return hanging;
  },
});
const KEY = `Bearer lr_test_aaaaaaaa_${"a".repeat(43)}`;
const app = (extra: Record<string, unknown> = {}) =>
  createApp({
    db: hanging,
    apiKey: { pepper: "p".repeat(32) },
    logger: { error: () => undefined },
    timeoutMs: 1_500,
    maxInFlight: 2,
    bodyDeadlineMs: 300,
    chat: { codeKey: new Uint8Array(32).fill(5) },
    slack: { signingSecret: "8f742231b10e8888abcd99yyyzzz85a5" },
    ...extra,
  } as unknown as ApiDeps);
const stalled = (announced: number) => {
  const body = new ReadableStream<Uint8Array>(
    {
      start(c) {
        c.enqueue(new Uint8Array([123])); // one byte, then nothing
      },
      pull: () => new Promise(() => undefined),
    },
    { highWaterMark: 0 },
  );
  return { body, announced };
};
const slowPost = (a: ReturnType<typeof app>, announced = 200, path = "/internal/chat/slack") => {
  const s = stalled(announced);
  return a.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": String(announced) },
    body: s.body,
    duplex: "half",
  } as RequestInit);
};
const usage = (a: ReturnType<typeof app>) =>
  a.request("/v1/usage", { headers: { Authorization: KEY } });
const busy = async (r: Response) =>
  r.status === 503 &&
  ((await r.clone().json()) as { detail?: string }).detail === "the service is busy, try again";
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a request that is still being sent holds no slot (ADR-005 §16 point 6)", () => {
  it("with the ceiling at 2, two unfinished bodies do not stop a third request", async () => {
    const a = app();
    const slow = [slowPost(a), slowPost(a)];
    await tick(50);
    const before = dbCalls;
    const third = usage(a); // reaches the database (hangs there until its budget), not refused for load
    await tick(100);
    expect(dbCalls).toBeGreaterThan(before);
    const fourth = usage(a);
    await tick(50);
    const fifth = await usage(a); // both slots now hold a request that reached the database
    expect(await busy(fifth)).toBe(true);
    await Promise.all([...slow, third, fourth]);
  });

  it("a body that does not arrive in time is answered 400 and never reaches a route", async () => {
    const a = app();
    const before = dbCalls;
    const started = Date.now();
    const r = await slowPost(a);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { detail?: string }).detail).toBe(
      "the body did not arrive in time",
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(Date.now() - started).toBeLessThan(1_200);
    expect(dbCalls).toBe(before);
  });

  it("a body over 512 KiB is answered 400 without reading it all", async () => {
    const a = app();
    const big = new Uint8Array(512 * 1024 + 1).fill(97);
    const r = await a.request("/internal/chat/slack", { method: "POST", body: big });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { detail?: string }).detail).toBe("body too large");
  });

  it("the bytes a route reads are the bytes the client sent", async () => {
    const { Hono } = await import("hono");
    const { inFlightLimit } = await import("../src/in-flight-limit.js");
    const h = new Hono();
    h.use("*", inFlightLimit({ max: 5, bodyDeadlineMs: 500 }));
    h.post("/echo", async (c) => c.text(await c.req.text()));
    const payload = JSON.stringify({ a: "é€😀", n: [1, 2, 3] });
    const r = await h.request("/echo", { method: "POST", body: payload });
    expect(await r.text()).toBe(payload);
    const empty = await h.request("/echo", { method: "POST" });
    expect(await empty.text()).toBe("");
  });

  it("reads that wait are gated: a full gate ends the oldest read at once (400)", async () => {
    const { Hono } = await import("hono");
    const { inFlightLimit } = await import("../src/in-flight-limit.js");
    const h = new Hono();
    h.use(
      "*",
      inFlightLimit({ max: 50, bodyDeadlineMs: 1_500, waitingReads: { small: 2, large: 1 } }),
    );
    h.post("/x", (c) => c.text("ok"));
    const post = (announced: number) => {
      const s = stalled(announced);
      return h.request("/x", {
        method: "POST",
        headers: { "Content-Length": String(announced) },
        body: s.body,
        duplex: "half",
      } as RequestInit);
    };
    const [a, b] = [post(100), post(100)];
    await tick(30);
    const c3 = post(100); // the gate of 2 is full: `a`, the oldest, is ended now
    const first = await Promise.race([a, tick(300).then(() => "pending" as const)]);
    expect(first).not.toBe("pending");
    expect((first as Response).status).toBe(400);
    const l1 = post(100_000);
    await tick(30);
    const l2 = post(100_000); // the large gate of 1: `l1` is ended now
    const second = await Promise.race([l1, tick(300).then(() => "pending" as const)]);
    expect((second as Response).status).toBe(400);
    for (const r of [b, c3, l2]) expect((await r).status).toBe(400); // their own deadline
  });
});

describe("review of #2631: unannounced bodies, abort, announced size", () => {
  it("a body without Content-Length takes the large gate", async () => {
    const { Hono } = await import("hono");
    const { inFlightLimit } = await import("../src/in-flight-limit.js");
    const h = new Hono();
    h.use(
      "*",
      inFlightLimit({ max: 50, bodyDeadlineMs: 1_500, waitingReads: { small: 5, large: 1 } }),
    );
    h.post("/x", (c) => c.text("ok"));
    const chunked = () =>
      h.request("/x", { method: "POST", body: stalled(0).body, duplex: "half" } as RequestInit);
    const first = chunked();
    await tick(30);
    const second = chunked(); // the large gate of 1 is full: the first is ended now
    const done = await Promise.race([first, tick(300).then(() => "pending" as const)]);
    expect((done as Response).status).toBe(400);
    expect((await second).status).toBe(400);
  });

  it("the client's abort signal still reaches the route", async () => {
    const { Hono } = await import("hono");
    const { inFlightLimit } = await import("../src/in-flight-limit.js");
    const h = new Hono();
    h.use("*", inFlightLimit({ max: 5, bodyDeadlineMs: 400 }));
    let seen: AbortSignal | undefined;
    h.post("/x", (c) => {
      seen = c.req.raw.signal;
      return c.text("ok");
    });
    const ac = new AbortController();
    await h.request("/x", { method: "POST", body: "{}", signal: ac.signal });
    ac.abort();
    expect(seen?.aborted).toBe(true);
  });

  it("an announced length over 512 KiB is refused without reading the body", async () => {
    const { Hono } = await import("hono");
    const { inFlightLimit } = await import("../src/in-flight-limit.js");
    const h = new Hono();
    h.use("*", inFlightLimit({ max: 5, bodyDeadlineMs: 400 }));
    h.post("/x", (c) => c.text("ok"));
    let pulled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled = true;
          return new Promise(() => undefined);
        },
      },
      { highWaterMark: 0 },
    );
    const started = Date.now();
    const r = await h.request("/x", {
      method: "POST",
      headers: { "Content-Length": String(512 * 1024 + 1) },
      body,
      duplex: "half",
    } as RequestInit);
    expect(r.status).toBe(400);
    expect(pulled).toBe(false);
    expect(Date.now() - started).toBeLessThan(300);
  });
});

describe("C14's second review of #2631: the small gate, and one-byte pieces over a real socket", () => {
  it("a full small gate ends the OLDEST waiting read and takes the new request", async () => {
    const { Hono } = await import("hono");
    const { inFlightLimit } = await import("../src/in-flight-limit.js");
    const h = new Hono();
    h.use(
      "*",
      inFlightLimit({ max: 50, bodyDeadlineMs: 2_000, waitingReads: { small: 2, large: 1 } }),
    );
    h.post("/x", (c) => c.text("ok"));
    const stalledPost = () => {
      const s = stalled(100);
      return h.request("/x", {
        method: "POST",
        headers: { "Content-Length": "100" },
        body: s.body,
        duplex: "half",
      } as RequestInit);
    };
    const oldest = stalledPost();
    await tick(10);
    const second = stalledPost();
    await tick(10);
    const honest = await h.request("/x", {
      method: "POST",
      headers: { "Content-Length": "2" },
      body: "{}",
    }); // a full, small body
    expect(honest.status).toBe(200);
    expect((await oldest).status).toBe(400); // the oldest waiting read was ended
    const secondDone = await Promise.race([second, tick(100).then(() => "pending" as const)]);
    expect(secondDone).toBe("pending"); // the newer one still waits
    await second;
  });

  it("over a real socket, a chunked body of one-byte pieces is cut after a bounded number of pieces and the connection is closed", async () => {
    const { serve } = await import("@hono/node-server");
    const net = await import("node:net");
    const { Hono } = await import("hono");
    const { inFlightLimit } = await import("../src/in-flight-limit.js");
    const h = new Hono();
    h.use("*", inFlightLimit({ max: 50, bodyDeadlineMs: 5_000 }));
    h.post("/x", (c) => c.text("ok"));
    const server = serve({ fetch: h.fetch, port: 0 });
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as { port: number }).port;
    const sock = net.connect(port, "127.0.0.1");
    await new Promise((r) => sock.once("connect", r));
    sock.write("POST /x HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n");
    let sent = 0;
    const state = { closed: false };
    sock.on("close", () => {
      state.closed = true;
    });
    sock.on("error", () => undefined);
    const deadline = Date.now() + 4_000;
    while (!state.closed && Date.now() < deadline && sent < 20_000) {
      if (!sock.write("1\r\na\r\n"))
        await new Promise((r) => {
          sock.once("drain", r);
          sock.once("close", r);
        });
      sent += 1;
      if (sent % 200 === 0) await tick(1);
    }
    expect(state.closed).toBe(true);
    expect(sent).toBeLessThan(4_000); // 2,048 pieces, with some in flight
    sock.destroy();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections();
    server.close();
  }, 15_000);
});
