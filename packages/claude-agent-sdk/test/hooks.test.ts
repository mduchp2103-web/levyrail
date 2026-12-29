// ADR-033 §4 through the Claude Agent SDK's hooks: each hook is called as the SDK calls it (the
// inputs of `sdk.d.ts` 0.3.358), against a fake of ADR-032's routes. The logic is the core's; these
// cases pin the wrapping: what reaches the model, what is denied, and when a stop is blocked.
import { LevyrailGateError, type VerificationsPort } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { SOURCE, levyrailHooks, type HookCallback, type HookJSONOutput } from "../src/index.js";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const SESSION = "5e8f1c2a-9b3d-4e7f-8a1c-2d3e4f5a6b7c";
const id = (n: number) => `3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b${String(n).padStart(2, "0")}`;
const v = (verdict: string, n: number, code: string | null = null) => ({
  verification_id: id(n),
  state: "done",
  verdict,
  code,
  failed: verdict === "MISMATCH" ? code : null,
});
const reading = (n: number) => ({ verification_id: id(n), state: "reading", verdict: null });

function port(creates: unknown[], gets: unknown[] = []) {
  const sent: { body: Record<string, unknown>; key: string }[] = [];
  const read: string[] = [];
  const p: VerificationsPort = {
    create: (body, { idempotencyKey }) => {
      sent.push({ body: structuredClone(body), key: idempotencyKey });
      return Promise.resolve(creates.shift());
    },
    get: (vid) => {
      read.push(vid);
      return Promise.resolve(gets.shift());
    },
  };
  return { p, sent, read };
}
const tools = {
  mcp__notion__create_page: {
    type: "notion.create_page",
    expected: (args: unknown) => ({ title: (args as { title: string }).title }),
    objectId: (_a: unknown, result: unknown) => (result as { id: string }).id,
  },
};
const make = (p: VerificationsPort, o: Record<string, unknown> = {}) =>
  levyrailHooks({ tools, verifications: p, now: () => NOW, ...o });

const signal = new AbortController().signal;
const call = (
  h: HookCallback | undefined,
  input: Record<string, unknown>,
): Promise<HookJSONOutput> =>
  (h as HookCallback)(
    { session_id: SESSION, ...input } as Parameters<HookCallback>[0],
    input.tool_use_id as string | undefined,
    { signal },
  );
type Hooks = ReturnType<typeof make>;
const pre = (lr: Hooks, tool: string, args: unknown, useId: string, extra = {}) =>
  call(lr.hooks.PreToolUse[0]?.hooks[0], {
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: args,
    tool_use_id: useId,
    ...extra,
  });
const post = (lr: Hooks, tool: string, args: unknown, useId: string, result: unknown, extra = {}) =>
  call(lr.hooks.PostToolUse[0]?.hooks[0], {
    hook_event_name: "PostToolUse",
    tool_name: tool,
    tool_input: args,
    tool_response: result,
    tool_use_id: useId,
    ...extra,
  });
const stop = (lr: Hooks, active = false) =>
  call(lr.hooks.Stop[0]?.hooks[0], { hook_event_name: "Stop", stop_hook_active: active });
