// F7-2: a body is read before any key is checked, so what a caller can make this process hold is
// bounded: how long a body may take, how much one address may have in the process at once, and how
// much all of them may. Two tenants, several addresses; the real process over raw sockets last.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { Agent, request as httpRequest } from "node:http";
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
  SMALL_BODY_BYTES,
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
/** A body that sends `bytes` and then stays open until `end` (or fails with `fail`). `read`: taken in. */
function stalled(bytes: number) {
  let c!: ReadableStreamDefaultController<Uint8Array>;
  let taken!: () => void;
  const read = new Promise<void>((resolve) => (taken = resolve));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      c = controller;
      if (bytes > 0) controller.enqueue(new Uint8Array(bytes).fill(0x20));
    },
    // asked for more only once the first bytes were read
    pull: () => {
      taken();
    },
  });
  return {
    stream,
    read,
    end: () => {
      c.close();
    },
    fail: () => {
      c.error(new Error("gone"));
    },
  };
}
const SMALL = SMALL_BODY_BYTES;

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
  const large = () => " ".repeat(MAX_BODY_BYTES);
  type Handle = ReturnType<typeof handler>;
  /** `n` stalled bodies of `bytes`, each from `addressOf(i)`, all read. */
  async function flood(handle: Handle, n: number, bytes: number, addressOf: (i: number) => string) {
    const open = Array.from({ length: n }, () => stalled(bytes));
    const held = open.map((b, i) =>
      handle(request(junk(i), b.stream), { remoteAddress: addressOf(i) }),
    );
    await Promise.all(open.map((b) => b.read));
    return { open, held };
  }

  it("one address holds its share; its small calls and another address are served; all is given back", async () => {
    const handle = handler();
    const at = { remoteAddress: "203.0.113.1" };
    const { open, held } = await flood(
      handle,
      MAX_ADDRESS_BODY_BYTES / MIB,
      MIB,
      () => "203.0.113.1",
    );
    const over = await handle(request(KEY_A, large()), at);
    expect(over.status).toBe(503);
    expect(over.headers.get("retry-after")).toBe("1");
    expect(over.headers.get("connection")).toBe("close");
    expect(await over.json()).toEqual({ error: "too_many_bodies" });
    expect((await handle(request(KEY_A, PING), at)).status).toBe(200);
    // tenant B, from its own address, does not notice
    const b = await handle(request(KEY_B, large()), { remoteAddress: "203.0.113.2" });
    expect(b.status).toBe(400); // read whole; it is no JSON

    // what ended, whichever way, is given back
    for (const [i, one] of open.entries()) {
      if (i % 2 === 0) one.end();
      else one.fail();
    }
    await Promise.allSettled(held);
    expect((await handle(request(KEY_A, large()), at)).status).toBe(400);
  });

  it("small bodies of one client end too, an IPv6 one counted by its /64", async () => {
    const handle = handler();
    const n = (MAX_ADDRESS_BODY_BYTES * 1.5) / SMALL;
    const { open, held } = await flood(
      handle,
      n,
      SMALL,
      (i) => `2001:db8:1:2::${(i + 1).toString(16)}`,
    );
    const over = await handle(request(KEY_A, PING), { remoteAddress: "2001:db8:1:2::ffff" });
    expect(over.status).toBe(503);
    expect((await handle(request(KEY_B, PING), { remoteAddress: "2001:db8:1:3::1" })).status).toBe(
      200,
    );
    for (const b of open) b.end();
    await Promise.all(held);
  });

  it.each([
    ["large", MIB, 1],
    ["small", SMALL, 1.5],
  ] as const)(
    "%s bodies from many addresses hold the total and no more",
    async (_name, bytes, room) => {
      const handle = handler();
      const perAddress = MAX_ADDRESS_BODY_BYTES / bytes;
      const { open, held } = await flood(
        handle,
        (MAX_HELD_BODY_BYTES * room) / bytes,
        bytes,
        (i) => `198.51.100.${String(Math.floor(i / perAddress))}`,
      );
      const fresh = { remoteAddress: "203.0.113.7" };
      expect((await handle(request(KEY_A, large()), fresh)).status).toBe(503);
      // after large bodies an ordinary call still gets in; small ones filled that room too
      const ping = room === 1 ? 200 : 503;
      expect((await handle(request(KEY_A, PING), fresh)).status).toBe(ping);
      expect((await handle(request(KEY_B, PING), fresh)).status).toBe(ping);
      for (const b of open) b.end();
      await Promise.all(held);
      expect((await handle(request(KEY_A, large()), fresh)).status).toBe(400);
    },
  );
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

  it("a refused body is read away: the answer arrives, and the kept connection serves the next call", async () => {
    // one connection for all calls, as a client's pool keeps it; the second of each pair is an ordinary call
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const send = (key: string | null, bytes: number, declared = true) =>
      new Promise<number | string>((resolve) => {
        const r = httpRequest(
          {
            port,
            host: "127.0.0.1",
            path: "/mcp",
            method: "POST",
            agent,
            headers: {
              "content-type": "application/json",
              ...(declared ? { "content-length": bytes } : { "transfer-encoding": "chunked" }),
              ...(key === null ? {} : { authorization: `Bearer ${key}` }),
            },
          },
          (answer) => {
            answer.resume();
            answer.on("end", () => {
              resolve(answer.statusCode ?? 0);
            });
          },
        );
        r.on("error", (e: NodeJS.ErrnoException) => {
          resolve(e.code ?? "error");
        });
        r.end(bytes === PING.length ? PING : " ".repeat(bytes));
      });
    const got: (number | string)[] = [];
    for (let i = 0; i < 4; i++) {
      got.push(await send(KEY_A, MAX_BODY_BYTES + 100_000), await send(KEY_B, PING.length));
      got.push(await send(null, 900_000), await send(KEY_B, PING.length));
      got.push(await send(KEY_A, 3_000_000, false), await send(KEY_B, PING.length));
    }
    agent.destroy();
    expect(got).toEqual(Array.from({ length: 4 }, () => [413, 200, 401, 200, 413, 200]).flat());
  }, 40_000);

  it("no more than a fixed amount of a refused body is read away", async () => {
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => undefined); // the reset at the end is expected
    const closed = new Promise<void>((resolve) =>
      socket.on("close", () => {
        resolve();
      }),
    );
    let answer = "";
    socket.on("data", (d: Buffer) => (answer += d.toString("latin1")));
    socket.write("POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Length: 1000000000\r\n\r\n");
    const piece = Buffer.alloc(65_536, 32);
    const began = Date.now();
    const feed = setInterval(() => {
      while (!socket.destroyed && socket.writableLength < 1_000_000) socket.write(piece);
    }, 5);
    await closed;
    clearInterval(feed);
    expect(answer).toMatch(/^HTTP\/1\.1 401 /);
    expect(Date.now() - began).toBeLessThan(8_000); // by its size, long before the 15 s of a request
    expect(socket.bytesWritten).toBeLessThan(40_000_000);
  }, 30_000);

  it("a refused body in very small pieces is ended by their number, long before its size", async () => {
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => undefined); // the reset at the end is expected
    const closed = new Promise<string>((resolve) =>
      socket.on("close", () => {
        resolve("closed");
      }),
    );
    let answer = "";
    socket.on("data", (d: Buffer) => (answer += d.toString("latin1")));
    socket.write("POST /mcp HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n");
    // 4,000 pieces of one byte, then silence: only the count of pieces can end it this early
    socket.write("1\r\n \r\n".repeat(4_000));
    const left = new Promise<string>((resolve) => setTimeout(resolve, 5_000, "open"));
    expect(await Promise.race([closed, left])).toBe("closed");
    socket.destroy();
    expect(answer).toMatch(/^HTTP\/1\.1 401 /);
  }, 20_000);

  /** The most memory, in MiB, that any process of the entry has had so far (Linux's `VmHWM`). */
  const peak = () => {
    const field = (pid: number, name: string) =>
      Number(
        new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(
          readFileSync(`/proc/${String(pid)}/status`, "utf8"),
        )?.[1] ?? 0,
      );
    const tree = [entry.pid ?? 0];
    const all = readdirSync("/proc")
      .filter((p) => /^\d+$/.test(p))
      .map(Number);
    for (const parent of tree)
      for (const pid of all)
        try {
          if (field(pid, "PPid") === parent) tree.push(pid);
        } catch {
          // it ended in between
        }
    return Math.max(...tree.map((pid) => field(pid, "VmHWM"))) / 1024;
  };

  it.skipIf(!existsSync("/proc/self/status"))(
    "a body cut into pieces of one byte costs its bytes, not something for each piece",
    async () => {
      const before = peak();
      const head = post(junk(1), 0).replace("Content-Length: 0", "Transfer-Encoding: chunked");
      const s = await open(head, Buffer.from("1\r\n \r\n".repeat(900_000)));
      expect((await s.closed).text).toMatch(/^HTTP\/1\.1 408/);
      expect(peak() - before).toBeLessThan(150);
    },
    40_000,
  );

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
