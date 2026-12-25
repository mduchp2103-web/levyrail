/**
 * `@levyrail/langchain`: the verify-after core (ADR-033) for LangChain and LangGraph. It holds no
 * verification logic of its own: every rule is the core's, in `@levyrail/sdk`.
 *
 * A callback handler can neither refuse a call nor change what the model reads, so `wrap` returns a
 * copy of each mapped tool with its own `invoke` and `call` (§2.1); everything else that runs a tool
 * (`batch`, a tool node, an agent) ends in one of the two. The copy asks the core's guard, runs the
 * tool once, gives the core what the tool's body returned, and adds the core's line of §2.5 to a
 * copy of the `ToolMessage` (or to a text). A run is continued by `runWithGate`, the outer loop, or
 * inside a LangGraph graph by `gateNode` and `gateEdge` (§2.4).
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

/** ADR-032 §3.2: this package's `external.source`, for LangGraph too. */
export const SOURCE = "langchain";

export interface RunOptions {
  /** The run's id, e.g. LangGraph's `thread_id`. Default: a random UUID. */
  readonly runId?: string;
  /** A per-run key (a multi-tenant host), used as given. */
  readonly apiKey?: string;
  /** Passed to each tool's `account(context)`. */
  readonly context?: unknown;
}

/** What a runner gives back: the whole history, or a LangGraph state that holds it. */
export type RunResultLike =
  readonly unknown[] | { readonly messages: readonly unknown[]; readonly __interrupt__?: unknown };

export interface GatedResult<R> {
  /** The last round's result. */
  readonly result: R;
  /** `null`: the run is paused (an interrupt, or a tool call with no answer): it has not ended. */
  readonly gate: GateResult | null;
  /** The last round's whole history. */
  readonly messages: unknown[];
}

/** The gate's message to the model, as a user turn (a message LangChain coerces). */
export interface GateMessage {
  role: "user";
  content: string;
}

export interface LevyrailTools {
  readonly run: Run;
  /**
   * The tools for `bindTools`, a `ToolNode` or an agent. Each mapped tool is verified. Under
   * `unmapped: "block"`, each unmapped tool that is not `readOnly` refuses. Every other tool is
   * returned as it is. A tool that cannot be verified (mapped) or refused (blocked) here, such as
   * one the provider runs, is a TypeError.
   */
  wrap<T>(tools: readonly T[]): T[];
  /**
   * Run, then the gate. While a `required` gate does not pass, run again from the history with
   * the gate's message as a user turn, until it passes or `maxGateRounds` is spent
   * (`LevyrailGateError`). `input` is a text, the messages, or anything else your runner takes
   * (a LangGraph `Command` that resumes a paused run). After a gate result or that error the
   * handle has ended, and a further call throws; after `gate: null` it goes on.
   */
  runWithGate<I, R extends RunResultLike>(
    runner: (input: I) => PromiseLike<R>,
    input: string | I,
  ): Promise<GatedResult<R>>;
  /**
   * A LangGraph node to put before the end. It adds the gate's message to `messages` when the run
   * must continue, and throws `LevyrailGateError` when no round is left. Otherwise it ends the
   * handle, unless `runWithGate` runs the graph.
   */
  readonly gateNode: () => Promise<{ messages: GateMessage[] }>;
  /** The conditional edge after `gateNode`: back to `agent` while the run must continue. */
  gateEdge<A extends string, E extends string = "__end__">(agent: A, end?: E): () => A | E;
  /**
   * The end of a streamed run: one gate, `LevyrailGateError` if `required` did not pass. It ends
   * the handle: a second call throws, as does one during `runWithGate`.
   */
  finish(): Promise<GateResult>;
}

type Method = (...args: unknown[]) => unknown;
/** The members of LangChain's `StructuredTool` (`@langchain/core` 1.5.7) this package touches. */
interface ToolLike {
  readonly name: string;
  readonly description?: unknown;
  readonly schema?: unknown;
  readonly responseFormat?: unknown;
  readonly invoke: Method;
  readonly call: Method;
  readonly _call: Method;
}
/** The members of LangChain's `ToolMessage` this package touches. */
interface MessageLike {
  readonly content: unknown;
  readonly lc_kwargs: object;
}

const RUN_OPTION_NAMES: ReadonlySet<string> = new Set(["runId", "apiKey", "context"]);
/** What a graph throws through a tool to stop now and run it again later (`langgraph` 1.8.2). */
const PAUSES: ReadonlySet<unknown> = new Set(["GraphInterrupt", "NodeInterrupt", "GraphDrained"]);
/** Which run wrapped a tool, so that a tool is never verified (or refused) twice for one call. */
const wrappedBy = new WeakMap<object, Run>();

type Fields = Record<string, unknown>;
const fieldsOf = (x: unknown): Fields => (typeof x === "object" && x !== null ? (x as Fields) : {});
const nameOf = (e: unknown): unknown => fieldsOf(e).name;

/** The same object with some members replaced: a copy, never a change to the caller's object. */
function copyWith<T extends object>(x: T, members: Fields): T {
  const own: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(x);
  for (const [k, value] of Object.entries(members))
    own[k] = { value, enumerable: true, configurable: true, writable: true };
  return Object.create(Object.getPrototypeOf(x) as object | null, own) as T;
}

