// LEVYRAIL_MCP_VERIFY on the real processes (review of the branch, findings 1 and 2): the stdio
// entry wires the mode (off hides the two tools from a mock that serves them), and both entries
// stop with exit 2 on any other value, naming the variable and repeating no value.
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mockKey } from "../../../tests/contract/mock/server.js";

const PKG = fileURLToPath(new URL("..", import.meta.url));
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const AGENT = mockKey("agent", 1);
const PATH = process.env.PATH ?? "";

let mockProcess: ChildProcess;
let mockUrl: string;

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
}, 30_000);
afterAll(() => {
  mockProcess.kill("SIGTERM");
});

const toolsOverStdio = async (
  mode: string,
  more: Record<string, string> = {},
): Promise<string[]> => {
  const transport = new StdioClientTransport({
    command: "pnpm",
    args: ["exec", "tsx", "src/main.ts"],
    cwd: PKG,
    env: {
      PATH,
      LEVYRAIL_API_URL: mockUrl,
      LEVYRAIL_API_KEY: AGENT,
      LEVYRAIL_MCP_VERIFY: mode,
      ...more,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "verify-mode-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    return (await client.listTools()).tools.map((t) => t.name);
  } finally {
    await client.close();
  }
};

const exitOf = (entry: string, env: Record<string, string>) =>
  new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const p = spawn("pnpm", ["exec", "tsx", entry], {
      cwd: PKG,
      env: { PATH, ...env },
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    p.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    p.on("exit", (code) => {
      resolve({ code, stderr });
    });
  });

describe("LEVYRAIL_MCP_VERIFY on the processes", () => {
  it("over stdio, off hides the two tools from an API that serves them; auto shows them", async () => {
    const off = await toolsOverStdio("off");
    expect(off).not.toContain("verify");
    expect(off).not.toContain("get_verification");
    expect(off).toContain("propose_action");
    expect(await toolsOverStdio("")).toEqual(
      expect.arrayContaining(["verify", "get_verification"]),
    );
  }, 60_000);

  it.each([
    ["src/main.ts", { LEVYRAIL_API_URL: "https://api.levyrail.com", LEVYRAIL_API_KEY: AGENT }],
    ["src/http-main.ts", { LEVYRAIL_API_URL: "https://api.levyrail.com" }],
  ] as const)(
    "%s stops with exit 2 on any other value, naming the variable only",
    async (entry, env) => {
      for (const bad of ["maybe-x7", "ON", " on"]) {
        const { code, stderr } = await exitOf(entry, { ...env, LEVYRAIL_MCP_VERIFY: bad });
        expect(code).toBe(2);
        expect(stderr).toContain("LEVYRAIL_MCP_VERIFY");
        expect(stderr).not.toContain("maybe-x7");
        expect(stderr).not.toContain(AGENT);
      }
    },
    60_000,
  );
});

// ADR-038 §8 A1 (proposed): the stdio entry wires LEVYRAIL_MCP_PUBLIC_CHECK into the server
describe("LEVYRAIL_MCP_PUBLIC_CHECK on the stdio process", () => {
  it("offers check_public_page only with on", async () => {
    expect(await toolsOverStdio("off")).not.toContain("check_public_page");
    expect(await toolsOverStdio("off", { LEVYRAIL_MCP_PUBLIC_CHECK: "ON" })).not.toContain(
      "check_public_page",
    );
    expect(await toolsOverStdio("off", { LEVYRAIL_MCP_PUBLIC_CHECK: "on" })).toContain(
      "check_public_page",
    );
  }, 60_000);
});