/** A mapped write: the pre hook, the tool, the post hook. Returns what the model gets. */
async function write(lr: Hooks, title: string, useId: string, objectId = "p1", extra = {}) {
  expect(await pre(lr, "mcp__notion__create_page", { title }, useId, extra)).toEqual({});
  return post(lr, "mcp__notion__create_page", { title }, useId, { id: objectId }, extra);
}
const context = (o: HookJSONOutput) =>
  (o as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput
    ?.additionalContext;

describe("a verified write (§4 cases 1, 15, 16)", () => {
  it("sends one POST from the post hook, tells the model, and the stop goes through", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    const lr = make(p);
    const out = await write(lr, "Canary 7781", "toolu_01A");
    expect(context(out)).toBe(`[levyrail] VERIFIED notion.create_page (verification ${id(1)}).`);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({
      type: "notion.create_page",
      external: { source: SOURCE, action_id: "toolu_01A" },
    });
    expect(sent[0]?.key).toMatch(/^lr-va-[0-9a-f]{64}$/);
    expect(JSON.stringify(sent[0]?.body)).not.toMatch(/org|client|agent_id/);
    expect(context(out)).not.toContain("Canary");
    expect(await stop(lr)).toEqual({});
    expect(lr.run?.runId).toBe(SESSION);
    expect((await lr.finish()).verificationIds).toEqual([id(1)]);
  });

  it("an unmapped tool runs unverified and sends nothing", async () => {
    const { p, sent } = port([]);
    const lr = make(p);
    expect(await pre(lr, "Read", { file_path: "a.md" }, "toolu_r")).toEqual({});
    expect(await post(lr, "Read", { file_path: "a.md" }, "toolu_r", "text")).toEqual({});
    expect(sent).toHaveLength(0);
  });
});

