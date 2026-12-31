// ADR-005 §13 item 7: the Worker's entry point on workerd, the runtime of Cloudflare Workers, in front of a
// plain HTTP server. Raw node:http on both sides, so nothing is decoded, followed or added on the way.
// Two tenants / two sites: N/A (it reads no tenant data).
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingHttpHeaders, type RequestListener, createServer, request } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import ts from "typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const HERE = join(import.meta.dirname, "..");
const SECRET = "worker-canary-".padEnd(40, "w");
const VISITOR = "198.51.100.7";
/** The path of the runtime's binary; the package has no types. */
const workerd = (createRequire(import.meta.url)("workerd") as { default: string }).default;
const LARGE = 5 * 1024 * 1024;
const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

interface Config {
  compatibility_date: string;
  main: string;
  routes: { pattern: string; zone_name: string }[];
  [key: string]: unknown;
}
const configText = readFileSync(join(HERE, "wrangler.jsonc"), "utf8");
const config = ts.parseConfigFileTextToJson("wrangler.jsonc", configText).config as Config;

describe("wrangler.jsonc", () => {
  it("has a route for each path that the web rewrites to the API, and no other", () => {
    const blueprint = parse(readFileSync(join(HERE, "../../render.yaml"), "utf8")) as {
      services: { name: string; routes?: { source: string; destination: string }[] }[];
    };
    const rewrites = blueprint.services.find((s) => s.name === "levyrail-web")?.routes ?? [];
    const toApi = rewrites.filter((r) => r.destination.startsWith("https://")).map((r) => r.source);
    expect(toApi).toHaveLength(3);
    expect(config.routes).toEqual(
      toApi.map((path) => ({ pattern: `app.levyrail.com${path}`, zone_name: "levyrail.com" })),
    );
  });

  it("is reached through its routes only and keeps no log", () => {
    expect(config).toMatchObject({
      main: "src/worker.ts",
      workers_dev: false,
      preview_urls: false,
      logpush: false,
      tail_consumers: [],
      observability: {
        enabled: false,
        logs: { enabled: false, invocation_logs: false },
        traces: { enabled: false },
      },
    });
  });

  it("names the two secrets and holds no value", () => {
    expect(config.secrets).toEqual({ required: ["UPSTREAM_ORIGIN", "FORWARD_SECRET"] });
    for (const key of ["vars", "env", "keep_vars"]) expect(config).not.toHaveProperty(key);
    expect(configText).not.toMatch(/onrender\.com/);
  });
});

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}
interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}
const collect = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

let seen: Seen[] = [];
let reply: RequestListener;
const api = createServer((req, res) => {
  void collect(req).then((body) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
    reply(req, res);
  });
});

const dir = mkdtempSync(join(tmpdir(), "forwarder-"));
const running: ChildProcess[] = [];
let printed = "";

/** Starts workerd with the two source files, compiled as they are, and returns its port. */
async function startWorker(bindings: Record<string, string>): Promise<number> {
  for (const name of ["worker", "forwarder"]) {
    const source = readFileSync(join(HERE, `src/${name}.ts`), "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
    });
    writeFileSync(join(dir, `${name}.js`), outputText);
  }
  const text = Object.entries(bindings).map(([n, v]) => `(name = "${n}", text = "${v}")`);
  const file = join(dir, `config-${running.length}.capnp`);
  writeFileSync(
    file,
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "front", worker = (
      modules = [
        (name = "worker.js", esModule = embed "worker.js"),
        (name = "forwarder.js", esModule = embed "forwarder.js")
      ],
      compatibilityDate = "${config.compatibility_date}",
      bindings = [${text.join(", ")}],
      globalOutbound = "loopback"
    )),
    (name = "loopback", network = (allow = ["private"]))
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "front")]
);
`,
  );
  const child = spawn(workerd, ["serve", file, "--control-fd=3"], {
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  running.push(child);
  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (chunk: Buffer) => (printed += chunk.toString()));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      reject(new Error(`workerd ended with ${String(code)}: ${printed}`));
    });
    let control = "";
    (child.stdio[3] as Readable).on("data", (chunk: Buffer) => {
      control += chunk.toString();
      const port = /"event":"listen".*"port":(\d+)/.exec(control)?.[1];
      if (port !== undefined) resolve(Number(port));
    });
  });
}

let front = 0;
let apiPort = 0;
beforeAll(async () => {
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  apiPort = (api.address() as AddressInfo).port;
  front = await startWorker({
    UPSTREAM_ORIGIN: `http://127.0.0.1:${apiPort}`,
    FORWARD_SECRET: SECRET,
  });
});
afterAll(() => {
  for (const child of running) child.kill();
  api.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  seen = [];
  reply = (_req, res) => res.end("ok");
});

const call = (
  method: string,
  path: string,
  headers: Record<string, string | string[]> = {},
  body?: Buffer,
  port = front,
): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: { "CF-Connecting-IP": VISITOR, ...headers },
      },
      (res) => {
        collect(res).then((b) => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b });
        }, reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