const isToolMessage = (x: unknown): x is MessageLike => {
  const m = fieldsOf(x);
  return m.lc_direct_tool_output === true && typeof m.tool_call_id === "string";
};
/** A message keeps what it is serialised from in `lc_kwargs`, so a copy needs its own. */
const copyMessage = (m: MessageLike, members: Fields): MessageLike =>
  copyWith(m, { ...members, lc_kwargs: { ...m.lc_kwargs, ...members } });

/**
 * A failure that the tool returned and did not throw: a `ToolMessage` with status `error`, or an
 * MCP server's result with `isError: true` and its content list. Only those whole shapes: a tool's
 * own result may have a field with one of these names.
 */
const isFailure = (x: unknown): boolean =>
  isToolMessage(x)
    ? fieldsOf(x).status === "error"
    : fieldsOf(x).isError === true && Array.isArray(fieldsOf(x).content);

/** The model sees the tool's own result and then the line. Only a message or a text has room. */
function withLine(out: unknown, line: string): unknown {
  if (typeof out === "string") return `${out}\n\n${line}`;
  if (!isToolMessage(out)) return out;
  const content = Array.isArray(out.content)
    ? [...(out.content as unknown[]), { type: "text", text: line }]
    : `${String(out.content)}\n\n${line}`;
  return copyMessage(out, { content });
}

/** The arguments and the call id, from a ToolCall, or plain arguments and the config's `toolCall`. */
function readCall(input: unknown, config: unknown): { args: unknown; callId: unknown } {
  const { type, args, id } = fieldsOf(input);
  if (type === "tool_call") return { args, callId: id };
  return { args: input, callId: fieldsOf(fieldsOf(config).toolCall).id };
}

/**
 * The core's refusal as the tool's result; the tool does not run. For a ToolCall the model needs a
 * `ToolMessage`, and LangChain's own `call` makes it (the one nearest the root, so no override of a
 * subclass runs), around a body that only returns the message. A runnable made a tool has no `call`
 * and never gives a `ToolMessage`: its refusal is the text, as its result would be.
 */
async function refusal(tool: object, callId: unknown, message: string): Promise<unknown> {
  let call: Method | undefined;
  for (let p: object | null = tool; p !== null; p = Object.getPrototypeOf(p) as object | null)
    if (Object.hasOwn(p, "call")) call = (p as ToolLike).call;
  if (typeof callId !== "string" || callId === "" || call === undefined) return message;
  const stub = copyWith(tool, {
    _call: () => message,
    schema: {},
    responseFormat: "content",
    callbacks: undefined,
  });
  const out = await call.call(stub, { type: "tool_call", id: callId, args: {} });
  return isToolMessage(out) ? copyMessage(out, { status: "error" }) : message;
}

const sameJson = (a: unknown, b: unknown): boolean => {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false; // not told apart, so not the same: the core's guard then refuses it
  }
};

/** An interrupt, a breakpoint before the tools, or a call that this process does not answer. */
function isPaused(result: RunResultLike, messages: readonly unknown[]): boolean {
  if (Array.isArray(fieldsOf(result).__interrupt__)) return true;
  const answered = new Set<unknown>();
  let i = messages.length - 1;
  for (; fieldsOf(messages[i]).tool_call_id !== undefined; i -= 1)
    answered.add(fieldsOf(messages[i]).tool_call_id);
  const calls = fieldsOf(messages[i]).tool_calls;
  return Array.isArray(calls) && calls.some((c) => !answered.has(fieldsOf(c).id));
}

