// Whole runs with LangChain's fake chat model: the outer loop on a hand-written LangChain loop and
// on LangGraph's agent, the gate node inside a LangGraph graph, pauses, limits and streams.
import type { BaseMessage, BaseMessageLike } from "@langchain/core/messages";
import type { FakeBuiltModel } from "@langchain/core/testing";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { Command, MemorySaver, MessagesAnnotation, START } from "@langchain/langgraph";
import { StateGraph, interrupt } from "@langchain/langgraph";
import { LevyrailError, LevyrailGateError, LevyrailNetworkError } from "@levyrail/sdk";
import { describe, expect, it, vi } from "vitest";
import type { LevyrailTools } from "../src/index.js";
import {
  given,
  graphAgent,
  handle,
  id,
  model,
  nf,
  pageTool,
  plainAgent,
  port,
  reading,
  toolCall,
  v,
  verified,
  wrapOne,
  write,
} from "./helpers.js";

const writeA = () => [toolCall("A", "c1")];

describe("runWithGate on plain LangChain (§2.4; §4 cases 1, 2, 3, 5, 6, 11, 18)", () => {
  it("a VERIFIED write passes: the model saw the line, and messages is the whole history", async () => {
    const lr = handle(port({ A: [v("VERIFIED", 1)] }).p);
    const m = model(writeA(), "done");
    const out = await lr.runWithGate(plainAgent(m, lr.wrap([pageTool().t])), "make a page");
    expect(out.gate).toMatchObject({ passed: true, verificationIds: [id(1)] });
    expect(given(m, 1)).toContain(verified(1));
    expect((out.messages as BaseMessage[]).map((x) => x.type)).toEqual([
      "human",
      "ai",
      "tool",
      "ai",
    ]);
    expect(out.result).toEqual(out.messages);
  });

  it("a MISMATCH: runs again with the history and the gate's message, and the fix passes", async () => {
    const { p, sent } = port({ A: [v("MISMATCH", 1, "title"), v("VERIFIED", 2)] });
    const lr = handle(p);
    const m = model(writeA(), "done", "fixed it");
    const input: BaseMessageLike[] = [["user", "make a page"]];
    const out = await lr.runWithGate(plainAgent(m, lr.wrap([pageTool().t])), input);
    expect(out.gate).toMatchObject({ passed: true, round: 2 });
    expect(given(m, 2)).toMatch(/make a page[^]*done[^]*differs at the source/);
    expect(input).toHaveLength(1);
    expect(sent[0]?.key).not.toBe(sent[1]?.key);
  });

  it.each(["MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"])(
    "%s for good: LevyrailGateError after maxGateRounds; the tool ran once",
    async (verdict) => {
      const lr = handle(port({ A: [1, 2, 3].map((n) => v(verdict, n, "title")) }).p);
      const { t, ran } = pageTool();
      const m = model(writeA(), "done", "done", "done");
      await expect(lr.runWithGate(plainAgent(m, lr.wrap([t])), "go")).rejects.toBeInstanceOf(
        LevyrailGateError,
      );
      expect([ran.length, m.callCount]).toEqual([1, 4]);
    },
  );

  it("a stored verdict stays the outcome when the next attempts get no answer, under open", async () => {
    const quota = { status: 429, code: "quota_exceeded", retryable: false, attempts: 1 };
    const net = { timedOut: false, outcomeUnknown: true, attempts: 3 };
    for (const e of [new LevyrailError(quota), new LevyrailNetworkError(net)])
      for (const verdict of ["NOT_FOUND", "MISMATCH", "PENDING", "UNVERIFIABLE"]) {
        const lr = handle(port({ A: [v(verdict, 1, "title"), e, e] }).p, { onNoVerdict: "open" });
        const run = plainAgent(model(writeA(), "done", "done", "done"), lr.wrap([pageTool().t]));
        await expect(lr.runWithGate(run, "go")).rejects.toBeInstanceOf(LevyrailGateError);
        expect(lr.run.calls[0]?.outcome).toMatchObject({ state: verdict });
      }
  });

  it("report returns the failed gate after one run; off has no gate", async () => {
    for (const [gate, passed] of [
      ["report", false],
      ["off", true],
    ] as const) {
      const lr = handle(port({ A: [nf(1)] }).p, { gate });
      const m = model(writeA(), "done");
      const out = await lr.runWithGate(plainAgent(m, lr.wrap([pageTool().t])), "go");
      expect(out.gate).toMatchObject({ mode: gate, passed });
      expect(m.callCount).toBe(2);
    }
  });

  it("a 202 leaves READING; the gate reads the verdict and passes", async () => {
    const lr = handle(port({ A: [reading(1)] }, [v("VERIFIED", 1)]).p);
    const m = model(writeA(), "done");
    const out = await lr.runWithGate(plainAgent(m, lr.wrap([pageTool().t])), "go");
    expect(out.gate?.passed).toBe(true);
    expect(given(m, 1)).toContain("NOT CONFIRMED");
  });

  it("minVerified 1: a write only through an unmapped tool does not pass", async () => {
    const lr = handle(port({}).p, { maxGateRounds: 0 });
    const { t, ran } = pageTool(undefined, { name: "make_page" });
    const m = model([toolCall("A", "c1", "make_page")], "done");
    await expect(lr.runWithGate(plainAgent(m, lr.wrap([t])), "go")).rejects.toMatchObject({
      result: { verified: 0, calls: [] },
    });
    expect(ran).toHaveLength(1);
  });

  it("an error of the runner is that error, even while the gate is failing", async () => {
    const lr = handle(port({ A: [nf(1)] }).p);
    const m = model(writeA()).respond(new Error("model 500"));
    const run = plainAgent(m, lr.wrap([pageTool().t]));
    await expect(lr.runWithGate(run, "go")).rejects.toThrow("model 500");
    expect(lr.run.gateResult).toBeNull();
  });

  it("a call that nobody answered (your client's tool): gate null", async () => {
    const lr = handle(port({}).p);
    const half = async (messages: BaseMessageLike[]) => {
      const calls = [toolCall("A", "c1"), toolCall("B", "c2", "confirm")];
      const history = [...messages, await model(calls).invoke("x")];
      return [...history, { type: "tool", tool_call_id: "c1", content: "ok" }];
    };
    expect((await lr.runWithGate(half, "go")).gate).toBeNull();
    expect(lr.run.gateResult).toBeNull();
  });
});