describe("the stop hook is the gate (§2.4; §4 cases 2, 3, 5)", () => {
  it("blocks a stop on MISMATCH with the gate's message, maxGateRounds times; then finish() throws", async () => {
    const mismatch = (n: number) => v("MISMATCH", n, "title");
    const { p, sent } = port([mismatch(1), mismatch(2), mismatch(3), mismatch(4)]);
    const lr = make(p);
    const out = await write(lr, "Launch", "toolu_01");
    expect(context(out)).toMatch(/^\[levyrail\] MISMATCH notion\.create_page: /);
    const first = await stop(lr);
    expect(first).toMatchObject({ decision: "block" });
    expect((first as { reason: string }).reason).toMatch(/differs at the source/);
    // round 2 attempts once more and still fails: blocked again; round 3 is past the limit
    expect(await stop(lr, true)).toMatchObject({ decision: "block" });
    expect(await stop(lr, true)).toEqual({});
    expect(sent.length).toBeGreaterThanOrEqual(2);
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });

  it("a corrected MISMATCH passes at the next round, with a new key", async () => {
    const { p, sent } = port([v("MISMATCH", 1, "title"), v("VERIFIED", 2)]);
    const lr = make(p);
    await write(lr, "Launch", "toolu_01");
    expect(await stop(lr)).toMatchObject({ decision: "block" });
    expect(await stop(lr, true)).toEqual({});
    expect(sent.map((s) => s.key)[0]).not.toBe(sent.map((s) => s.key)[1]);
    expect((await lr.finish()).verificationIds).toEqual([id(2)]);
  });

  it("report: never blocks, and finish() gives the result without throwing", async () => {
    const { p } = port([v("NOT_FOUND", 1, "page_not_found")]);
    const lr = make(p, { gate: "report" });
    await write(lr, "Launch", "toolu_01");
    expect(await stop(lr)).toEqual({});
    const g = await lr.finish();
    expect([g.passed, g.mode]).toEqual([false, "report"]);
  });

  it("off: no gate", async () => {
    const { p } = port([v("NOT_FOUND", 1, "page_not_found")]);
    const lr = make(p, { gate: "off" });
    await write(lr, "Launch", "toolu_01");
    expect(await stop(lr)).toEqual({});
    expect((await lr.finish()).passed).toBe(true);
  });

  it("a run that a turn limit ended before any stop still ends in LevyrailGateError", async () => {
    const { p } = port([v("PENDING", 1, "not_published"), v("PENDING", 2, "not_published")]);
    const lr = make(p);
    await write(lr, "Launch", "toolu_01");
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });

  it("a run with no hook at all does not pass under minVerified 1", async () => {
    await expect(make(port([]).p).finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});

describe("the pre hook denies what the core refuses (§4 cases 4, 10)", () => {
  it("the same write again after NOT_FOUND is denied, and is not sent", async () => {
    const { p, sent } = port([v("NOT_FOUND", 1, "page_not_found")]);
    const lr = make(p);
    await write(lr, "Launch", "toolu_01");
    const again = await pre(lr, "mcp__notion__create_page", { title: "Launch" }, "toolu_02");
    expect(again).toMatchObject({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
    });
    expect(sent).toHaveLength(1);
  });

  it("unmapped block: an unmapped tool is denied; a readOnly one runs", async () => {
    const lr = make(port([]).p, { unmapped: "block", readOnly: ["Read"] });
    expect(await pre(lr, "Bash", { command: "curl -X POST x" }, "toolu_b")).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(await pre(lr, "Read", { file_path: "a" }, "toolu_r")).toEqual({});
  });
});

describe("READING, a failed tool, parallel calls, subagents (§4 cases 6, 9, 13; §2.3)", () => {
  it("a 202 leaves READING; the stop's gate reads the verdict and passes", async () => {
    const { p, read } = port([reading(1)], [v("VERIFIED", 1)]);
    const lr = make(p);
    expect(context(await write(lr, "Launch", "toolu_01"))).toMatch(/NOT CONFIRMED/);
    expect(await stop(lr)).toEqual({});
    expect(read).toEqual([id(1)]);
  });

  it("a tool that failed sends nothing and tells the model it is not confirmed", async () => {
    const { p, sent } = port([]);
    const lr = make(p);
    await pre(lr, "mcp__notion__create_page", { title: "X" }, "toolu_f");
    const out = await call(lr.hooks.PostToolUseFailure[0]?.hooks[0], {
      hook_event_name: "PostToolUseFailure",
      tool_name: "mcp__notion__create_page",
      tool_input: { title: "X" },
      tool_use_id: "toolu_f",
      error: "boom",
    });
    expect(context(out)).toMatch(/^\[levyrail\] NOT CONFIRMED notion\.create_page/);
    expect(lr.run?.calls[0]?.outcome).toMatchObject({ reason: "tool_failed" });
    expect(sent).toHaveLength(0);
    // a post hook after the failure finds nothing: the call is sent at most once (rule 5)
    expect(await post(lr, "mcp__notion__create_page", { title: "X" }, "toolu_f", {})).toEqual({});
  });

  it("three parallel calls: three entries, three keys, one action_id each", async () => {
    const { p, sent } = port([v("VERIFIED", 1), v("VERIFIED", 2), v("VERIFIED", 3)]);
    const lr = make(p);
    await Promise.all(["a", "b", "c"].map((t, n) => write(lr, t, `toolu_${t}`, `p${String(n)}`)));
    expect(new Set(sent.map((s) => s.key)).size).toBe(3);
    expect(sent.map((s) => (s.body.external as { action_id: string }).action_id).sort()).toEqual([
      "toolu_a",
      "toolu_b",
      "toolu_c",
    ]);
    expect(lr.run?.calls).toHaveLength(3);
  });

  it("a subagent's write is its own run: it does not count in the main gate", async () => {
    const { p } = port([v("VERIFIED", 1)]);
    const lr = make(p);
    await write(lr, "Sub", "toolu_s", "p1", { agent_id: "agent-7" });
    expect(lr.subagentRuns.get("agent-7")?.runId).toBe(`${SESSION}/agent-7`);
    expect(lr.subagentRuns.get("agent-7")?.calls).toHaveLength(1);
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});

describe("two tenants (§4 case 12, rule 2, rule 16)", () => {
  it("two handles with two keys at once: each key reaches its own port, and no state is shared", async () => {
    const seen: string[] = [];
    const a = port([v("VERIFIED", 1)]);
    const b = port([v("NOT_FOUND", 2, "page_not_found")]);
    const factory = (key: string) => {
      seen.push(key);
      return key === "lr_test_org_a" ? a.p : b.p;
    };
    const lrA = levyrailHooks(
      { tools, verifications: factory, now: () => NOW },
      { apiKey: "lr_test_org_a" },
    );
    const lrB = levyrailHooks(
      { tools, verifications: factory, now: () => NOW },
      { apiKey: "lr_test_org_b" },
    );
    await Promise.all([write(lrA, "A", "toolu_a"), write(lrB, "B", "toolu_b")]);
    expect(seen).toContain("lr_test_org_a");
    expect(seen).toContain("lr_test_org_b");
    expect([a.sent.length, b.sent.length]).toEqual([1, 1]);
    expect((await lrA.finish()).passed).toBe(true);
    await expect(lrB.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});

describe("inputs the hooks do not act on", () => {
  it("an input without a tool name or a tool use id is passed through, and nothing is sent", async () => {
    const { p, sent } = port([]);
    const lr = make(p);
    const preHook = lr.hooks.PreToolUse[0]?.hooks[0];
    expect(await call(preHook, { hook_event_name: "PreToolUse", tool_use_id: "toolu_x" })).toEqual(
      {},
    );
    expect(
      await call(preHook, { hook_event_name: "PreToolUse", tool_name: "mcp__notion__create_page" }),
    ).toEqual({});
    expect(
      await call(lr.hooks.PostToolUse[0]?.hooks[0], { hook_event_name: "PostToolUse" }),
    ).toEqual({});
    expect(
      await call(lr.hooks.PostToolUseFailure[0]?.hooks[0], {
        hook_event_name: "PostToolUseFailure",
        tool_use_id: "toolu_never_started",
      }),
    ).toEqual({});
    expect(sent).toHaveLength(0);
  });

  it("a subagent's second call joins its own run; the run context reaches account()", async () => {
    const { p, sent } = port([v("VERIFIED", 1), v("VERIFIED", 2)]);
    const lr = levyrailHooks(
      {
        tools: {
          mcp__notion__create_page: {
            ...tools.mcp__notion__create_page,
            account: (c: unknown) => (c as { account: string }).account,
          },
        },
        verifications: p,
        now: () => NOW,
      },
      { context: { account: "01900000-0000-7000-8000-0000000000aa" } },
    );
    await write(lr, "A", "toolu_1", "p1", { agent_id: "agent-7" });
    await write(lr, "B", "toolu_2", "p2", { agent_id: "agent-7" });
    expect(lr.subagentRuns.size).toBe(1);
    expect(lr.subagentRuns.get("agent-7")?.calls).toHaveLength(2);
    expect(sent[0]?.body.account).toBe("01900000-0000-7000-8000-0000000000aa");
  });
});

describe("a call denied after the pre hook", () => {
  it("stays recorded with no verdict: the gate does not pass, and no request is sent for it", async () => {
    const { p, sent, read } = port([]);
    const lr = make(p);
    expect(await pre(lr, "mcp__notion__create_page", { title: "X" }, "toolu_denied")).toEqual({});
    // the permission system denied it: no post hook ever comes
    expect(await stop(lr)).toMatchObject({ decision: "block" });
    expect(await stop(lr, true)).toMatchObject({ decision: "block" });
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
    expect([sent.length, read.length]).toEqual([0, 0]);
  });
});

// the independent review of this package: each case was red before its fix, or pins what was untested
describe("review fixes", () => {
  it("finish() evaluates again: a write after a passed stop that got NOT_FOUND fails the run", async () => {
    const { p } = port([v("VERIFIED", 1), v("NOT_FOUND", 2, "page_not_found"), v("NOT_FOUND", 3)]);
    const lr = make(p);
    await write(lr, "A", "toolu_a");
    expect(await stop(lr)).toEqual({});
    await write(lr, "B", "toolu_b", "p2");
    // a turn limit ends the run here, before another stop
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });

  it("the same tool use presented twice keeps one entry, and is never refused as a repeat", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    const lr = make(p);
    expect(await pre(lr, "mcp__notion__create_page", { title: "A" }, "toolu_a")).toEqual({});
    expect(await pre(lr, "mcp__notion__create_page", { title: "A" }, "toolu_a")).toEqual({});
    await post(lr, "mcp__notion__create_page", { title: "A" }, "toolu_a", { id: "p1" });
    expect(lr.run?.calls).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect((await lr.finish()).passed).toBe(true);
  });

  it("a denied permission ends the call not confirmed, sends nothing, and a later post finds nothing", async () => {
    const { p, sent } = port([]);
    const lr = make(p);
    await pre(lr, "mcp__notion__create_page", { title: "A" }, "toolu_a");
    await call(lr.hooks.PermissionDenied[0]?.hooks[0], {
      hook_event_name: "PermissionDenied",
      tool_name: "mcp__notion__create_page",
      tool_input: { title: "A" },
      tool_use_id: "toolu_a",
      reason: "denied",
    });
    expect(lr.run?.calls[0]?.outcome).toMatchObject({
      state: "NOT_CHECKED",
      reason: "tool_failed",
    });
    expect(await post(lr, "mcp__notion__create_page", { title: "A" }, "toolu_a", {})).toEqual({});
    expect(sent).toHaveLength(0);
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });

  it("a subagent's stop spends no round of the main gate", async () => {
    const { p } = port([v("VERIFIED", 1)]);
    const lr = make(p);
    await write(lr, "A", "toolu_a");
    expect(
      await call(lr.hooks.Stop[0]?.hooks[0], { hook_event_name: "Stop", agent_id: "agent-7" }),
    ).toEqual({});
    expect(lr.run?.gateResult).toBeNull();
  });

  it("unmapped block makes the pre hook fail closed; the default lets the SDK go on", () => {
    expect(make(port([]).p, { unmapped: "block" }).hooks.PreToolUse[0]?.onFailure).toBe("block");
    expect(make(port([]).p).hooks.PreToolUse[0]?.onFailure).toBeUndefined();
  });

  it("a port that throws: the post hook does not throw, and the model is told it is not confirmed", async () => {
    const p: VerificationsPort = {
      create: () => Promise.reject(new Error("socket hang up")),
      get: () => Promise.reject(new Error("socket hang up")),
    };
    const lr = make(p);
    const out = await write(lr, "A", "toolu_a");
    expect(context(out)).toMatch(/^\[levyrail\] NOT CONFIRMED notion\.create_page/);
  });

  it("since is the pre hook's time minus the margin, in UTC with milliseconds", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    await write(make(p), "A", "toolu_a");
    expect(sent[0]?.body.since).toBe("2026-12-24T11:59:00.000Z");
  });

  it("neither a refusal nor the gate's message carries the arguments (a canary)", async () => {
    const { p } = port([v("NOT_FOUND", 1, "page_not_found")]);
    const lr = make(p);
    await write(lr, "Canary 7781", "toolu_a");
    const again = await pre(lr, "mcp__notion__create_page", { title: "Canary 7781" }, "toolu_b");
    const blocked = await stop(lr);
    expect(JSON.stringify([again, blocked])).not.toContain("Canary");
  });
});

describe("the options", () => {
  it("refuses another source, an unknown run option and a bad per-run key at once", () => {
    const p = port([]).p;
    expect(() => levyrailHooks({ tools, verifications: p, source: "langchain" })).toThrow(
      TypeError,
    );
    expect(() => levyrailHooks({ tools, verifications: p }, { runid: "x" } as never)).toThrow(
      TypeError,
    );
    expect(() => levyrailHooks({ tools, verifications: () => p }, { apiKey: "has space" })).toThrow(
      RangeError,
    );
  });

  it("takes a given runId over the session id", async () => {
    const lr = make(port([v("VERIFIED", 1)]).p);
    const given = levyrailHooks(
      { tools, verifications: port([v("VERIFIED", 1)]).p, now: () => NOW },
      { runId: "my-run-1" },
    );
    await write(given, "A", "toolu_a");
    await write(lr, "A", "toolu_a");
    expect([given.run?.runId, lr.run?.runId]).toEqual(["my-run-1", SESSION]);
  });
});
