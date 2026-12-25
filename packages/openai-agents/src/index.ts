/**
 * `@levyrail/openai-agents`: the verify-after core (ADR-033) for the OpenAI Agents SDK. It holds no
 * verification logic of its own: every rule is the core's, in `@levyrail/sdk`.
 *
 * The SDK has no hook that can add to a tool's result or refuse a call, so the tool is wrapped
 * (§2.1). A mapped tool is wrapped at its `execute`, inside the SDK's `tool()`
 * (`levyrail.execute`): only there does the wrapper see the tool's own throw, which `tool()` turns
 * into text for the model before a wrapper of `invoke` could see it. It records the call (the
 * core's guard; a refusal is the tool's output, and the tool does not run), runs the tool once,
 * verifies the write, and adds the core's line of §2.5 to the result. `wrap` refuses unmapped
 * tools under `unmapped: "block"` and leaves every other tool as the SDK made it. A run cannot be
 * continued from its end, so `runWithGate` is the outer loop (§2.4).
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
}

/** The part of a run's result the outer loop reads: its history, to continue it. */
export interface RunResultLike {
  readonly history: readonly unknown[];
  readonly interruptions?: readonly unknown[];
  /** A streamed run only: settles when the run has ended. The gate waits for it. */
  readonly completed?: PromiseLike<unknown>;
}

export interface RunOptions {
  /** The run's id. Default: a random UUID (the SDK has no run id of its own to reuse). */
  readonly runId?: string;
  /** A per-run key (a multi-tenant host), used as given. */
  readonly apiKey?: string;
  /** Passed to each tool's `account(context)`. */
  readonly context?: unknown;
}

/**
 * Thrown by a `structured` tool's `execute` when the core refuses the call before it runs. The SDK
 * gives such a tool no default `errorFunction`, so without one of yours it ends the run.
 */
export class LevyrailRefusal extends Error {
  override readonly name = "LevyrailRefusal";
}

/** The SDK's `execute(input, context, details)`. */
export type Execute<A, R> = (input: A, context?: unknown, details?: unknown) => R | Promise<R>;

export interface LevyrailAgents {
  readonly run: Run;
  /**
   * The `execute` of a mapped tool, for the SDK's `tool()`:
   * `tool({ name, ..., execute: levyrail.execute(name, fn) })`, `name` as in your map.
   * With `{ structured: true }` (a tool with an `outputSchema`) the result goes to the SDK as it
   * is, so the model does not see the line, and a refusal is thrown as `LevyrailRefusal`.
   */
  execute<A, R>(name: string, fn: Execute<A, R>): Execute<A, unknown>;
  execute<A, R>(name: string, fn: Execute<A, R>, options: { structured: true }): Execute<A, R>;
  /**
   * The agent's tools. Under `unmapped: "block"`, each unmapped function tool that is not
   * `readOnly` is replaced by one that refuses; every other tool is returned as it is. A mapped
   * tool whose name was never given to `execute` is a TypeError: its failures could not be seen.
   * Only the name is checked. The SDK's tool does not show which `execute` it holds, so a second,
   * raw tool with the same name is not noticed and runs unverified.
   */
  wrap<T>(tools: readonly T[]): T[];
  /**
   * Run, then the gate. While a `required` gate does not pass, run again from the result's
   * history with the gate's message as a user turn, until it passes or `maxGateRounds` is spent
   * (`LevyrailGateError`). A run that stops at an interruption (a tool needing approval) is
   * returned with `gate: null`: approve or reject on `result.state`, then call this again with
   * that state as the input. After a gate result or that error the handle has ended, and a further
   * call throws. A streamed run is waited for (`result.completed`) before each gate.
   */
  runWithGate<R extends RunResultLike, I>(
    runner: (input: I | unknown[]) => Promise<R>,
    input: I,
  ): Promise<{ result: R; gate: GateResult | null }>;
  /**
   * The end of a streamed run: one gate, `LevyrailGateError` if `required` did not pass. It ends
   * the handle: a second call throws, as does one during `runWithGate`.
   */
  finish(): Promise<GateResult>;
}

const RUN_OPTION_NAMES: ReadonlySet<string> = new Set(["runId", "apiKey", "context"]);
const OUTPUT_ITEM_TYPES: ReadonlySet<unknown> = new Set(["text", "image", "file"]);

const isFunctionTool = (t: unknown): t is FunctionToolLike =>
  typeof t === "object" &&
  t !== null &&
  (t as { type?: unknown }).type === "function" &&
  typeof (t as { name?: unknown }).name === "string" &&
  typeof (t as { invoke?: unknown }).invoke === "function";

const isOutputItem = (x: unknown): boolean =>
  typeof x === "object" && x !== null && OUTPUT_ITEM_TYPES.has((x as { type?: unknown }).type);