describe("what counts as paused", () => {
  it("not a history that ends with answered calls: the gate runs", async () => {
    const lr = handle(port({}).p, { gate: "report" });
    const all = async (messages: BaseMessageLike[]) => {
      const history = [...messages, await model([toolCall("A", "c1", "x")]).invoke("x")];
      return [...history, { type: "tool", tool_call_id: "c1", content: "ok" }];
    };
    expect((await lr.runWithGate(all, "go")).gate?.passed).toBe(false);
  });
});

describe("runWithGate on a LangGraph agent", () => {
  it("runs again on the same thread: the history is not doubled", async () => {
    const lr = handle(port({ A: [v("MISMATCH", 1, "title"), v("VERIFIED", 2)] }).p);
    const m = model(writeA(), "done", "fixed it");
    const g = graphAgent(m, lr.wrap([pageTool().t]), { checkpointer: new MemorySaver() });
    const config = { configurable: { thread_id: "t1" } };
    const out = await lr.runWithGate(
      (messages: BaseMessageLike[]) => g.invoke({ messages }, config),
      "make a page",
    );
    expect(out.gate?.passed).toBe(true);
    expect(out.result.messages).toHaveLength(6);
    expect(given(m, 2).match(/make a page/g)).toHaveLength(1);
  });

  it("the recursion limit: one LevyrailGateError with its cause, and no second run", async () => {
    const run = async (answer: unknown) => {
      const lr = handle(port({ A: [answer] }).p);
      const m = model(writeA(), "done");
      const g = graphAgent(m, lr.wrap([pageTool().t]));
      const e: unknown = await lr
        .runWithGate(
          (messages: BaseMessageLike[]) => g.invoke({ messages }, { recursionLimit: 2 }),
          "go",
        )
        .catch((x: unknown) => x);
      expect(m.callCount).toBe(1);
      return e;
    };
    const failed = await run(nf(1));
    expect(failed).toBeInstanceOf(LevyrailGateError);
    expect((failed as Error).cause).toMatchObject({ name: "GraphRecursionError" });
    expect(await run(v("VERIFIED", 1))).toMatchObject({ name: "GraphRecursionError" });
  });

  it("a stream is refused before any gate", async () => {
    const lr = handle(port({ A: [v("VERIFIED", 1)] }).p, { minVerified: 0 });
    const g = graphAgent(model(writeA(), "done"), lr.wrap([pageTool().t]));
    const streamed = (messages: BaseMessageLike[]) => g.stream({ messages });
    await expect(lr.runWithGate(streamed as never, "go")).rejects.toThrow(/finish\(\)/);
    expect(lr.run.gateResult).toBeNull();
  });
});

