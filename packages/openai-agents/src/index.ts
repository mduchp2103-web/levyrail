/**
 * `@levyrail/openai-agents`: the verify-after core (ADR-033) for the OpenAI Agents SDK. It holds no
 * verification logic of its own: every rule is the core's, in `@levyrail/sdk`.
 *
 * The SDK has no hook that can add to a tool's result or refuse a call, so each function tool is
 * wrapped (§2.1): its `invoke` records the call (the core's guard; a refusal is the tool's output
 * and the tool does not run), runs the tool once, verifies the write, and adds the core's line of
 * §2.5 to the result. A run cannot be continued from its end, so `runWithGate` is the outer loop
 * (§2.4): while a `required` gate does not pass, it runs again with the gate's message.
 *
 * The key comes from your configuration, never from the model; the tenant is the key's on the
 * server (rule 2). Each handle is one run: one ledger, never shared with another handle.
 */
import {
  LevyrailGateError,
  createVerifyAfter,
  type GateResult,
  type Run,
  type VerifyAfterOptions,
} from "@levyrail/sdk";

/** ADR-032 §3.2: this package's `external.source`. */
export const SOURCE = "openai_agents";

/**
 * The part of the SDK's `FunctionTool` (`@openai/agents-core` 0.25.0, `tool.d.ts`) this package
 * touches, written structurally so the package needs the SDK at neither build nor run time.
 */
export interface FunctionToolLike {
  readonly type: "function";
  readonly name: string;
  /** `details` is the SDK's `ToolCallDetails`; only `details.toolCall.callId` is read. */
  readonly invoke: (runContext: never, input: string, details?: never) => Promise<unknown>;
  readonly outputSchema?: unknown;
}

/** The part of a run's result the outer loop reads: its history, to continue it. */
export interface RunResultLike {
  readonly history: readonly unknown[];
  readonly interruptions?: readonly unknown[];
}

export interface RunOptions {
  /** The run's id. Default: a random UUID (the SDK has no run id of its own to reuse). */
  readonly runId?: string;
  /** A per-run key (a multi-tenant host), used as given. */
  readonly apiKey?: string;
  /** Passed to each tool's `account(context)`. */
  readonly context?: unknown;
}

export interface LevyrailAgents {
  readonly run: Run;
  /** The tools with every function tool wrapped; any other tool (a hosted one) as it is. */
  wrap<T>(tools: readonly T[]): T[];
  /**
   * Run, then the gate. While a `required` gate does not pass, run again from the result's
   * history with the gate's message as a user turn, until it passes or `maxGateRounds` is spent
   * (`LevyrailGateError`). A run that stops at an interruption (a tool needing approval) is
   * returned with `gate: null`: resume it, then call this again with the resumed state.
   */
  runWithGate<R extends RunResultLike>(
    runner: (input: string | unknown[]) => Promise<R>,
    input: string | unknown[],
  ): Promise<{ result: R; gate: GateResult | null }>;
  /** The end of a streamed run: one gate, `LevyrailGateError` if `required` did not pass. */
  finish(): Promise<GateResult>;
}

const RUN_OPTION_NAMES: ReadonlySet<string> = new Set(["runId", "apiKey", "context"]);

const isFunctionTool = (t: unknown): t is FunctionToolLike =>
  typeof t === "object" &&
  t !== null &&
  (t as { type?: unknown }).type === "function" &&
  typeof (t as { name?: unknown }).name === "string" &&
  typeof (t as { invoke?: unknown }).invoke === "function";

/** The model sees the tool's own result and then the line. A structured output stays as it is. */
function withLine(result: unknown, line: string, structured: boolean): unknown {
  if (structured) return result;
  if (typeof result === "string") return `${result}\n\n${line}`;
  if (result === undefined) return line;
  let text: string;
  try {
    text = JSON.stringify(result);
  } catch {
    // a circular or BigInt result: no text of it, but the model still gets the verdict
    text = "(the tool's result has no JSON form)";
  }
  return `${text}\n\n${line}`;
}

/**
 * One run of the OpenAI Agents SDK under Levyrail. `options` are the core's (`createVerifyAfter`),
 * checked once here; `source` is this package's and may not be set to another value.
 */
export function levyrailAgents(
  options: VerifyAfterOptions,
  runOptions: RunOptions = {},
): LevyrailAgents {
  if (options.source !== undefined && options.source !== SOURCE)
    throw new TypeError(`source is "${SOURCE}" for this package`);
  for (const k of Object.keys(runOptions))
    if (!RUN_OPTION_NAMES.has(k)) throw new TypeError(`unknown run option: ${k.slice(0, 40)}`);
  const run = createVerifyAfter({ ...options, source: SOURCE }).run(runOptions);

  const wrapOne = <T extends FunctionToolLike>(tool: T): T => {
    const original = tool.invoke;
    const invoke: FunctionToolLike["invoke"] = async (ctx, input, details) => {
      let args: unknown;
      try {
        args = JSON.parse(input);
      } catch {
        args = input;
      }
      const callId = (details as { toolCall?: { callId?: unknown } } | undefined)?.toolCall?.callId;
      const started = run.start(tool.name, args, { callId });
      if (started === null) return original.call(tool, ctx, input, details);
      // refused before it runs: the model gets the core's message as the tool's output
      if ("kind" in started) return started.message;
      let result: unknown;
      try {
        result = await original.call(tool, ctx, input, details);
      } catch (e) {
        run.toolFailed(started);
        throw e;
      }
      await run.after(started, result);
      return withLine(result, run.line(started), tool.outputSchema !== undefined);
    };
    return { ...tool, invoke };
  };

  return {
    run,
    wrap: <T>(tools: readonly T[]): T[] =>
      tools.map((t) => (isFunctionTool(t) ? (wrapOne(t) as T) : t)),
    async runWithGate(runner, input) {
      let result;
      for (;;) {
        try {
          result = await runner(input);
        } catch (e) {
          // the SDK's own limit (max turns) ended the run first: one error, the gate's
          const g = await run.gate({ canContinue: false });
          if (g.exhausted) throw Object.assign(new LevyrailGateError(g), { cause: e });
          throw e;
        }
        if ((result.interruptions?.length ?? 0) > 0) return { result, gate: null };
        const gate = await run.gate();
        if (gate.exhausted) throw new LevyrailGateError(gate);
        if (gate.passed || !gate.mustContinue) return { result, gate };
        input = [...result.history, { role: "user", content: gate.message }];
      }
    },
    finish: () => run.finish(),
  };
}
