/**
 * `@levyrail/ai-sdk`: the verify-after core (ADR-033) for the AI SDK (`ai`, by Vercel). It holds
 * no verification logic of its own: every rule is the core's, in `@levyrail/sdk`.
 *
 * The SDK has no hook that can refuse a call or add to a tool's result, so `wrap` replaces two
 * members of each mapped tool (§2.1): `execute` records the call (the core's guard; a refusal is
 * thrown, and the tool does not run), runs the tool once and verifies the write; `toModelOutput`
 * adds the core's line of §2.5 to what the model gets. The tool's output itself is not changed, so
 * your UI and `outputSchema` see what the tool returned. A run cannot be continued from its end,
 * so `runWithGate` is the outer loop (§2.4).
 *
 * The key comes from your configuration, never from the model; the tenant is the key's on the
 * server (rule 2). Each handle is one run: one ledger, never shared with another handle.
 */
import {
  LevyrailGateError,
  createVerifyAfter,
  type Call,
  type GateResult,
  type Run,
  type VerifyAfterOptions,
} from "@levyrail/sdk";

/** ADR-032 §3.2: this package's `external.source`. */
export const SOURCE = "vercel_ai";

/**
 * The part of a `generateText` or `ToolLoopAgent.generate` result (`ai` 7.1.20) the outer loop
 * reads, written structurally so the package needs `ai` at neither build nor run time.
 */
export interface RunResultLike {
  readonly responseMessages: readonly unknown[];
  readonly stoppedBy?: "model" | "stop-condition" | "tool-without-execute" | "approval";
}

export interface RunOptions {
  /** The run's id. Default: a random UUID (the SDK has no run id of its own to reuse). */
  readonly runId?: string;
  /** A per-run key (a multi-tenant host), used as given. */
  readonly apiKey?: string;
  /** Passed to each tool's `account(context)`. */
  readonly context?: unknown;
}

/** Thrown by a wrapped `execute` when the core refuses the call: the tool did not run. */
export class LevyrailRefusal extends Error {
  override readonly name = "LevyrailRefusal";
}

export interface GatedResult<R, M> {
  /** The last round's result. */
  readonly result: R;
  /** `null`: the run is waiting (an approval, or a tool your client runs), so it has not ended. */
  readonly gate: GateResult | null;
  /** The whole history: the input, and every round's messages. */
  readonly messages: M[];
}

export interface LevyrailTools {
  readonly run: Run;
  /**
   * The tools for `generateText`, `streamText` or an agent. Each mapped tool is verified. Under
   * `unmapped: "block"`, each unmapped tool with an `execute` that is not `readOnly` refuses.
   * Every other tool is returned as it is. A mapped tool that this process does not run (no
   * `execute`, or executed by the provider) is a TypeError: its writes could not be seen. So is a
   * local tool caller that is mapped, or that "block" would refuse: the SDK swaps its `execute`.
   */
  wrap<T extends object>(tools: T): T;
  /**
   * Run, then the gate. While a `required` gate does not pass, run again from the history with
   * the gate's message as a user turn, until it passes or `maxGateRounds` is spent
   * (`LevyrailGateError`). A run ended by your `stopWhen` is not run again. After a gate result or
   * that error the handle has ended, and a further call throws; after `gate: null` it goes on.
   */
  runWithGate<M, R extends RunResultLike>(
    runner: (messages: M[]) => PromiseLike<R>,
    input: string | readonly M[],
  ): Promise<GatedResult<R, M>>;
  /**
   * The end of a streamed run: one gate, `LevyrailGateError` if `required` did not pass. It ends
   * the handle: a second call throws, as does one during `runWithGate`.
   */
  finish(): Promise<GateResult>;
}

type Execute = (input: unknown, options?: { toolCallId?: unknown }) => unknown;
type Json = null | string | number | boolean | Json[] | { [k: string]: Json };
interface Extra {
  providerOptions?: unknown;
}
/** The SDK's `ToolResultOutput`. */
type ModelOutput = Extra &
  (
    | { type: "text" | "error-text"; value: string }
    | { type: "json" | "error-json"; value: Json }
    | { type: "content"; value: unknown[] }
    | { type: "execution-denied"; reason?: string }
  );
interface ModelOutputArgs {
  toolCallId: string;
  input: unknown;
  output: unknown;
}
/** The members of the SDK's `Tool` this package touches. */
interface ToolLike {
  readonly execute?: unknown;
  readonly isProviderExecuted?: unknown;
  readonly experimental_toolCaller?: { readonly type?: unknown };
  readonly toModelOutput?: (args: ModelOutputArgs) => ModelOutput | PromiseLike<ModelOutput>;
}

const RUN_OPTION_NAMES: ReadonlySet<string> = new Set(["runId", "apiKey", "context"]);
/** Which run wrapped a tool, so that a tool is never verified (or refused) twice for one call. */
const wrappedBy = new WeakMap<object, Run>();

