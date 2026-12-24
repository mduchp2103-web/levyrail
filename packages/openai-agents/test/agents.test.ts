// ADR-033 §4 through the OpenAI Agents SDK's wrapping: each wrapped tool's `invoke` is called as the
// SDK calls it (`@openai/agents-core` 0.25.0: run context, the arguments as JSON text, the call's
// details), and `runWithGate` drives a fake runner. The logic is the core's; these cases pin the
// wrapping: what the model gets, what is refused, and when the run goes on.
import { LevyrailGateError, type VerificationsPort } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { SOURCE, levyrailAgents, type FunctionToolLike } from "../src/index.js";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const id = (n: number) => `3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b${String(n).padStart(2, "0")}`;
const v = (verdict: string, n: number, code: string | null = null) => ({
  verification_id: id(n),
  state: "done",
  verdict,
  code,
  failed: verdict === "MISMATCH" ? code : null,
});

function port(creates: unknown[], gets: unknown[] = []) {
  const sent: { body: Record<string, unknown>; key: string }[] = [];
  const p: VerificationsPort = {
    create: (body, { idempotencyKey }) => {
      sent.push({ body: structuredClone(body), key: idempotencyKey });
      const x = creates.shift();
      return x instanceof Error ? Promise.reject(x) : Promise.resolve(x);
    },
    get: () => Promise.resolve(gets.shift()),
  };
  return { p, sent };
}
const tools = {
  create_page: {
    type: "notion.create_page",
    expected: (args: unknown) => ({ title: (args as { title: string }).title }),
    objectId: (_a: unknown, result: unknown) => (result as { id: string }).id,
  },
};
const make = (p: VerificationsPort, o: Record<string, unknown> = {}) =>
  levyrailAgents({ tools, verifications: p, now: () => NOW, ...o });

