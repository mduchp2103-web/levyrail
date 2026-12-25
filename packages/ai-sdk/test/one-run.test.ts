// What must not get past a handle: a local tool caller (the SDK swaps its `execute`), a tool the SDK
// runs whatever its flag says, a second run on the first run's writes, a verdict of another tool.
import { LevyrailGateError } from "@levyrail/sdk";
import { experimental_toolCaller, tool, type ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { handle, pageTool, port, setup, use, v } from "./helpers.js";

const write = (title: string, callId: string) => use("create_page", { title }, callId);
const local = () =>
  experimental_toolCaller(pageTool().t, { type: "local", bind: () => pageTool().t });

describe("a local tool caller", () => {
  it("is a TypeError when it is mapped, or when block would refuse it", () => {
    expect(() => handle(port([]).p).wrap({ create_page: local() })).toThrow(/tool caller/);
    const block = handle(port([]).p, { unmapped: "block" });
    expect(() => block.wrap({ code: local() })).toThrow(/tool caller/);
  });

  it("is left as it is when it is readOnly, or nothing is blocked", () => {
    const code = local();
    const block = handle(port([]).p, { unmapped: "block", readOnly: ["code"] });
    expect(block.wrap({ code }).code).toBe(code);
    expect(handle(port([]).p).wrap({ code }).code).toBe(code);
  });
});

it("block refuses a tool with an execute, also one marked as the provider's: the SDK would run it", async () => {
  const { t, ran } = pageTool();
  const hosted = { ...t, isProviderExecuted: true } as unknown as typeof t;
  const lr = handle(port([]).p, { unmapped: "block", gate: "off" });
  const s = setup(lr, [[use("hosted", { title: "A" }, "c1")]], { hosted });
  await lr.runWithGate(s.go, "go");
  expect(ran).toEqual([]);
});

describe("one handle is one run", () => {
  const ended = /has ended/;

  it("a second run never passes on the first one's write", async () => {
    const lr = handle(port([v("VERIFIED", 1)]).p);
    const s = setup(lr, [[write("A", "c1")]], { create_page: pageTool().t });
    expect((await lr.runWithGate(s.go, "go")).gate?.passed).toBe(true);
    await expect(lr.runWithGate(s.go, "again")).rejects.toThrow(ended);
    expect(() => lr.wrap({})).toThrow(ended);
    // the two turns of the first run: the model was not called again
    expect(s.model.doGenerateCalls).toHaveLength(2);
  });

  it("nor after a run whose gate failed, or a stream's finish()", async () => {
    const failed = handle(port([]).p, { maxGateRounds: 0 });
    const s = setup(failed, [], { create_page: pageTool().t });
    await expect(failed.runWithGate(s.go, "go")).rejects.toBeInstanceOf(LevyrailGateError);
    await expect(failed.runWithGate(s.go, "go")).rejects.toThrow(ended);
    const streamed = handle(port([]).p, { minVerified: 0 });
    await streamed.finish();
    await expect(streamed.runWithGate(s.go, "go")).rejects.toThrow(ended);
  });

  it("a second stream's finish() never passes on the first one's write", async () => {
    const lr = handle(port([v("VERIFIED", 1)]).p);
    const w = lr.wrap({ create_page: pageTool().t }) as unknown as {
      create_page: { execute(input: object, o: object): Promise<unknown> };
    };
    await w.create_page.execute({ title: "A" }, { toolCallId: "c1" });
    expect((await lr.finish()).passed).toBe(true);
    // the second stream wrote nothing
    await expect(lr.finish()).rejects.toThrow(ended);
    const failed = handle(port([]).p);
    await expect(failed.finish()).rejects.toBeInstanceOf(LevyrailGateError);
    await expect(failed.finish()).rejects.toThrow(ended);
  });

  it("finish() is refused during runWithGate and after it, and does not end the running one", async () => {
    const lr = handle(port([v("VERIFIED", 1)]).p);
    const s = setup(lr, [[write("A", "c1")]], { create_page: pageTool().t });
    const first = lr.runWithGate(s.go, "go");
    await expect(lr.finish()).rejects.toThrow(/already running/);
    expect((await first).gate?.passed).toBe(true);
    await expect(lr.finish()).rejects.toThrow(ended);
  });

  it("nor while the first is still running", async () => {
    const lr = handle(port([v("VERIFIED", 1)]).p);
    const s = setup(lr, [[write("A", "c1")]], { create_page: pageTool().t });
    const first = lr.runWithGate(s.go, "go");
    await expect(lr.runWithGate(s.go, "go")).rejects.toThrow(/already running/);
    expect((await first).gate?.passed).toBe(true);
  });

  it("a run that waits (gate null), or that the SDK's own error stopped, may go on", async () => {
    const lr = handle(port([v("VERIFIED", 1)]).p);
    const s = setup(
      lr,
      [[write("A", "c1")]],
      { create_page: pageTool().t },
      { create_page: "user-approval" },
    );
    const { gate, messages } = await lr.runWithGate(s.go, "go");
    expect(gate).toBeNull();
    const down = () => Promise.reject(new Error("model down"));
    await expect(lr.runWithGate(down, messages)).rejects.toThrow("model down");
    const part = messages
      .flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string }[]) : []))
      .find((c) => c.type === "tool-approval-request") as unknown as { approvalId: string };
    const answer: ModelMessage = {
      role: "tool",
      content: [{ type: "tool-approval-response", approvalId: part.approvalId, approved: true }],
    };
    expect((await lr.runWithGate(s.go, [...messages, answer])).gate?.passed).toBe(true);
  });
});

