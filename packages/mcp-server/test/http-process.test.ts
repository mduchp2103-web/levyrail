// The real HTTP process (docs/integrations/mcp-server.md, "The HTTP entry"): it starts from the
// environment alone, serves the six tools to a real MCP client over HTTP with the key in a header,
// logs no key, and stops on a bad configuration with exit code 2.
import { spawn, type ChildProcess } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mockKey } from "../../../tests/contract/mock/server.js";

const PKG = fileURLToPath(new URL("..", import.meta.url));
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const AGENT = mockKey("agent", 1);
const PATH = process.env.PATH ?? "";

let mockProcess: ChildProcess;
let mockUrl: string;
let http: ChildProcess;
let httpUrl: string;
let httpErr = "";

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, () => {
      const address = s.address();
      s.close(() => {
        if (typeof address === "object" && address !== null) resolve(address.port);
        else reject(new Error("no port"));
      });
    });
  });

beforeAll(async () => {
  mockProcess = spawn("pnpm", ["exec", "tsx", "tests/contract/mock/cli.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: mockProcess.stdout as NodeJS.ReadableStream });
  mockUrl = await new Promise<string>((resolve, reject) => {
    lines.on("line", (l) => {
      const m = /^listening (\S+)$/.exec(l);
      if (m?.[1] !== undefined) resolve(m[1]);
    });
    mockProcess.once("exit", () => {
      reject(new Error("the mock exited"));
    });
  });
  const port = await freePort();
  http = spawn("pnpm", ["exec", "tsx", "src/http-main.ts"], {
    cwd: PKG,
    env: { PATH, LEVYRAIL_API_URL: mockUrl, PORT: String(port) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  httpUrl = `http://127.0.0.1:${String(port)}`;
  await new Promise<void>((resolve, reject) => {
    (http.stderr as NodeJS.ReadableStream).on("data", (d: Buffer) => {
      httpErr += d.toString();
      if (httpErr.includes("listening on")) resolve();
    });
    http.once("exit", () => {
      reject(new Error(`the entry exited: ${httpErr}`));
    });
  });
}, 60_000);
afterAll(() => {
  http.kill("SIGTERM");
  mockProcess.kill("SIGTERM");
});

describe("the HTTP process", () => {
  it("serves a real MCP client over HTTP with the key in the header", async () => {
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${httpUrl}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${AGENT}` } },
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "check_budget",
      "get_action",
      "get_receipt",
      "get_verification",
      "list_actions",
      "propose_action",
      "report_result",
      "undo_action",
      "verify",
    ]);
    const budget = (await client.callTool({ name: "check_budget", arguments: {} })) as {
      isError?: boolean;
    };
    expect(budget.isError).toBeFalsy();
    await client.close();
  }, 30_000);

  it("answers the health check, and 401 without a key", async () => {
    expect((await fetch(`${httpUrl}/healthz`)).status).toBe(200);
    const r = await fetch(`${httpUrl}/mcp`, { method: "POST", body: "{}" });
    expect(r.status).toBe(401);
  });

  it("survives a request with an invalid Host header (C4's blocking finding), and still answers", async () => {
    const port = Number(new URL(httpUrl).port);
    const raw = (host: string): Promise<string> =>
      new Promise((resolve) => {
        const socket = createConnection(port, "127.0.0.1", () => {
          socket.write(`POST /mcp HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 2\r\n\r\n{}`);
        });
        let answer = "";
        socket.on("data", (d: Buffer) => (answer += d.toString()));
        socket.on("close", () => {
          resolve(answer);
        });
        socket.on("error", () => {
          resolve(answer);
        });
        setTimeout(() => {
          socket.destroy();
        }, 1500);
      });
    for (const host of ["x:99999", "a b", "["]) {
      const answer = await raw(host);
      expect(answer, host).toMatch(/^HTTP\/1\.1 (400|401|500)/);
      expect((await fetch(`${httpUrl}/healthz`)).status, `after ${host}`).toBe(200);
    }
  }, 30_000);

  it("wrote no key to stderr", () => {
    expect(httpErr).not.toContain(AGENT);
  });
});

describe("start-up", () => {
  const startUp = (env: Record<string, string>) =>
    new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const p = spawn("pnpm", ["exec", "tsx", "src/http-main.ts"], {
        cwd: PKG,
        env: { PATH, ...env },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      p.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      p.on("exit", (code) => {
        resolve({ code, stderr });
      });
    });
  it.each([
    {},
    { LEVYRAIL_API_URL: "http://example.com" },
    { LEVYRAIL_API_URL: "https://user:secret-pw@api.example" },
    { LEVYRAIL_API_URL: "https://api.example", PORT: "nope" },
  ])(
    "stops with exit 2 and a message that repeats no value: %j",
    async (env) => {
      const { code, stderr } = await startUp(env);
      expect(code).toBe(2);
      expect(stderr).toContain("levyrail-mcp-http:");
      expect(stderr).not.toContain("secret-pw");
    },
    30_000,
  );
});
