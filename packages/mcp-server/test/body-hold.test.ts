// F7-2: a body is read before any key is checked, so what a caller can make this process hold is
// bounded: how long a body may take, how much one address may have in the process at once, and how
// much all of them may. Two tenants, several addresses; the real process over raw sockets last.
import { spawn, type ChildProcess } from "node:child_process";
import { type Socket, connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import {
  BODY_TIMEOUT_MS,
  DEFAULT_RATE,
  MAX_ADDRESS_BODY_BYTES,
  MAX_BODY_BYTES,
  MAX_HELD_BODY_BYTES,
  createHttpHandler,
} from "../src/index.js";

const KEY_A = mockKey("agent", 1);
const KEY_B = mockKey("agent", 2);
const MIB = 1_048_576;
const PING = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const junk = (i: number) => `lr_live_junk${String(i).padStart(6, "0")}`;

let mock: MockLevyrail;
let baseUrl: string;
beforeEach(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
});
afterEach(async () => {
  await mock.stop();
});

const handler = (bodyTimeoutMs?: number) =>
  createHttpHandler(
    { baseUrl, allowedOrigins: [], port: 0 },
    {
      rate: { ...DEFAULT_RATE, perKey: 10_000, perIp: 10_000 },
      ...(bodyTimeoutMs === undefined ? {} : { bodyTimeoutMs }),
    },
  );
const request = (key: string, body: BodyInit) =>
  new Request("http://levyrail.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body,
    duplex: "half",
  } as RequestInit);
