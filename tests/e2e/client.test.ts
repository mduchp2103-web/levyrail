// The journey's HTTP client against a local server: runs on every `pnpm test`, with no stack.
import { once } from "node:events";
import { type Server, createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { stack, stackFromEnv } from "./client.js";

let server: Server | undefined;

afterEach(async () => {
  const s = server;
  server = undefined;
  if (s === undefined) return;
  s.closeAllConnections();
  await new Promise<void>((resolve) => {
    s.close(() => {
      resolve();
    });
  });
});

async function serve(handler: Parameters<typeof createServer>[1]): Promise<URL> {
  server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return new URL(`http://127.0.0.1:${address.port}`);
}

describe("e2e client", () => {
  it("never follows a redirect: a POST answered 307 reaches the server once and fails", async () => {
    const seen: string[] = [];
    const base = await serve((req, res) => {
      seen.push(`${req.method ?? ""} ${req.url ?? ""}`);
      res.writeHead(307, { Location: "/elsewhere" }).end();
    });
    await expect(
      stack(base).request("/v1/actions", { body: { a: 1 }, idempotencyKey: "k" }),
    ).rejects.toThrow();
    expect(seen).toEqual(["POST /v1/actions"]);
  });

  it("one deadline covers the body: a body that stalls after the headers still ends", async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"status":'); // and nothing more
    });
    const started = Date.now();
    await expect(stack(base).request("/health", { timeoutMs: 300 })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("the deadline holds while garbage collection runs during a stalled body (issue #354)", async () => {
    // undici holds its abort listener weakly: once collected, a fetch signal no longer reaches
    // the body read. Under load (a busy CI machine) collection runs often; here it is forced.
    const gc = (globalThis as { gc?: () => void }).gc;
    if (gc === undefined) throw new Error("run with --expose-gc (vitest.config.ts)");
    const base = await serve((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"status":'); // and nothing more
    });
    const collect = setInterval(gc, 20);
    try {
      const started = Date.now();
      await expect(stack(base).request("/health", { timeoutMs: 300 })).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      clearInterval(collect);
    }
  }, 5_000);

  it("sends the key, the quoted Idempotency-Key and a JSON body; keeps the raw body", async () => {
    let headers: Record<string, string | string[] | undefined> = {};
    let body = "";
    const base = await serve((req, res) => {
      headers = req.headers;
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (body += chunk));
      req.on("end", () => res.writeHead(201).end('{"ok": true}'));
    });
    const reply = await stack(base).request("/v1/x", {
      bearer: "lr_test",
      idempotencyKey: "one",
      body: { n: "1" },
    });
    expect(reply.status).toBe(201);
    expect(reply.text).toBe('{"ok": true}');
    expect(headers.authorization).toBe("Bearer lr_test");
    expect(headers["idempotency-key"]).toBe('"one"');
    expect(body).toBe('{"n":"1"}');
  });

  it("reads the stack from E2E_BASE_URL: unset → null; http only on loopback; no userinfo", () => {
    expect(stackFromEnv({})).toBeNull();
    expect(stackFromEnv({ E2E_BASE_URL: "" })).toBeNull();
    expect(stackFromEnv({ E2E_BASE_URL: "http://127.0.0.1:8080" })?.baseUrl.port).toBe("8080");
    expect(stackFromEnv({ E2E_BASE_URL: "https://staging.example" })).not.toBeNull();
    expect(() => stackFromEnv({ E2E_BASE_URL: "http://staging.example" })).toThrow();
    expect(() => stackFromEnv({ E2E_BASE_URL: "https://u:p@staging.example" })).toThrow();
    expect(() => stackFromEnv({ E2E_BASE_URL: "https://staging.example/?k=v" })).toThrow();
    expect(() => stackFromEnv({ E2E_BASE_URL: "not a url" })).toThrow();
  });
});