it("each round's runner gets its own copy of the messages", async () => {
  const lr = handle(port([]).p, { maxGateRounds: 1 });
  const lengths: number[] = [];
  const runner = (messages: ModelMessage[]) => {
    lengths.push(messages.length);
    messages.length = 0;
    return Promise.resolve({ responseMessages: [] });
  };
  await expect(lr.runWithGate(runner, "go")).rejects.toBeInstanceOf(LevyrailGateError);
  expect(lengths).toEqual([1, 2]);
});

it("a reused call id: the verdict stays with its own output in either order, and with its own tool", async () => {
  const lr = handle(port([v("NOT_FOUND", 1, "page_not_found"), v("VERIFIED", 2)]).p);
  const w = lr.wrap({
    create_page: pageTool((i) => ({ id: i.title })).t,
    other: tool({ inputSchema: z.object({}), execute: () => 1 }),
  });
  interface Wrapped {
    execute(input: object, o: object): Promise<unknown>;
    toModelOutput(a: object): Promise<{ value: string }>;
  }
  const page = w.create_page as unknown as Wrapped;
  const a = await page.execute({ title: "A" }, { toolCallId: "c1" });
  const b = await page.execute({ title: "B" }, { toolCallId: "c1" });
  const seen = async (output: unknown) =>
    (await page.toModelOutput({ toolCallId: "c1", input: {}, output })).value;
  expect(await seen(a)).toContain("] NOT_FOUND");
  expect(await seen(b)).toContain("] VERIFIED");
  expect(await seen({ id: "B" })).toContain("] NOT_FOUND");
});

it("the verdict of one mapped tool is never shown on another's output", async () => {
  const two = { ...{ type: "notion.create_page", expected: () => ({}), objectId: () => "p1" } };
  const lr = handle(port([v("VERIFIED", 1)]).p, { tools: { a: two, b: two } });
  const w = lr.wrap({ a: pageTool().t, b: pageTool().t }) as unknown as Record<
    "a" | "b",
    {
      execute(i: object, o: object): Promise<unknown>;
      toModelOutput(a: object): Promise<{ type: string; value: unknown }>;
    }
  >;
  const output = await w.a.execute({ title: "A" }, { toolCallId: "c1" });
  const at = { toolCallId: "c1", input: {}, output };
  expect((await w.a.toModelOutput(at)).value).toContain("] VERIFIED");
  expect(await w.b.toModelOutput(at)).toEqual({ type: "json", value: { id: "p1" } });
});