/** A body that sends `bytes` and then stays open until `end` (or fails with `fail`). */
function stalled(bytes: number) {
  let c!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      c = controller;
      if (bytes > 0) controller.enqueue(new Uint8Array(bytes).fill(0x20));
    },
  });
  return {
    stream,
    end: () => {
      c.close();
    },
    fail: () => {
      c.error(new Error("gone"));
    },
  };
}
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("a body that does not end", () => {
  it("is refused after the time a body may take, for both tenants, with nothing forwarded", async () => {
    const handle = handler(100);
    for (const key of [KEY_A, KEY_B]) {
      const r = await handle(request(key, stalled(1000).stream), { remoteAddress: "203.0.113.1" });
      expect(r.status).toBe(408);
      expect(r.headers.get("connection")).toBe("close");
      expect(await r.json()).toEqual({ error: "body_timeout" });
    }
    expect(BODY_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });

  it("is refused also when it keeps dripping: the time is for the whole body", async () => {
    const handle = handler(200);
    let timer: ReturnType<typeof setInterval> | undefined;
    const drip = new ReadableStream<Uint8Array>({
      start(c) {
        timer = setInterval(() => {
          try {
            c.enqueue(new Uint8Array([0x20]));
          } catch {
            clearInterval(timer);
          }
        }, 20);
      },
    });
    const r = await handle(request(KEY_A, drip), { remoteAddress: "203.0.113.1" });
    clearInterval(timer);
    expect(r.status).toBe(408);
  });
});

describe("the bodies held at once", () => {
  it("one address holds its share and no more; another address and its own later calls are served", async () => {
    const handle = handler();
    const at = { remoteAddress: "203.0.113.1" };
    const share = MAX_ADDRESS_BODY_BYTES / MIB;
    const open = Array.from({ length: share }, () => stalled(MIB));
    const held = open.map((b, i) => handle(request(junk(i), b.stream), at));
    await settle();

    const over = await handle(request(KEY_A, PING), at);
    expect(over.status).toBe(503);
    expect(over.headers.get("retry-after")).toBe("1");
    expect(await over.json()).toEqual({ error: "too_many_bodies" });
    // tenant B, from its own address, does not notice
    expect((await handle(request(KEY_B, PING), { remoteAddress: "203.0.113.2" })).status).toBe(200);

    // what ended, whichever way, is given back
    for (const [i, b] of open.entries())
      if (i % 2 === 0) b.end();
      else b.fail();
    await Promise.allSettled(held);
    expect((await handle(request(KEY_A, PING), at)).status).toBe(200);
  });

  it("an IPv6 client has one share for its /64", async () => {
    const handle = handler();
    const open = Array.from({ length: MAX_ADDRESS_BODY_BYTES / MIB }, () => stalled(MIB));
    const held = open.map((b, i) =>
      handle(request(junk(i), b.stream), { remoteAddress: `2001:db8:1:2::${String(i + 1)}` }),
    );
    await settle();
    const over = await handle(request(KEY_A, PING), { remoteAddress: "2001:db8:1:2::ffff" });
    expect(over.status).toBe(503);
    for (const b of open) b.end();
    await Promise.all(held);
  });

  it("many addresses together hold the total and no more, and an ordinary call still gets in", async () => {
    const handle = handler();
    const n = MAX_HELD_BODY_BYTES / MIB;
    const perAddress = MAX_ADDRESS_BODY_BYTES / MIB;
    const open = Array.from({ length: n }, () => stalled(MIB));
    const held = open.map((b, i) =>
      handle(request(junk(i), b.stream), {
        remoteAddress: `198.51.100.${String(Math.floor(i / perAddress))}`,
      }),
    );
    await settle();
    const fresh = { remoteAddress: "203.0.113.7" };
    const large = await handle(request(KEY_A, " ".repeat(MAX_BODY_BYTES)), fresh);
    expect(large.status).toBe(503);
    expect((await handle(request(KEY_A, PING), fresh)).status).toBe(200);
    expect((await handle(request(KEY_B, PING), fresh)).status).toBe(200);
    for (const b of open) b.end();
    await Promise.all(held);
    // all of it is free again: the same large body is read (and is no JSON)
    expect((await handle(request(KEY_A, " ".repeat(MAX_BODY_BYTES)), fresh)).status).toBe(400);
  });
});

describe("the real process", () => {
  let entry: ChildProcess;
  let port = 0;
  let err = "";
  const PKG = fileURLToPath(new URL("..", import.meta.url));
  beforeAll(async () => {
    port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, () => {
        const a = s.address();
        s.close(() => {
          resolve(typeof a === "object" && a !== null ? a.port : 0);
        });
      });
    });
    entry = spawn("pnpm", ["exec", "tsx", "src/http-main.ts"], {
      cwd: PKG,
      env: {
        PATH: process.env.PATH ?? "",
        LEVYRAIL_API_URL: "http://127.0.0.1:9",
        PORT: String(port),
        LEVYRAIL_MCP_RATE_PER_IP: "10000",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      entry.stderr?.on("data", (d: Buffer) => {
        err += d.toString();
        if (err.includes("listening on")) resolve();
      });
      entry.once("exit", () => {
        reject(new Error(err));
      });
    });
  }, 60_000);
  afterAll(() => {
    entry.kill("SIGTERM");
  });

  const open = (head: string, body?: Buffer) =>
    new Promise<{ socket: Socket; closed: Promise<{ text: string; ms: number }> }>((resolve) => {
      const started = Date.now();
      let text = "";
      const socket = connect(port, "127.0.0.1", () => {
        socket.write(head);
        if (body !== undefined) socket.write(body);
        resolve({ socket, closed });
      });
      socket.on("data", (d: Buffer) => (text += d.toString()));
      socket.on("error", () => undefined);
      const closed = new Promise<{ text: string; ms: number }>((r) => {
        socket.on("close", () => {
          r({ text, ms: Date.now() - started });
        });
      });
    });
  const post = (key: string, length: number) =>
    `POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${key}\r\nContent-Type: application/json\r\nContent-Length: ${String(length)}\r\n\r\n`;

  it("answers 408 and closes a stalled body, and closes headers that never end", async () => {
    const [body, headers] = await Promise.all([
      open(post(KEY_A, MAX_BODY_BYTES), Buffer.alloc(1000, 0x20)),
      open("POST /mcp HTTP/1.1\r\nHost: x\r\nX-Slow: "),
    ]);
    const [b, h] = await Promise.all([body.closed, headers.closed]);
    expect(b.text).toMatch(/^HTTP\/1\.1 408/);
    expect(b.ms).toBeLessThan(15_000);
    expect(h.ms).toBeLessThan(20_000);
    expect((await fetch(`http://127.0.0.1:${String(port)}/healthz`)).status).toBe(200);
  }, 40_000);

  it("600 stalled bodies of junk keys: all but the address's share are refused at once, and the process still answers", async () => {
    const chunk = Buffer.alloc(MIB - 1024, 0x20);
    const all = await Promise.all(
      Array.from({ length: 600 }, (_, i) => open(post(junk(i), MIB), chunk)),
    );
    let refused = 0;
    for (const s of all)
      void s.closed.then((r) => {
        if (/^HTTP\/1\.1 503/.test(r.text)) refused += 1;
      });
    await expect.poll(() => refused, { timeout: 8_000 }).toBeGreaterThanOrEqual(590);
    expect((await fetch(`http://127.0.0.1:${String(port)}/healthz`)).status).toBe(200);
    for (const s of all) s.socket.destroy();
  }, 40_000);
});
