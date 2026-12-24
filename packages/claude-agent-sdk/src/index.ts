/**
 * `@levyrail/claude-agent-sdk`: the verify-after core (ADR-033) as Claude Agent SDK hooks. It holds
 * no verification logic of its own: every rule is the core's, in `@levyrail/sdk`.
 *
 * - `PreToolUse`: the core's guard and record (`run.start`). A refused call (an unmapped tool under
 *   `unmapped: "block"`, or the repeat guard) is denied before it runs, with the core's message.
 * - `PostToolUse`: one verification of the mapped call (`run.after`); the core's line of §2.5 goes
 *   to the model as `additionalContext`. `PostToolUseFailure`: `tool_failed`, no request.
 * - `Stop`: the completion gate (§2.4). Under `gate: "required"` a stop the gate does not pass is
 *   blocked with the gate's message. Each stop is one gate round, so the loop guard is the core's
 *   round count: after `maxGateRounds` blocked stops the stop goes through, and `finish()` throws
 *   `LevyrailGateError`.
 *
 * The key comes from your configuration, never from the model; the tenant is the key's on the
 * server (rule 2). Each handle is one run: one ledger, never shared with another handle.
 */
import type { HookCallback, HookCallbackMatcher, HookInput, HookJSONOutput } from "./hook-types.js";
import {
  createVerifyAfter,
  type GateResult,
  type Run,
  type VerifyAfter,
  type VerifyAfterOptions,
} from "@levyrail/sdk";

/** ADR-032 §3.2: this package's `external.source`. */
export const SOURCE = "claude_agent_sdk";
export type { HookCallback, HookCallbackMatcher, HookJSONOutput } from "./hook-types.js";

export interface RunOptions {
  /** The run's id. Default: the Claude Agent SDK's `session_id`, read from the first hook. */
  readonly runId?: string;
  /** A per-run key (a multi-tenant host), used as given. */
  readonly apiKey?: string;
  /** Passed to each tool's `account(context)`. */
  readonly context?: unknown;
}

export interface LevyrailHooks {
  /** For `query({ prompt, options: { hooks } })`. Merge with your own hooks per event. */
  readonly hooks: {
    readonly PreToolUse: HookCallbackMatcher[];
    readonly PostToolUse: HookCallbackMatcher[];
    readonly PostToolUseFailure: HookCallbackMatcher[];
    readonly PermissionDenied: HookCallbackMatcher[];
    readonly Stop: HookCallbackMatcher[];
  };
  /** The main thread's run, once its first hook fired; `null` before. */
  readonly run: Run | null;
  /** Each subagent's own run, by `agent_id`: its calls never count in the main gate (§2.3). */
  readonly subagentRuns: ReadonlyMap<string, Run>;
  /**
   * Call after the query's messages end. It runs the gate once more over every call of the run (a
   * turn limit can end a run before `Stop`, and writes can follow a passed stop), and throws `LevyrailGateError` when a
   * `required` gate did not pass. Under `report` it returns the result; under `off` it passes.
   */
  finish(): Promise<GateResult>;
}

const RUN_OPTION_NAMES: ReadonlySet<string> = new Set(["runId", "apiKey", "context"]);
const NOTHING: HookJSONOutput = {};

/**
 * One run of the Claude Agent SDK under Levyrail. `options` are the core's (`createVerifyAfter`),
 * checked once here; `source` is this package's and may not be set to another value.
 */