const only = (): Seen => {
  expect(seen).toHaveLength(1);
  return seen[0] as Seen;
};

describe("the Worker on workerd", () => {
  it("names the visitor with the secret, and asks past every cache", async () => {
    reply = (_req, res) => res.writeHead(200, { "Cache-Control": "public, max-age=600" }).end("ok");
    for (let i = 0; i < 2; i += 1) expect((await call("GET", "/v1/me?x=1")).status).toBe(200);
    expect(seen).toHaveLength(2);
    for (const { method, url, headers } of seen) {
      expect([method, url]).toEqual(["GET", "/v1/me?x=1"]);
      expect(headers["x-levyrail-forwarder"]).toBe(SECRET);
      expect(headers["x-levyrail-client-address"]).toBe(VISITOR);
      expect(headers["cf-connecting-ip"]).toBeUndefined();
      expect(headers["cache-control"]).toBe("no-cache"); // what `no-store` sends on this runtime
    }
  });

  it("a gzip answer comes through byte for byte", async () => {
    const packed = gzipSync(JSON.stringify({ text: "é".repeat(5000) }));
    reply = (_req, res) =>
      res.writeHead(200, { "Content-Encoding": "gzip", Vary: "Accept-Encoding" }).end(packed);
    const r = await call("GET", "/public/receipts/r1", { "Accept-Encoding": "gzip" });
    expect(only().headers["accept-encoding"]).toContain("gzip");
    expect(r.headers["content-encoding"]).toBe("gzip");
    expect(r.headers.vary).toBe("Accept-Encoding");
    expect(r.body.equals(packed)).toBe(true);
  });

  it("a conditional request gets its 304, with the ETag and no body", async () => {
    reply = (req, res) =>
      res.writeHead(req.headers["if-none-match"] === '"v1"' ? 304 : 200, { ETag: '"v1"' }).end();
    const path = "/.well-known/levyrail-receipt-keys.json";
    const r = await call("GET", path, { "If-None-Match": '"v1"' });
    expect(only().url).toBe(path);
    expect([r.status, r.headers.etag, r.body.length]).toEqual([304, '"v1"', 0]);
  });

  it("HEAD stays HEAD and keeps the length of the answer", async () => {
    reply = (_req, res) => res.writeHead(200, { "Content-Length": "1234" }).end();
    const r = await call("HEAD", "/v1/me");
    expect(only().method).toBe("HEAD");
    expect([r.status, r.headers["content-length"], r.body.length]).toEqual([200, "1234", 0]);
  });

  it("a 302 goes back to the browser, not followed, with each cookie on its own", async () => {
    const cookies = ["a=1; Expires=Wed, 30 Dec 2026 00:00:00 GMT; HttpOnly", "b=2; Secure"];
    const location = `http://127.0.0.1:${apiPort}/v1/next`;
    reply = (_req, res) => res.writeHead(302, { Location: location, "Set-Cookie": cookies }).end();
    const r = await call("GET", "/v1/auth/oauth/x/callback");
    expect(only().url).toBe("/v1/auth/oauth/x/callback");
    expect([r.status, r.headers.location]).toEqual([302, location]);
    expect(r.headers["set-cookie"]).toEqual(cookies);
  });

  it("a large body goes through whole in both directions", async () => {
    const up = randomBytes(LARGE);
    const down = randomBytes(LARGE);
    reply = (_req, res) => res.end(down);
    const r = await call("POST", "/v1/actions", { "Content-Length": String(LARGE) }, up);
    expect(only().headers["content-length"]).toBe(String(LARGE));
    expect(sha256(only().body)).toBe(sha256(up));
    expect(sha256(r.body)).toBe(sha256(down));
  });

  it.each(["TRACE", "PURGE"])("%s is 405 and does not reach the API", async (method) => {
    const r = await call(method, "/v1/me");
    expect([r.status, r.headers.allow?.split(", ").length]).toEqual([405, 7]);
    expect(seen).toHaveLength(0);
  });

  it("no address, or two, is 503 and does not reach the API", async () => {
    const two = [VISITOR, "203.0.113.9"];
    expect((await call("GET", "/v1/me", { "CF-Connecting-IP": two })).status).toBe(503);
    expect((await call("GET", "/v1/me", { "CF-Connecting-IP": "" })).status).toBe(503);
    expect(seen).toHaveLength(0);
  });

  it("without its two secrets it is 503, and an API that is away is 502", async () => {
    const unset = await startWorker({});
    expect((await call("GET", "/v1/me", {}, undefined, unset)).status).toBe(503);
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const { port } = closed.address() as AddressInfo;
    await new Promise((done) => closed.close(done));
    const away = await startWorker({
      UPSTREAM_ORIGIN: `http://127.0.0.1:${port}`,
      FORWARD_SECRET: SECRET,
    });
    expect((await call("GET", "/v1/me", {}, undefined, away)).status).toBe(502);
    expect(seen).toHaveLength(0);
  });

  it("the Worker's own code prints nothing: no address and no secret in the output", () => {
    expect(printed).not.toMatch(/canary|198\.51|203\.0\.113/);
  });
});