describe("a pause for a person", () => {
  const config = { configurable: { thread_id: "t1" } };
  /** A tool that asks before it writes, as LangGraph's guide shows it. */
  const asking = () => {
    const wrote: string[] = [];
    const { t } = pageTool(({ title }) => {
      if (interrupt(`write ${title}?`) !== "yes") throw new Error("not approved");
      wrote.push(title);
      return { id: "p1" };
    });
    return { t, wrote };
  };
  const setup = (lr: LevyrailTools, t: StructuredToolInterface, o: object = {}) => {
    const m = model(writeA(), "done", "done", "done");
    const g = graphAgent(m, lr.wrap([t]), { checkpointer: new MemorySaver(), ...o });
    const runner = (input: BaseMessageLike[] | Command) =>
      g.invoke(Array.isArray(input) ? { messages: input } : (input as never), config);
    return { m, runner };
  };

  it("an interrupt in the tool: gate null; the approved call then runs once and is verified", async () => {
    const { p, sent } = port({ A: [v("VERIFIED", 1)] });
    const lr = handle(p);
    const { t, wrote } = asking();
    const { m, runner } = setup(lr, t);
    const first = await lr.runWithGate(runner, "go");
    expect([first.gate, wrote.length, sent.length]).toEqual([null, 0, 0]);
    // paused is not done: a gate now does not pass
    expect((await lr.run.gate({ canContinue: false })).passed).toBe(false);
    const second = await lr.runWithGate(runner, new Command({ resume: "yes" }));
    expect(second.gate).toMatchObject({ passed: true, calls: [{ state: "VERIFIED" }] });
    expect([wrote.length, sent.length]).toEqual([1, 1]);
    expect(given(m, 1)).toContain(verified(1));
  });

  it("refused by the person: the tool failed, nothing is sent, and the gate does not pass", async () => {
    const { p, sent } = port({});
    const lr = handle(p, { maxGateRounds: 0 });
    const { t, wrote } = asking();
    const { runner } = setup(lr, t);
    await lr.runWithGate(runner, "go");
    const end = lr.runWithGate(runner, new Command({ resume: "no" }));
    await expect(end).rejects.toMatchObject({ result: { calls: [{ reason: "tool_failed" }] } });
    expect([wrote.length, sent.length]).toEqual([0, 0]);
  });

  it.each([
    ["not verified is refused", nf(2), ["B"], "already called"],
    // LangGraph's own replay, which the README states: a VERIFIED write is no repeat to the guard
    ["VERIFIED writes again", v("VERIFIED", 2), ["B", "B"], "VERIFIED"],
  ])(
    "resumed, LangGraph runs a paused call's sibling again: one %s",
    async (_n, answer, b2, text) => {
      const { p } = port({ A: [v("VERIFIED", 1)], B: [answer, v("VERIFIED", 3)] });
      const lr = handle(p, { gate: "report" });
      const asks = asking();
      const { t: other, ran } = pageTool();
      const [ask, b] = lr.wrap([asks.t, other]);
      const g = new StateGraph(MessagesAnnotation)
        .addNode("tools", async () => ({
          messages: (await Promise.all([
            ask?.invoke(toolCall("A", "c1")),
            b?.invoke(toolCall("B", "c2")),
          ])) as BaseMessage[],
        }))
        .addEdge(START, "tools")
        .compile({ checkpointer: new MemorySaver() });
      await g.invoke({ messages: [] }, config);
      await vi.waitUntil(() => lr.run.calls[1]?.outcome);
      const out = await g.invoke(new Command({ resume: "yes" }), config);
      expect([asks.wrote, ran]).toEqual([["A"], b2]);
      expect(out.messages.map((x) => x.text)).toEqual([
        expect.stringContaining(verified(1)),
        expect.stringContaining(text),
      ]);
    },
  );

  it("two calls paused at once, resumed one by one: each takes its own place, both are verified", async () => {
    const { p } = port({ A: [v("VERIFIED", 1)], B: [v("VERIFIED", 2)] });
    const lr = handle(p, { minVerified: 2 });
    const { t, wrote } = asking();
    const [w] = lr.wrap([t]);
    const both = new StateGraph(MessagesAnnotation)
      .addNode("a", async () => ({ messages: [String(await w?.invoke({ title: "A" }))] }))
      .addNode("b", async () => ({ messages: [String(await w?.invoke({ title: "B" }))] }))
      .addEdge(START, "a")
      .addEdge(START, "b")
      .compile({ checkpointer: new MemorySaver() });
    const paused = (await both.invoke({ messages: [] }, config)) as unknown as {
      __interrupt__: { id: string }[];
    };
    expect(paused.__interrupt__).toHaveLength(2);
    const [a, b] = paused.__interrupt__;
    await both.invoke(new Command({ resume: { [b?.id ?? ""]: "yes" } }), config);
    expect(wrote).toEqual(["B"]);
    expect((await lr.run.gate({ canContinue: false })).passed).toBe(false);
    await both.invoke(new Command({ resume: { [a?.id ?? ""]: "yes" } }), config);
    expect(wrote).toEqual(["B", "A"]);
    expect(await lr.finish()).toMatchObject({ passed: true, verified: 2 });
    expect(lr.run.calls).toHaveLength(2);
  });

  it.each(["interruptBefore", "interruptAfter"])(
    "a breakpoint (%s) at the tools: gate null, although nothing was thrown",
    async (at) => {
      const lr = handle(port({ A: [v("VERIFIED", 1)] }).p);
      const { runner } = setup(lr, pageTool().t, { [at]: ["tools"] });
      expect((await lr.runWithGate(runner, "go")).gate).toBeNull();
      expect(lr.run.gateResult).toBeNull();
    },
  );
});