export function levyrailHooks(
  options: VerifyAfterOptions,
  runOptions: RunOptions = {},
): LevyrailHooks {
  if (options.source !== undefined && options.source !== SOURCE)
    throw new TypeError(`source is "${SOURCE}" for this package`);
  for (const k of Object.keys(runOptions))
    if (!RUN_OPTION_NAMES.has(k)) throw new TypeError(`unknown run option: ${k.slice(0, 40)}`);
  const verify: VerifyAfter = createVerifyAfter({ ...options, source: SOURCE });
  // a bad per-run key fails here, at once, not inside the first hook: the core checks it when a
  // run opens, and this run is never used
  if (Object.prototype.hasOwnProperty.call(runOptions, "apiKey"))
    verify.run({ ...runOptions, runId: "key-check" });

  let main: Run | null = null;
  const subagents = new Map<string, Run>();
  /** Each started call by the SDK's `tool_use_id`, so the post hook finds its own call. */
  const started = new Map<string, { run: Run; call: Parameters<Run["after"]>[0] }>();

  const open = (runId: string | undefined): Run =>
    verify.run({
      ...(runId === undefined ? {} : { runId }),
      ...(runOptions.apiKey === undefined ? {} : { apiKey: runOptions.apiKey }),
      ...(runOptions.context === undefined ? {} : { context: runOptions.context }),
    });
  const mainRun = (sessionId: unknown): Run =>
    (main ??= open(
      runOptions.runId ??
        (typeof sessionId === "string" && sessionId !== "" ? sessionId : undefined),
    ));
  const runFor = (i: HookInput): Run => {
    if (typeof i.agent_id !== "string" || i.agent_id === "") return mainRun(i.session_id);
    let r = subagents.get(i.agent_id);
    if (r === undefined) {
      r = open(`${mainRun(i.session_id).runId}/${i.agent_id}`);
      subagents.set(i.agent_id, r);
    }
    return r;
  };

  const pre: HookCallback = (i) => {
    if (typeof i.tool_name !== "string" || typeof i.tool_use_id !== "string")
      return Promise.resolve(NOTHING);
    // the same tool use presented again (a deferred permission, a retry): its entry stands
    if (started.has(i.tool_use_id)) return Promise.resolve(NOTHING);
    const run = runFor(i);
    const r = run.start(i.tool_name, i.tool_input, { callId: i.tool_use_id });
    if (r === null) return Promise.resolve(NOTHING);
    if ("kind" in r)
      return Promise.resolve({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: r.message,
        },
      });
    started.set(i.tool_use_id, { run, call: r });
    return Promise.resolve(NOTHING);
  };

  /** The started call of this `tool_use_id`, taken once: a second post hook finds nothing. */
  const take = (i: HookInput) => {
    if (typeof i.tool_use_id !== "string") return undefined;
    const s = started.get(i.tool_use_id);
    started.delete(i.tool_use_id);
    return s;
  };

  const post: HookCallback = async (i) => {
    const s = take(i);
    if (s === undefined) return NOTHING;
    await s.run.after(s.call, i.tool_response);
    return {
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: s.run.line(s.call) },
    };
  };

  const failed: HookCallback = (i) => {
    const s = take(i);
    if (s === undefined) return Promise.resolve(NOTHING);
    s.run.toolFailed(s.call);
    return Promise.resolve({
      hookSpecificOutput: {
        hookEventName: "PostToolUseFailure",
        additionalContext: s.run.line(s.call),
      },
    });
  };

  /**
   * A call denied after the pre hook (by the permission system or another hook) never ran. The core
   * has no "never ran" state, so it ends as `tool_failed`: not confirmed, and not sent.
   */
  const denied: HookCallback = (i) => {
    const s = take(i);
    if (s !== undefined) s.run.toolFailed(s.call);
    return Promise.resolve(NOTHING);
  };

  const stop: HookCallback = async (i) => {
    // a subagent's stop never spends a round of the main gate
    if (typeof i.agent_id === "string" && i.agent_id !== "") return NOTHING;
    const g = await mainRun(i.session_id).gate();
    // each stop is one gate round, so a stop is never blocked twice in a round; the loop ends
    // after `maxGateRounds` blocked stops, when the core no longer asks to continue
    if (g.passed || !g.mustContinue) return NOTHING;
    return { decision: "block", reason: g.message };
  };

  return {
    hooks: {
      // under unmapped "block" a failing pre hook blocks the tool instead of letting it run
      PreToolUse: [
        options.unmapped === "block" ? { hooks: [pre], onFailure: "block" } : { hooks: [pre] },
      ],
      PostToolUse: [{ hooks: [post] }],
      PostToolUseFailure: [{ hooks: [failed] }],
      PermissionDenied: [{ hooks: [denied] }],
      Stop: [{ hooks: [stop] }],
    },
    get run() {
      return main;
    },
    subagentRuns: subagents,
    // always evaluated again: a pass at an earlier stop says nothing of the writes after it
    finish: () => mainRun(undefined).finish(),
  };
}