/**
 * One run of LangChain or LangGraph under Levyrail. `options` are the core's (`createVerifyAfter`),
 * checked once here; `source` is this package's and may not be set to another value.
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
  /** Calls that a graph paused inside the tool. Not failed: LangGraph runs the tool again. */
  const paused = new Set<{ call: Call; tool: string; args: unknown; callId: unknown }>();

  /** The resumed call takes the place of its paused entry, which the guard would call a repeat. */
  const resume = (tool: string, args: unknown, callId: unknown): void => {
    for (const p of paused)
      if (p.tool === tool && p.callId === callId && sameJson(p.args, args)) {
        paused.delete(p);
        run.calls.splice(run.calls.indexOf(p.call), 1);
        return;
      }
  };

  const guarded = (tool: ToolLike, copy: () => object, method: "invoke" | "call") =>
    async function (...given: unknown[]): Promise<unknown> {
      const { args, callId } = readCall(given[0], given[1]);
      resume(tool.name, args, callId);
      const started = run.start(tool.name, args, { callId });
      if (started !== null && "kind" in started) return refusal(tool, callId, started.message);
      if (started === null) return tool[method](...given);

      let body: { returned: unknown } | undefined;
      const _call = async (...a: unknown[]): Promise<unknown> => {
        const out = await tool._call(...a);
        const generator = fieldsOf(out) as Partial<AsyncGenerator>;
        // as LangChain tells a generator: it reads it to its end, and the value is what it returns
        if (typeof generator.next !== "function") {
          body = { returned: out };
          return out;
        }
        return {
          next: async () => {
            const step = await (out as AsyncGenerator).next();
            if (step.done === true) body = { returned: step.value };
            return step;
          },
          return: (x: unknown) => generator.return?.(x),
        };
      };
      // this call's own view of the tool: LangChain's `invoke` and `call`, ending in `_call` above
      const view = copyWith(Object.create(copy()) as object, {
        invoke: tool.invoke,
        call: tool.call,
        _call,
      }) as ToolLike;
      let out: unknown;
      try {
        out = await view[method](...given);
      } catch (e) {
        if (PAUSES.has(nameOf(e))) paused.add({ call: started, tool: tool.name, args, callId });
        else run.toolFailed(started);
        throw e;
      }
      const returned = body?.returned;
      const parts =
        tool.responseFormat === "content_and_artifact" && Array.isArray(returned)
          ? (returned as unknown[])
          : [returned];
      if (body === undefined || parts.some(isFailure)) run.toolFailed(started);
      else await run.after(started, returned);
      return withLine(out, run.line(started));
    };

  const wrapOne = (tool: unknown): unknown => {
    const t = fieldsOf(tool);
    // a provider's tool is a plain object, named by its `name`, its function's name or its `type`
    const name = t.name ?? fieldsOf(t.function).name ?? t.type;
    const by = wrappedBy.get(t);
    if (by === run) return tool;
    const shown = `"${String(name).slice(0, 80)}"`;
    if (by !== undefined) throw new TypeError(`wrap: ${shown} is wrapped by another run already`);
    const mapped = typeof name === "string" && run.isMapped(name);
    if (!mapped && (!blocking || (typeof name === "string" && readOnly.has(name)))) return tool;
    const has = (m: string) => typeof t[m] === "function";
    if (typeof t.name !== "string" || !has("invoke") || (mapped && !(has("call") && has("_call"))))
      throw new TypeError(
        `wrap: ${shown} is not a tool that LangChain runs here: it cannot be ` +
          (mapped ? "verified" : "blocked. List it in readOnly, or leave it out"),
      );
    const inner = t as unknown as ToolLike;
    const copy: object = copyWith(inner, {
      // read here: a subclass may keep them behind a getter on its private state
      description: inner.description,
      schema: inner.schema,
      invoke: guarded(inner, () => copy, "invoke"),
      ...(has("call") ? { call: guarded(inner, () => copy, "call") } : {}),
    });
    wrappedBy.set(copy, run);
    return copy;
  };

  return {
    run,
    wrap: <T>(tools: readonly T[]): T[] => {
      open();
      return tools.map((t) => wrapOne(t) as T);
    },
    async runWithGate<I, R extends RunResultLike>(
      runner: (input: I) => PromiseLike<R>,
      input: string | I,
    ): Promise<GatedResult<R>> {
      claim("running");
      const user = (content: string): GateMessage => ({ role: "user", content });
      const first: unknown = typeof input === "string" ? [user(input)] : input;
      let next = (Array.isArray(first) ? [...(first as unknown[])] : first) as I;
      try {
        for (;;) {
          const result = await runner(next);
          const history: unknown = Array.isArray(result) ? result : fieldsOf(result).messages;
          // a stream's text is out already, and its tools may still run: it has no outer loop
          if (!Array.isArray(history))
            throw new TypeError(
              "runWithGate: no messages in the result; for a stream use finish()",
            );
          const messages = [...(history as unknown[])];
          if (isPaused(result, messages)) return { result, gate: null, messages };
          const gate = await run.gate();
          if (gate.exhausted) throw new LevyrailGateError(gate);
          if (!gate.mustContinue) {
            state = "ended";
            return { result, gate, messages };
          }
          next = [...messages, user(gate.message)] as I;
        }
      } catch (e) {
        let error = e;
        // only LangGraph's own step limit is the gate's to answer; any other error is as it was
        if (nameOf(e) === "GraphRecursionError") {
          const g = await run.gate({ canContinue: false });
          if (g.exhausted) error = Object.assign(new LevyrailGateError(g), { cause: e });
        }
        // this run's own gate, here or in a gate node; a subagent's gate does not end this run
        if (error instanceof LevyrailGateError && error.result === run.gateResult) state = "ended";
        throw error;
      } finally {
        // it is paused, or the runner threw: the same run may go on
        if (state === "running") state = "open";
      }
    },
    gateNode: async () => {
      open();
      const gate = await run.gate();
      if (!gate.mustContinue && state === "open") state = "ended";
      if (gate.exhausted) throw new LevyrailGateError(gate);
      return { messages: gate.mustContinue ? [{ role: "user", content: gate.message }] : [] };
    },
    gateEdge:
      <A extends string, E extends string = "__end__">(agent: A, end = "__end__" as E) =>
      (): A | E => {
        // never an end that no gate allowed
        if (run.gateResult === null) throw new TypeError("gateEdge: no gate ran before this edge");
        return run.gateResult.mustContinue ? agent : end;
      },
    async finish() {
      claim("ended");
      return run.finish();
    },
  };
}
