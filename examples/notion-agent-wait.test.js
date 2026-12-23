import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { expect, it, vi } from "vitest";
import { MockLevyrail, mockKey } from "../tests/contract/mock/server.js";
import { failedMessage, interruptedMessage, onInterrupt } from "./notion-agent/run.js";
import { runAction } from "./typescript-sdk/run.js";

const ID = "01a2a37d-393d-7fd1-b564-da73982c6658";
const PAGE = "59833787-2cf9-4fdf-8782-e53db20768a5";

it("Notion wait: what Ctrl+C says is one sentence and names the state of the action", () => {
  const waiting = interruptedMessage("waiting", ID);
  expect(waiting).toContain(ID);
  expect(waiting).toMatch(/nothing was written to Notion/);
  expect(waiting).toMatch(/not started/);
  expect(waiting).toMatch(/pending until it expires/);
  // once the script has asked for permission to execute, the action is handed to it: it is not
  // "approved and not started" any more, it ends UNKNOWN if nothing is reported
  const handed = interruptedMessage("handed", ID);
  expect(handed).toMatch(/nothing was written to Notion/);
  expect(handed).toMatch(/UNKNOWN/);
  expect(handed).not.toMatch(/not started/);
  // before the proposal is answered it may or may not exist
  expect(interruptedMessage("proposing", undefined)).toMatch(/may or may not have reached/);
  expect(interruptedMessage("writing", ID)).toMatch(/wait a moment/);
  expect(interruptedMessage("checking", ID)).toContain(`/actions/${ID}`);
  for (const phase of ["proposing", "waiting", "handed", "writing", "checking"])
    expect(interruptedMessage(phase, ID)).not.toContain("\n");
});

it("Notion wait: a wait that ran out says three minutes and what the action is left as", () => {
  const out = failedMessage(new Error("Action did not become authorized (PENDING)"), ID);
  expect(out).toMatch(/3 minutes/);
  expect(out).toContain(ID);
  expect(out).toMatch(/pending until it expires/);
  expect(out).not.toMatch(/still PENDING/);
  expect(out).toMatch(/nothing was written to Notion/);
  // any other failure is passed on as it is
  expect(failedMessage(new Error("Notion returned 500"), ID)).toBe("Notion returned 500");
  expect(failedMessage(new Error("Action did not become authorized (REJECTED)"), ID)).toBe(
    "Action did not become authorized (REJECTED)",
  );
  expect(failedMessage("plain text", undefined)).toBe("plain text");
});

it("Notion wait: Ctrl+C stops the script, except while the write is in flight", () => {
  const proc = Object.assign(new EventEmitter(), { exit: vi.fn() });
  const say = vi.fn();
  const state = { phase: "waiting", id: ID };
  onInterrupt(proc, state, say);
  proc.emit("SIGINT");
  expect(say).toHaveBeenCalledTimes(1);
  expect(say.mock.calls[0][0]).toBe(`${interruptedMessage("waiting", ID)}\n`);
  expect(proc.exit).toHaveBeenCalledWith(130);
  proc.exit.mockClear();
  state.phase = "writing";
  proc.emit("SIGINT");
  expect(say).toHaveBeenCalledTimes(2);
  expect(proc.exit).not.toHaveBeenCalled(); // the write finishes and is reported
});

it("Notion wait: the real script says to keep the window open, and Ctrl+C leaves one sentence", async () => {
  const mock = new MockLevyrail({ decision: "REQUIRE_APPROVAL" });
  const baseUrl = await mock.start();
  try {
    const root = fileURLToPath(new URL("..", import.meta.url));
    // `tsx` itself, not `pnpm exec`: the signal must reach the script, as Ctrl+C does in a terminal.
    const child = spawn(`${root}node_modules/.bin/tsx`, ["examples/notion-agent/run.js"], {
      cwd: root,
      env: {
        ...process.env,
        LEVYRAIL_API_KEY: mockKey("agent", 1),
        LEVYRAIL_BASE_URL: baseUrl,
        NOTION_PAGE_ID: PAGE,
        NOTION_TOKEN: "fixture-token",
      },
    });
    let out = "";
    const announced = new Promise((resolve) => {
      child.stdout.on("data", (d) => {
        out += d;
        if (out.includes("Press Ctrl+C")) resolve(undefined);
      });
    });
    await announced;
    expect(out).toMatch(/Keep this window open/);
    expect(out).toMatch(/waits 3 minutes/);
    expect(out).toMatch(/dashboard/);
    const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
    child.kill("SIGINT");
    expect(await exited).toBe(130);
    expect(out).toMatch(/nothing was written to Notion, and action [0-9a-f-]{36} was not run/);
    expect(out).not.toMatch(/authorized \(/); // no stack trace, no raw error
  } finally {
    await mock.stop();
  }
}, 30_000);

it("Notion wait: runAction says so before it asks for permission to execute", async () => {
  const calls = [];
  const client = {
    actions: {
      propose: async () => ({
        action_id: ID,
        snapshot_hash: "h",
        policy: { decision: "REQUIRE_APPROVAL" },
      }),
      get: async () => ({ snapshot_hash: "h", status: { authorization: "AUTHORIZED" } }),
      issueExecutionToken: async () => {
        calls.push("token");
        return { snapshot_hash: "h", expires_at: new Date(Date.now() + 60_000).toISOString() };
      },
      reportResult: async () => ({}),
      receipt: async () => ({}),
    },
  };
  await runAction(
    client,
    {},
    {
      beforeToken: () => calls.push("beforeToken"),
      work: async () => {
        calls.push("work");
      },
    },
  ).catch(() => undefined);
  expect(calls.slice(0, 2)).toEqual(["beforeToken", "token"]);
});