const isAsyncIterable = (x: unknown): x is AsyncIterable<unknown> =>
  typeof (x as { [Symbol.asyncIterator]?: unknown } | null | undefined)?.[Symbol.asyncIterator] ===
  "function";

/**
 * A failed call of the SDK's MCP client: it returns the server's result with `isError: true` and
 * does not throw. Only that whole shape: a tool's own result may have a field named `isError`.
 */
const isMcpFailure = (x: unknown): boolean =>
  typeof x === "object" &&
  x !== null &&
  (x as { isError?: unknown }).isError === true &&
  Array.isArray((x as { content?: unknown }).content);

/** What the SDK sends for a tool with no `toModelOutput` (its `createToolModelOutput`). */
function defaultOutput(output: unknown): ModelOutput {
  if (typeof output === "string") return { type: "text", value: output };
  const text = JSON.stringify(output) as string | undefined;
  return { type: "json", value: text === undefined ? null : (JSON.parse(text) as Json) };
}

/** The model sees the tool's own result and then the line. */
function withLine(out: ModelOutput, line: string): ModelOutput {
  switch (out.type) {
    case "text":
    case "error-text":
      return { ...out, value: `${out.value}\n\n${line}` };
    case "json":
      return { ...out, type: "text", value: `${JSON.stringify(out.value)}\n\n${line}` };
    case "error-json":
      return { ...out, type: "error-text", value: `${JSON.stringify(out.value)}\n\n${line}` };
    case "content":
      return { ...out, value: [...out.value, { type: "text", text: line }] };
    case "execution-denied":
      return { ...out, reason: out.reason === undefined ? line : `${out.reason}\n\n${line}` };
  }
}

/**
 * The same tool with some members replaced. A copy, never a change to the caller's tool; it keeps
 * what a spread would lose (the SDK marks some tools with a non-enumerable property).
 */
function withMembers(tool: object, members: Record<string, unknown>, run: Run): object {
  const own: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(tool);
  for (const [k, value] of Object.entries(members))
    own[k] = { value, enumerable: true, configurable: true, writable: true };
  const copy = Object.create(Object.getPrototypeOf(tool) as object | null, own) as object;
  wrappedBy.set(copy, run);
  return copy;
}

/**
 * One run of the AI SDK under Levyrail. `options` are the core's (`createVerifyAfter`), checked
 * once here; `source` is this package's and may not be set to another value.
 */