/** A function tool of the SDK's shape, counting its runs. */
function fnTool(name: string, result: unknown = { id: "p1" }, extra: Record<string, unknown> = {}) {
  const ran: unknown[] = [];
  const tool = {
    type: "function" as const,
    name,
    description: "d",
    parameters: { type: "object", properties: {} },
    strict: true,
    needsApproval: () => Promise.resolve(false),
    invoke: (_ctx: never, input: string) => {
      ran.push(JSON.parse(input));
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
    ...extra,
  };
  return { tool, ran };
}
const invoke = (t: FunctionToolLike, args: unknown, callId?: string) =>
  t.invoke(
    {} as never,
    JSON.stringify(args),
    (callId === undefined ? {} : { toolCall: { callId } }) as never,
  );

describe("a wrapped function tool (§4 cases 1, 9, 15, 16)", () => {
  it("runs once, sends one POST with the call id, and adds the line to the result", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    const lr = make(p);
    const { tool, ran } = fnTool("create_page");
    const [wrapped] = lr.wrap([tool]);
    const out = await invoke(wrapped as FunctionToolLike, { title: "Canary 7781" }, "call_01");
    expect(ran).toHaveLength(1);
    expect(out).toBe(
      `{"id":"p1"}\n\n[levyrail] VERIFIED notion.create_page (verification ${id(1)}).`,
    );
    expect(sent[0]?.body).toMatchObject({ external: { source: SOURCE, action_id: "call_01" } });
    expect(sent[0]?.key).toMatch(/^lr-va-[0-9a-f]{64}$/);
    expect(JSON.stringify(sent[0]?.body)).not.toMatch(/org|client|agent_id/);
    expect(String(out).split("\n\n")[1]).not.toContain("Canary");
  });

  it("keeps the tool's other fields, and a hosted tool as it is", () => {
    const lr = make(port([]).p);
    const { tool } = fnTool("create_page");
    const hosted = { type: "hosted_tool", name: "web_search" };
    const [w, h] = lr.wrap<unknown>([tool, hosted]);
    expect(w).toMatchObject({ name: "create_page", strict: true, description: "d" });
    expect(w).not.toBe(tool);
    expect(h).toBe(hosted);
  });

  it("a string result gets the line after it; undefined gets the line alone", async () => {
    const lr = make(port([v("VERIFIED", 1), v("VERIFIED", 2)]).p);
    const [a] = lr.wrap([
      fnTool("create_page", "made p1", { invoke: () => Promise.resolve("made") }).tool,
    ]);
    expect(await invoke(a as FunctionToolLike, { title: "A" }, "c1")).toMatch(
      /^made\n\n\[levyrail\] /,
    );
    const lr2 = make(port([v("VERIFIED", 1)]).p, {
      tools: { create_page: { ...tools.create_page, objectId: () => "p1" } },
    });
    const [b] = lr2.wrap([
      { ...fnTool("create_page").tool, invoke: () => Promise.resolve(undefined) },
    ]);
    expect(await invoke(b as FunctionToolLike, { title: "A" }, "c1")).toMatch(
      /^\[levyrail\] VERIFIED/,
    );
  });

  it("a result with no JSON form still gets the line", async () => {
    const lr = make(port([v("VERIFIED", 1)]).p, {
      tools: { create_page: { ...tools.create_page, objectId: () => "p1" } },
    });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const [w] = lr.wrap([
      { ...fnTool("create_page").tool, invoke: () => Promise.resolve(circular) },
    ]);
    expect(await invoke(w as FunctionToolLike, { title: "A" }, "c1")).toMatch(
      /^\(the tool's result has no JSON form\)\n\n\[levyrail\] VERIFIED/,
    );
  });

  it("a tool with an output schema keeps its structured result; the verdict is on the handle", async () => {
    const lr = make(port([v("VERIFIED", 1)]).p);
    const [w] = lr.wrap([
      fnTool("create_page", { id: "p1" }, { outputSchema: { type: "object" } }).tool,
    ]);
    expect(await invoke(w as FunctionToolLike, { title: "A" }, "c1")).toEqual({ id: "p1" });
    expect(lr.run.calls[0]?.outcome).toMatchObject({ state: "VERIFIED" });
  });

  it("a tool that throws: no POST, tool_failed, and the error goes on to the SDK", async () => {
    const { p, sent } = port([]);
    const lr = make(p);
    const [w] = lr.wrap([fnTool("create_page", new Error("notion down")).tool]);
    await expect(invoke(w as FunctionToolLike, { title: "A" }, "c1")).rejects.toThrow(
      "notion down",
    );
    expect(sent).toHaveLength(0);
    expect(lr.run.calls[0]?.outcome).toMatchObject({ state: "NOT_CHECKED", reason: "tool_failed" });
  });

  it("a port that throws: the tool's result still comes back, marked not confirmed", async () => {
    const lr = make(port([new Error("socket hang up")]).p);
    const [w] = lr.wrap([fnTool("create_page").tool]);
    expect(await invoke(w as FunctionToolLike, { title: "A" }, "c1")).toMatch(/NOT CONFIRMED/);
  });

  it("an unmapped function tool runs unverified and its result is untouched", async () => {
    const { p, sent } = port([]);
    const lr = make(p);
    const { tool, ran } = fnTool("read_page", "text");
    const [w] = lr.wrap([tool]);
    expect(await invoke(w as FunctionToolLike, { id: "p1" })).toBe("text");
    expect([ran.length, sent.length]).toEqual([1, 0]);
  });

  it("arguments that are not JSON reach the tool as they are, and the map sees the text", async () => {
    const lr = make(port([]).p);
    const { tool } = fnTool("create_page");
    const [w] = lr.wrap([{ ...tool, invoke: () => Promise.resolve({ id: "p1" }) }]);
    const out = await (w as FunctionToolLike).invoke({} as never, "not json", {} as never);
    expect(out).toMatch(/NOT CONFIRMED/); // the map read `.title` of a string: map_error, no POST
  });
});

describe("refusals before the tool runs (§4 cases 4, 10)", () => {
  it("the same write again after NOT_FOUND is refused, and the tool runs once", async () => {
    const { p, sent } = port([v("NOT_FOUND", 1, "page_not_found")]);
    const lr = make(p);
    const { tool, ran } = fnTool("create_page");
    const [w] = lr.wrap([tool]);
    await invoke(w as FunctionToolLike, { title: "A" }, "c1");
    const again = await invoke(w as FunctionToolLike, { title: "A" }, "c2");
    expect(typeof again).toBe("string");
    expect([ran.length, sent.length]).toEqual([1, 1]);
  });

  it("unmapped block: an unmapped function tool is refused; a readOnly one runs", async () => {
    const lr = make(port([]).p, { unmapped: "block", readOnly: ["read_page"] });
    const blocked = fnTool("send_email");
    const reader = fnTool("read_page", "text");
    const [b, r] = lr.wrap([blocked.tool, reader.tool]);
    await invoke(b as FunctionToolLike, { to: "x" }, "c1");
    expect(await invoke(r as FunctionToolLike, { id: "p1" }, "c2")).toBe("text");
    expect([blocked.ran.length, reader.ran.length]).toEqual([0, 1]);
  });
});

describe("runWithGate, the outer loop (§2.4; §4 cases 2, 3, 5)", () => {
  /** A runner whose each run calls the wrapped tool once with the next title. */
  function runner(lr: ReturnType<typeof make>, titles: string[]) {
    const [w] = lr.wrap([fnTool("create_page").tool]);
    const inputs: unknown[] = [];
    let n = 0;
    const run = async (input: string | unknown[]) => {
      inputs.push(input);
      const title = titles[n] ?? "same";
      n += 1;
      await invoke(w as FunctionToolLike, { title }, `call_${String(n)}`);
      return { history: [...(Array.isArray(input) ? input : [input]), `ran ${title}`] };
    };
    return { run, inputs };
  }

  it("passes on VERIFIED in one run", async () => {
    const lr = make(port([v("VERIFIED", 1)]).p);
    const { run, inputs } = runner(lr, ["A"]);
    const { gate } = await lr.runWithGate(run, "make a page");
    expect([gate?.passed, inputs.length]).toEqual([true, 1]);
  });

  it("a MISMATCH runs again with the gate's message as a user turn, and a fixed page passes", async () => {
    const lr = make(port([v("MISMATCH", 1, "title"), v("VERIFIED", 2), v("VERIFIED", 3)]).p);
    const { run, inputs } = runner(lr, ["A", "B"]);
    const { gate } = await lr.runWithGate(run, "make a page");
    expect(gate?.passed).toBe(true);
    const second = inputs[1] as unknown[];
    expect(second.at(-1)).toMatchObject({ role: "user" });
    expect((second.at(-1) as { content: string }).content).toMatch(/differs at the source/);
  });

  it("a gate that never passes ends in LevyrailGateError after maxGateRounds", async () => {
    const nf = (n: number) => v("NOT_FOUND", n, "page_not_found");
    const lr = make(port([nf(1), nf(2), nf(3), nf(4), nf(5), nf(6)]).p);
    const { run, inputs } = runner(lr, ["A", "B", "C", "D"]);
    await expect(lr.runWithGate(run, "go")).rejects.toBeInstanceOf(LevyrailGateError);
    expect(inputs.length).toBeLessThanOrEqual(3);
  });

  it("report returns the failed gate; off has no gate", async () => {
    const lr = make(port([v("NOT_FOUND", 1, "page_not_found")]).p, { gate: "report" });
    const r = await lr.runWithGate(runner(lr, ["A"]).run, "go");
    expect([r.gate?.passed, r.gate?.mode]).toEqual([false, "report"]);
    const off = make(port([v("NOT_FOUND", 1, "page_not_found")]).p, { gate: "off" });
    expect((await off.runWithGate(runner(off, ["A"]).run, "go")).gate?.passed).toBe(true);
  });

  it("an interruption returns with no gate, to be resumed", async () => {
    const lr = make(port([]).p);
    const r = await lr.runWithGate(
      () => Promise.resolve({ history: [], interruptions: [{}] }),
      "go",
    );
    expect(r.gate).toBeNull();
  });

  it("the SDK's own limit ends the run: one LevyrailGateError with the SDK's error as cause", async () => {
    const lr = make(port([v("NOT_FOUND", 1, "page_not_found")]).p);
    const [w] = lr.wrap([fnTool("create_page").tool]);
    const limit = new Error("Max turns (10) exceeded");
    const failing = async () => {
      await invoke(w as FunctionToolLike, { title: "A" }, "c1");
      throw limit;
    };
    const e = await lr.runWithGate(failing, "go").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LevyrailGateError);
    expect((e as { cause: unknown }).cause).toBe(limit);
  });

  it("an SDK error while the gate would pass is that error, not a gate error", async () => {
    const lr = make(port([]).p, { minVerified: 0 });
    const boom = new Error("network");
    await expect(lr.runWithGate(() => Promise.reject(boom), "go")).rejects.toBe(boom);
  });

  it("finish(): the end of a streamed run", async () => {
    const lr = make(port([v("PENDING", 1, "not_published")]).p);
    const [w] = lr.wrap([fnTool("create_page").tool]);
    await invoke(w as FunctionToolLike, { title: "A" }, "c1");
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});

describe("parallel calls and two tenants (§4 cases 12, 13)", () => {
  it("three parallel calls: three entries, three keys", async () => {
    const { p, sent } = port([v("VERIFIED", 1), v("VERIFIED", 2), v("VERIFIED", 3)]);
    const lr = make(p);
    const [w] = lr.wrap([fnTool("create_page").tool]);
    await Promise.all(
      ["a", "b", "c"].map((t) => invoke(w as FunctionToolLike, { title: t }, `c_${t}`)),
    );
    expect(new Set(sent.map((s) => s.key)).size).toBe(3);
    expect(lr.run.calls).toHaveLength(3);
  });

  it("two handles with two keys at once: each key reaches its own port, no state shared", async () => {
    const a = port([v("VERIFIED", 1)]);
    const b = port([v("NOT_FOUND", 2, "page_not_found")]);
    const seen: string[] = [];
    const factory = (key: string) => {
      seen.push(key);
      return key === "lr_test_org_a" ? a.p : b.p;
    };
    const lrA = levyrailAgents(
      { tools, verifications: factory, now: () => NOW },
      { apiKey: "lr_test_org_a" },
    );
    const lrB = levyrailAgents(
      { tools, verifications: factory, now: () => NOW },
      { apiKey: "lr_test_org_b" },
    );
    const [wa] = lrA.wrap([fnTool("create_page").tool]);
    const [wb] = lrB.wrap([fnTool("create_page").tool]);
    await Promise.all([
      invoke(wa as FunctionToolLike, { title: "A" }, "c1"),
      invoke(wb as FunctionToolLike, { title: "B" }, "c1"),
    ]);
    expect(seen.sort()).toEqual(["lr_test_org_a", "lr_test_org_b"]);
    expect((await lrA.finish()).passed).toBe(true);
    await expect(lrB.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});

describe("the options", () => {
  it("refuses another source and an unknown run option; takes a given runId", () => {
    const p = port([]).p;
    expect(() => levyrailAgents({ tools, verifications: p, source: "langchain" })).toThrow(
      TypeError,
    );
    expect(() => levyrailAgents({ tools, verifications: p }, { runid: "x" } as never)).toThrow(
      TypeError,
    );
    expect(levyrailAgents({ tools, verifications: p }, { runId: "my-run" }).run.runId).toBe(
      "my-run",
    );
  });
});
