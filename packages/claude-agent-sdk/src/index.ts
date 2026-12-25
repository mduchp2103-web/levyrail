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
/** A hook with nothing to await: a run that cannot open rejects, and never throws into the SDK. */
const hook =
  (f: (i: HookInput) => HookJSONOutput): HookCallback =>
  (i) =>
    new Promise((resolve) => {
      resolve(f(i));
    });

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
  const blocking = options.unmapped === "block";
  // the run options are read here, once: runs open later (at the first hook, and per subagent), and
  // a host that reuses one options object for its next tenant must not change this handle's key or
  // context (rules 2 and 16). `context` itself is the host's object, not copied: it may hold what
  // cannot be cloned. A key that was given is never replaced by the configured one.
  const { runId: givenRunId, context } = runOptions;
  const perRunKey = "apiKey" in runOptions ? { apiKey: runOptions.apiKey } : {};
  // a bad per-run key fails here, at once, not inside the first hook: the core checks it when a
  // run opens, and this run is never used
  verify.run({ ...perRunKey, runId: "key-check" });

  let main: Run | null = null;
  const subagents = new Map<string, Run>();
  /** The tool uses whose end was seen: a second post hook for one changes nothing. */
  const ended = new Set<string>();
  /** Each started call by the SDK's `tool_use_id`, so the post hook finds its own call. */
  const started = new Map<string, { run: Run; call: Parameters<Run["after"]>[0] }>();

  const open = (runId: string | undefined): Run =>
    verify.run({
      ...(runId === undefined ? {} : { runId }),
      ...perRunKey,
      ...(context === undefined ? {} : { context }),
    });
  const mainRun = (sessionId: unknown): Run =>
    (main ??= open(
      givenRunId ?? (typeof sessionId === "string" && sessionId !== "" ? sessionId : undefined),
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

  const deny = (reason: string): HookJSONOutput => ({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });

  const pre = hook((i) => {
    // the SDK always sends both; without them the call cannot be recorded or matched to its end
    if (typeof i.tool_name !== "string" || typeof i.tool_use_id !== "string")
      return blocking ? deny("[levyrail] a tool call without a name or an id: blocked.") : NOTHING;
    // the same tool use presented again (a deferred permission, a retry): its entry stands
    if (started.has(i.tool_use_id)) return NOTHING;
    const run = runFor(i);
    const r = run.start(i.tool_name, i.tool_input, { callId: i.tool_use_id });
    if (r === null) return NOTHING;
    if ("kind" in r) return deny(r.message);
    started.set(i.tool_use_id, { run, call: r });
    return NOTHING;
  });

  /** The started call of this `tool_use_id`, taken once: a second post hook finds nothing. */
  const take = (i: HookInput) => {
    if (typeof i.tool_use_id !== "string") return undefined;
    const s = started.get(i.tool_use_id);
    started.delete(i.tool_use_id);
    if (s !== undefined) ended.add(i.tool_use_id);
    return s;
  };

  /**
   * A mapped tool ended and its pre hook was never seen (it failed, or the hooks were added late).
   * There is no `since` from before the write, so nothing is sent. The call is on the ledger with
   * no outcome, so the gate does not pass over it.
   */
  const unrecorded = (i: HookInput) => {
    if (typeof i.tool_name !== "string") return undefined;
    const useId = typeof i.tool_use_id === "string" ? i.tool_use_id : undefined;
    if (useId !== undefined && ended.has(useId)) return undefined;
    const run = runFor(i);
    const call = run.before(i.tool_name, i.tool_input, { callId: useId });
    if (call === null) return undefined;
    if (useId !== undefined) ended.add(useId);
    return { run, call };
  };

  const post: HookCallback = async (i) => {
    const s = take(i);
    if (s !== undefined) await s.run.after(s.call, i.tool_response);
    const c = s ?? unrecorded(i);
    if (c === undefined) return NOTHING;
    return {
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: c.run.line(c.call) },
    };
  };

  const failed = hook((i) => {
    const c = take(i) ?? unrecorded(i);
    if (c === undefined) return NOTHING;
    c.run.toolFailed(c.call);
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUseFailure",
        additionalContext: c.run.line(c.call),
      },
    };
  });

  /**
   * A call the SDK reports as denied after the pre hook never ran. The core has no "never ran"
   * state, so it ends as `tool_failed`: not confirmed, and not sent. The SDK does not fire this
   * hook for every denial (0.3.358: not for `canUseTool` or `dontAsk`); such a call keeps no
   * outcome, which the gate lists as `READING` and does not pass.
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
      PreToolUse: [blocking ? { hooks: [pre], onFailure: "block" } : { hooks: [pre] }],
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
    finish: async () => mainRun(undefined).finish(),
  };
}