export function levyrailTools(
  options: VerifyAfterOptions,
  runOptions: RunOptions = {},
): LevyrailTools {
  if (options.source !== undefined && options.source !== SOURCE)
    throw new TypeError(`source is "${SOURCE}" for this package`);
  for (const k of Object.keys(runOptions))
    if (!RUN_OPTION_NAMES.has(k)) throw new TypeError(`unknown run option: ${k.slice(0, 40)}`);
  const run = createVerifyAfter({ ...options, source: SOURCE }).run(runOptions);
  const readOnly = new Set(options.readOnly ?? []);
  // read once, as the core reads it: a later change to the caller's object must not turn it off
  const blocking = options.unmapped === "block";
  /** The finished calls by the SDK's call id, for `toModelOutput`. */
  const finished = new Map<unknown, { name: string; call: Call; output: unknown }[]>();
  /** One handle is one run: a second one would pass on the first one's writes. */
  let state: "open" | "running" | "ended" = "open";
  const open = (): void => {
    if (state === "ended")
      throw new Error("this run has ended: make a new handle for the next one");
  };
  const claim = (to: "running" | "ended"): void => {
    open();
    if (state === "running") throw new Error("this handle is already running");
    state = to;
  };

  const done = async (
    name: string,
    call: Call,
    callId: unknown,
    output: unknown,
  ): Promise<void> => {
    if (isMcpFailure(output)) run.toolFailed(call);
    else await run.after(call, output);
    finished.set(callId, [...(finished.get(callId) ?? []), { name, call, output }]);
  };

  /** The call this output belongs to. Where a reused call id leaves a doubt, never a VERIFIED. */
  const callOf = (name: string, callId: unknown, output: unknown): Call | undefined => {
    const all = (finished.get(callId) ?? []).filter((e) => e.name === name);
    const same = all.filter((e) => Object.is(e.output, output));
    const pool = same.length > 0 ? same : all;
    return (pool.find((e) => e.call.outcome?.state !== "VERIFIED") ?? pool[0])?.call;
  };

  /** A tool that streams its output: every value is passed on, and the last one is the result. */
  async function* relay(name: string, call: Call, callId: unknown, values: AsyncIterable<unknown>) {
    let last: unknown;
    try {
      for await (const x of values) {
        last = x;
        yield x;
      }
    } catch (e) {
      run.toolFailed(call);
      throw e;
    }
    await done(name, call, callId, last);
  }

  const settle = async (
    name: string,
    call: Call,
    callId: unknown,
    pending: unknown,
  ): Promise<unknown> => {
    let result: unknown;
    try {
      result = await pending;
    } catch (e) {
      run.toolFailed(call);
      throw e;
    }
    await done(name, call, callId, result);
    return result;
  };

  /** `start` for a mapped tool, and for one that "block" refuses; `null` never comes back here. */
  const guarded =
    (name: string, tool: object, fn: Execute): Execute =>
    (input, o) => {
      const callId = o?.toolCallId;
      const started = run.start(name, input, { callId });
      // refused before it runs: the SDK gives the model this message as the tool's error
      if (started !== null && "kind" in started) throw new LevyrailRefusal(started.message);
      if (started === null) return fn.call(tool, input, o);
      let out: unknown;
      try {
        out = fn.call(tool, input, o);
      } catch (e) {
        run.toolFailed(started);
        throw e;
      }
      // the SDK looks for an async iterable before it awaits, so neither may become the other
      return isAsyncIterable(out)
        ? relay(name, started, callId, out)
        : settle(name, started, callId, out);
    };

  const modelOutput = (name: string, tool: ToolLike) => async (args: ModelOutputArgs) => {
    const call = callOf(name, args.toolCallId, args.output);
    let out: ModelOutput;
    if (tool.toModelOutput !== undefined) out = await tool.toModelOutput(args);
    else
      try {
        out = defaultOutput(args.output);
      } catch (e) {
        if (call === undefined) throw e;
        // a circular or BigInt result: no text of it, but the model still gets the verdict
        out = { type: "text", value: "(the tool's result has no JSON form)" };
      }
    // a call of an earlier run (its history sent again) is not on this ledger: no line for it
    return call === undefined ? out : withLine(out, run.line(call));
  };

  const wrapOne = (name: string, tool: unknown): unknown => {
    if (typeof tool !== "object" || tool === null) return tool;
    const by = wrappedBy.get(tool);
    if (by === run) return tool;
    if (by !== undefined)
      throw new TypeError(`wrap: "${name.slice(0, 80)}" is wrapped by another run already`);
    const { execute, isProviderExecuted, experimental_toolCaller: caller } = tool as ToolLike;
    // the SDK runs whatever has an `execute`: only a mapped tool must also not be the provider's
    const runs = typeof execute === "function";
    const mapped = run.isMapped(name);
    // the SDK replaces such a tool by what its caller binds, and the guard would be lost with it
    if ((mapped || (blocking && !readOnly.has(name))) && caller?.type === "local")
      throw new TypeError(
        `wrap: "${name.slice(0, 80)}" is a local tool caller: it cannot be guarded or verified`,
      );
    if (mapped) {
      if (!runs || isProviderExecuted === true)
        throw new TypeError(
          `wrap: "${name.slice(0, 80)}" is mapped but has no execute here: it cannot be verified`,
        );
      return withMembers(
        tool,
        {
          execute: guarded(name, tool, execute as Execute),
          toModelOutput: modelOutput(name, tool),
        },
        run,
      );
    }
    if (!blocking || readOnly.has(name) || !runs) return tool;
    return withMembers(tool, { execute: guarded(name, tool, execute as Execute) }, run);
  };

  return {
    run,
    wrap: <T extends object>(tools: T): T => {
      open();
      return Object.fromEntries(Object.entries(tools).map(([k, t]) => [k, wrapOne(k, t)])) as T;
    },
    async runWithGate<M, R extends RunResultLike>(
      runner: (messages: M[]) => PromiseLike<R>,
      input: string | readonly M[],
    ): Promise<GatedResult<R, M>> {
      claim("running");
      const user = (content: string) => ({ role: "user", content }) as M;
      let messages: M[] = typeof input === "string" ? [user(input)] : [...input];
      try {
        for (;;) {
          const result = await runner([...messages]);
          // a `streamText` result holds promises: its text is out already, so it has no outer loop
          if (!Array.isArray(result.responseMessages))
            throw new TypeError(
              "runWithGate: not a generateText result; for a stream use finish()",
            );
          messages = [...messages, ...(result.responseMessages as M[])];
          const { stoppedBy } = result;
          if (stoppedBy === "approval" || stoppedBy === "tool-without-execute")
            return { result, gate: null, messages };
          // the SDK's own step limit still applies (§2.4): a run it ended is not started again
          const gate = await run.gate({ canContinue: stoppedBy !== "stop-condition" });
          if (!gate.mustContinue) state = "ended";
          if (gate.exhausted) throw new LevyrailGateError(gate);
          if (!gate.mustContinue) return { result, gate, messages };
          messages.push(user(gate.message));
        }
      } finally {
        // it waits, or the SDK threw: the same run may go on from its messages
        if (state === "running") state = "open";
      }
    },
    async finish() {
      claim("ended");
      return run.finish();
    },
  };
}