describe("the gate node in a LangGraph graph (§2.1, §2.4; §4 case 17)", () => {
  const graph = (lr: LevyrailTools, m: FakeBuiltModel) =>
    graphAgent(m, lr.wrap([pageTool().t]), { gate: lr });
  const go = { messages: [["user", "go"]] as BaseMessageLike[] };

  it("a pass goes to the end and adds nothing", async () => {
    const lr = handle(port({ A: [v("VERIFIED", 1)] }).p);
    const out = await graph(lr, model(writeA(), "done")).invoke(go);
    expect(out.messages.at(-1)?.text).toBe("done");
    expect(lr.run.gateResult?.passed).toBe(true);
  });

  it("a MISMATCH goes back to the agent with the gate's message, and the fix passes", async () => {
    const lr = handle(port({ A: [v("MISMATCH", 1, "title"), v("VERIFIED", 2)] }).p);
    const m = model(writeA(), "done", "fixed it");
    const out = await graph(lr, m).invoke(go);
    expect(given(m, 2)).toContain("differs at the source");
    expect(out.messages.map((x) => x.type)).toEqual(["human", "ai", "tool", "ai", "human", "ai"]);
    expect(lr.run.gateResult).toMatchObject({ passed: true, round: 2 });
  });

  it("never passes: the graph ends with LevyrailGateError; report ends as the model wrote it", async () => {
    const m = model(writeA(), "done", "done", "done");
    const end = graph(handle(port({ A: [nf(1), nf(2), nf(3)] }).p), m).invoke(go);
    await expect(end).rejects.toBeInstanceOf(LevyrailGateError);
    expect(m.callCount).toBe(4);
    const lr = handle(port({ A: [nf(1)] }).p, { gate: "report" });
    const out = await graph(lr, model(writeA(), "done")).invoke(go);
    expect(out.messages.at(-1)?.text).toBe("done");
    expect(lr.run.gateResult?.passed).toBe(false);
  });

  it("streamed: the text is out, then the stream ends with LevyrailGateError", async () => {
    const lr = handle(port({ A: [nf(1)] }).p, { maxGateRounds: 0 });
    const seen: string[] = [];
    const read = async () => {
      const stream = await graph(lr, model(writeA(), "done")).stream(go, { streamMode: "values" });
      for await (const s of stream) seen.push(s.messages.at(-1)?.text ?? "");
    };
    await expect(read()).rejects.toBeInstanceOf(LevyrailGateError);
    expect(seen).toContain("done");
  });

  it("the recursion limit in such a graph, through runWithGate: one LevyrailGateError", async () => {
    const lr = handle(port({ A: [nf(1), nf(2)] }).p);
    const g = graph(lr, model(writeA(), "done", "done", "done"));
    const runner = (messages: BaseMessageLike[]) => g.invoke({ messages }, { recursionLimit: 5 });
    await expect(lr.runWithGate(runner, "go")).rejects.toMatchObject({
      name: "LevyrailGateError",
      cause: { name: "GraphRecursionError" },
    });
  });

  it("a stream with no gate node: finish() after it throws, or returns the pass", async () => {
    for (const [answer, passed] of [
      [v("VERIFIED", 1), true],
      [nf(1), false],
    ] as const) {
      const lr = handle(port({ A: [answer] }).p);
      const g = graphAgent(model(writeA(), "done"), [wrapOne(lr, pageTool().t)]);
      const chunks: unknown[] = [];
      for await (const x of await g.stream(go)) chunks.push(x);
      expect([chunks.length, lr.run.gateResult]).toEqual([3, null]);
      if (passed) expect((await lr.finish()).passed).toBe(true);
      else await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
    }
  });
});

