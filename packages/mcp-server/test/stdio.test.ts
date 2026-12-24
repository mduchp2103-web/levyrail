// The real process over stdio against the mock CLI in its own process, and the start-up checks
// (docs/integrations/mcp-server.md, tests 5 and 6).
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
    // (pnpm may print a warning first, e.g. on an older Node than `engines` asks)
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

/** Runs the server with this environment until it exits; what it wrote to stderr. */
function startUp(env: Record<string, string>) {
  return new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const p = spawn("pnpm", ["exec", "tsx", "src/main.ts"], {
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
}

describe("the stdio process", () => {
  it("lists the nine tools and answers check_budget, with no key on stderr", async () => {
    const transport = new StdioClientTransport({
      command: "pnpm",
      args: ["exec", "tsx", "src/main.ts"],
      cwd: PKG,
      env: { PATH, LEVYRAIL_API_URL: mockUrl, LEVYRAIL_API_KEY: AGENT },
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    const client = new Client({ name: "stdio-test", version: "0.0.0" });
    await client.connect(transport);
    try {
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
      const r = (await client.callTool({ name: "check_budget", arguments: {} })) as {
        isError?: boolean;
        content: { text: string }[];
      };
      expect(r.isError).toBeFalsy();
      const budget = JSON.parse(r.content[0]?.text ?? "") as { held_micros: unknown };
      expect(typeof budget.held_micros).toBe("string");
      expect(JSON.stringify(r)).not.toContain(AGENT);
    } finally {
      await client.close();
    }
    expect(stderr).not.toContain(AGENT);
  }, 30_000);
});

describe("6. start-up", () => {
  const bad: [string, Record<string, string>, string][] = [
    ["a missing key", { LEVYRAIL_API_URL: "https://api.levyrail.com" }, "LEVYRAIL_API_KEY"],
    [
      "a key with a space",
      { LEVYRAIL_API_URL: "https://api.levyrail.com", LEVYRAIL_API_KEY: "lr_test_secret part2" },
      "LEVYRAIL_API_KEY",
    ],
    [
      "an http address that is not this computer",
      { LEVYRAIL_API_URL: "http://example.com", LEVYRAIL_API_KEY: AGENT },
      "LEVYRAIL_API_URL",
    ],
    [
      "an address with credentials",
      { LEVYRAIL_API_URL: "https://user:hunter2@api.levyrail.com", LEVYRAIL_API_KEY: AGENT },
      "LEVYRAIL_API_URL",
    ],
    ["a missing address", { LEVYRAIL_API_KEY: AGENT }, "LEVYRAIL_API_URL"],
  ];
  it.each(bad)(
    "stops on %s with a message and without the key",
    async (_, env, names) => {
      const { code, stderr } = await startUp(env);
      expect(code).toBe(2);
      expect(stderr).toContain(names);
      for (const secret of [AGENT, "lr_test_secret", "part2", "hunter2"])
        expect(stderr).not.toContain(secret);
    },
    30_000,
  );
});