/** The model sees the tool's own result and then the line. */
function withLine(result: unknown, line: string): unknown {
  if (typeof result === "string") return `${result}\n\n${line}`;
  if (result === undefined) return line;
  // the SDK's structured output (text, image, file): the line is one more text item
  if (isOutputItem(result)) return [result, { type: "text", text: line }];
  if (Array.isArray(result) && result.length > 0 && result.every(isOutputItem))
    return [...(result as unknown[]), { type: "text", text: line }];
  let text: string;
  try {
    text = JSON.stringify(result);
  } catch {
    // a circular or BigInt result: no text of it, but the model still gets the verdict
    text = "(the tool's result has no JSON form)";
  }
  return `${text}\n\n${line}`;
}

const callIdOf = (details: unknown): unknown =>
  (details as { toolCall?: { callId?: unknown } } | undefined)?.toolCall?.callId;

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
  const mapped = new Set(Object.keys(options.tools));
  const readOnly = new Set(options.readOnly ?? []);
  // read once, as the core reads it: a later change to the caller's object must not turn it off
  const blocking = options.unmapped === "block";
  const viaExecute = new Set<string>();
  /** One handle is one run: a second one would pass on the first one's writes. */
  let state: "open" | "running" | "ended" = "open";
  const claim = (to: "running" | "ended"): void => {
    if (state === "ended")
      throw new Error("this run has ended: make a new handle for the next one");
    if (state === "running") throw new Error("this handle is already running");
    state = to;
  };

  function execute<A, R>(name: string, fn: Execute<A, R>, eo?: { structured?: boolean }) {
    if (!mapped.has(name)) throw new TypeError(`execute: "${name.slice(0, 80)}" is not mapped`);
    const structured = eo?.structured === true;
    viaExecute.add(name);
    return async (input: A, context?: unknown, details?: unknown): Promise<unknown> => {
      const started = run.start(name, input, { callId: callIdOf(details) });
      if (started === null) return fn(input, context, details);
      // refused before it runs: the model gets the core's message, and the tool does not run
      if ("kind" in started) {
        if (structured) throw new LevyrailRefusal(started.message);
        return started.message;
      }
      let result: R;
      try {
        result = await fn(input, context, details);
      } catch (e) {
        run.toolFailed(started);
        throw e;
      }
      await run.after(started, result);
      return structured ? result : withLine(result, run.line(started));
    };
  }

  const refusing = <T extends FunctionToolLike>(tool: T): T => {
    const invoke: FunctionToolLike["invoke"] = (ctx, input, details) => {
      let args: unknown;
      try {
        args = JSON.parse(input);
      } catch {
        args = input;
      }
      // an unmapped tool under "block" that is not readOnly: the core always refuses it
      const started = run.start(tool.name, args, { callId: callIdOf(details) });
      if (started !== null && "kind" in started) return Promise.resolve(started.message);
      return tool.invoke(ctx, input, details);
    };
    return { ...tool, invoke };
  };

  return {
    run,
    execute: execute,
    wrap: <T>(tools: readonly T[]): T[] =>
      tools.map((t) => {
        if (!isFunctionTool(t)) return t;
        if (mapped.has(t.name)) {
          if (!viaExecute.has(t.name))
            throw new TypeError(
              `wrap: "${t.name.slice(0, 80)}" is mapped: build it with levyrail.execute`,
            );
          return t;
        }
        if (!blocking || readOnly.has(t.name)) return t;
        return refusing(t);
      }),
    async runWithGate(runner, input) {
      claim("running");
      let next: Parameters<typeof runner>[0] = input;
      try {
        for (;;) {
          let result;
          try {
            result = await runner(next);
            // a streamed result comes back while its tools still run: no gate before it has ended
            await result.completed;
          } catch (e) {
            // only the SDK's own turn limit is the gate's to answer; any other error is the SDK's
            if ((e as { name?: unknown } | null)?.name !== "MaxTurnsExceededError") throw e;
            const g = await run.gate({ canContinue: false });
            if (g.exhausted) state = "ended";
            if (g.exhausted) throw Object.assign(new LevyrailGateError(g), { cause: e });
            throw e;
          }
          if ((result.interruptions?.length ?? 0) > 0) return { result, gate: null };
          const gate = await run.gate();
          if (!gate.mustContinue) state = "ended";
          if (gate.exhausted) throw new LevyrailGateError(gate);
          if (gate.passed || !gate.mustContinue) return { result, gate };
          next = [...result.history, { role: "user", content: gate.message }];
        }
      } finally {
        // it waits, or the SDK threw: the same run may go on
        if (state === "running") state = "open";
      }
    },
    async finish() {
      claim("ended");
      return run.finish();
    },
  };
}