describe("one handle is one run", () => {
  const ended = /has ended/;
  const setup = (answer: unknown = v("VERIFIED", 1), o: Record<string, unknown> = {}) => {
    const lr = handle(port({ A: [answer] }).p, o);
    const m = model(writeA(), "done", "done", "done");
    return { lr, m, run: plainAgent(m, lr.wrap([pageTool().t])) };
  };

  it("a second run never passes on the first one's write", async () => {
    const { lr, m, run } = setup();
    expect((await lr.runWithGate(run, "go")).gate?.passed).toBe(true);
    await expect(lr.runWithGate(run, "again")).rejects.toThrow(ended);
    await expect(lr.finish()).rejects.toThrow(ended);
    expect(() => lr.wrap([])).toThrow(ended);
    expect(m.callCount).toBe(2);
  });

  it("nor after a failed gate, or a finish()", async () => {
    const failed = setup(nf(1), { maxGateRounds: 0 });
    await expect(failed.lr.runWithGate(failed.run, "go")).rejects.toBeInstanceOf(LevyrailGateError);
    await expect(failed.lr.runWithGate(failed.run, "go")).rejects.toThrow(ended);
    const { lr, run } = setup(undefined, { minVerified: 0 });
    await lr.finish();
    await expect(lr.finish()).rejects.toThrow(ended);
    await expect(lr.runWithGate(run, "go")).rejects.toThrow(ended);
  });

  it("nor at once: the second is refused, and the first goes on", async () => {
    const { lr, run } = setup();
    const first = lr.runWithGate(run, "go");
    await expect(lr.runWithGate(run, "go")).rejects.toThrow(/already running/);
    await expect(lr.finish()).rejects.toThrow(/already running/);
    expect((await first).gate?.passed).toBe(true);
  });

  it("nor through the gate node, alone or inside runWithGate", async () => {
    const at = (answer: unknown) => {
      const lr = handle(port({ A: [answer] }).p, { maxGateRounds: 0 });
      const g = graphAgent(model(writeA(), "done", "done"), lr.wrap([pageTool().t]), { gate: lr });
      return { lr, go: (messages: BaseMessageLike[]) => g.invoke({ messages }) };
    };
    const alone = at(v("VERIFIED", 1));
    await alone.go([["user", "go"]]);
    await expect(alone.go([["user", "again"]])).rejects.toThrow(ended);
    const inside = at(v("VERIFIED", 1));
    expect((await inside.lr.runWithGate(inside.go, "go")).gate?.passed).toBe(true);
    const failed = at(nf(1));
    await expect(failed.lr.runWithGate(failed.go, "go")).rejects.toBeInstanceOf(LevyrailGateError);
    await expect(failed.lr.runWithGate(failed.go, "go")).rejects.toThrow(ended);
  });

  it("a gate node that passes inside runWithGate does not end the handle before its loop does", async () => {
    const lr = handle(port({ A: [v("VERIFIED", 1)] }).p);
    const w = lr.wrap([pageTool().t])[0] as StructuredToolInterface;
    const { gate } = await lr.runWithGate(async (messages: BaseMessageLike[]) => {
      await write(w, "A", "c1");
      await lr.gateNode();
      await lr.gateNode();
      return messages;
    }, "go");
    expect(gate?.passed).toBe(true);
  });

  it("a run that the runner's own error stopped may go on, a subagent's gate too", async () => {
    const { lr, run } = setup();
    const down = () => Promise.reject(new Error("model down"));
    await expect(lr.runWithGate(down, "go")).rejects.toThrow("model down");
    const subagent = () => handle(port({}).p).finish() as never;
    await expect(lr.runWithGate(subagent, "go")).rejects.toBeInstanceOf(LevyrailGateError);
    expect((await lr.runWithGate(run, "go")).gate?.passed).toBe(true);
  });

  it("each round's runner gets its own copy of the messages", async () => {
    const lr = handle(port({}).p, { maxGateRounds: 1 });
    const input = [["user", "go"]];
    const lengths: number[] = [];
    const runner = (messages: unknown[]) => {
      lengths.push(messages.length);
      const history = [...messages];
      messages.length = 0;
      return Promise.resolve(history);
    };
    await expect(lr.runWithGate(runner, input)).rejects.toBeInstanceOf(LevyrailGateError);
    expect([lengths, input.length]).toEqual([[1, 2], 1]);
  });
});
