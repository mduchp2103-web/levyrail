// The HTTP process and an error of its own server: before it listens the process ends with one line, and
// afterwards (an accept with no file descriptor left) it says so and keeps answering.
import { type ChildProcess, spawn } from "node:child_process";
import { type AddressInfo, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const PKG = fileURLToPath(new URL("..", import.meta.url));
let child: ChildProcess | undefined;
afterEach(() => {
  child?.kill("SIGKILL");
});

/** The process on `port`: what it wrote so far, and its exit code once it ended. */
function start(port: number, nodeOptions = "") {
  const run = spawn(process.execPath, ["--import", "tsx", "src/http-main.ts"], {
    cwd: PKG,
    env: {
      PATH: process.env.PATH ?? "",
      LEVYRAIL_API_URL: "http://127.0.0.1:9",
      PORT: String(port),
      NODE_OPTIONS: nodeOptions,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child = run;
  let text = "";
  run.stderr.on("data", (d: Buffer) => (text += d.toString()));
  return {
    text: () => text,
    ended: new Promise<number | null>((r) => run.once("exit", r)),
    said: async (line: string) => {
      while (!text.includes(line) && run.exitCode === null)
        await new Promise((r) => setTimeout(r, 20));
      expect(text).toContain(line);
    },
  };
}

it("a port that is taken: one line and exit code 1, no stack", async () => {
  const other = createServer();
  await new Promise<void>((r) => other.listen(0, r));
  const p = start((other.address() as AddressInfo).port);
  expect(await p.ended).toBe(1);
  expect(p.text()).toBe("levyrail-mcp-http: server error (EADDRINUSE)\n");
  other.close();
}, 30_000);

it("an accept that fails later is said, and the next calls are answered", async () => {
  const free = createServer();
  await new Promise<void>((r) => free.listen(0, r));
  const { port } = free.address() as AddressInfo;
  await new Promise((r) => free.close(r));
  // The server's own error, as Node raises it, a moment after it listens.
  const fail =
    'import http from "node:http"; const l = http.Server.prototype.listen;' +
    "http.Server.prototype.listen = function (...a) { this.once('listening', () => setTimeout(() =>" +
    "this.emit('error', Object.assign(new Error('accept EMFILE'), { code: 'EMFILE' })), 50)); return l.apply(this, a); };";
  const p = start(port, `--import=data:text/javascript,${encodeURIComponent(fail)}`);
  await p.said("levyrail-mcp-http: server error (EMFILE)");
  for (const [path, status] of [
    ["/healthz", 200],
    ["/other", 404],
    ["/mcp", 405],
  ] as const) {
    const res = await fetch(`http://127.0.0.1:${String(port)}${path}`);
    // The type is what the answer says, for a browser too.
    expect([res.status, res.headers.get("x-content-type-options")]).toEqual([status, "nosniff"]);
  }
}, 30_000);
