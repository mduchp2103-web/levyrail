// The package in the real AI SDK with its mock model: what the model receives, what your code
// receives, refusals, the outer loop, approvals and streams.
import { LevyrailGateError, type VerificationsPort } from "@levyrail/sdk";
import { ToolLoopAgent, dynamicTool, jsonSchema, tool, type ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LevyrailRefusal } from "../src/index.js";
import { handle, id, mockModel, pageTool, port, say, setup, use, v } from "./helpers.js";

const write = (title: string, callId: string) => use("create_page", { title }, callId);
const nf = (n: number) => v("NOT_FOUND", n, "page_not_found");

describe("a mapped tool (§4 cases 1, 9, 15, 16)", () => {
  it("runs once, sends one POST with the call id; the model gets the line, your code does not", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    const lr = handle(p);
    const { t, ran } = pageTool();
    const s = setup(lr, [[write("Canary 7781", "call_1")]], { create_page: t });
    const { result, gate } = await lr.runWithGate(s.go, "make a page");
    expect(ran).toEqual(["Canary 7781"]);
    expect(gate).toMatchObject({ passed: true, verificationIds: [id(1)] });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({
      external: { source: "vercel_ai", action_id: "call_1" },
      expected: { title: "Canary 7781" },
    });
    expect(sent[0]?.key).toMatch(/^lr-va-[0-9a-f]{64}$/);
    expect(JSON.stringify(sent[0]?.body)).not.toMatch(/org|client|agent_id/);
    const line = `[levyrail] VERIFIED notion.create_page (verification ${id(1)}).`;
    expect(s.results(1)).toContain(JSON.stringify(`{"id":"p1"}\n\n${line}`));
    expect(result.steps[0]?.toolResults[0]?.output).toEqual({ id: "p1" });
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("notion down");
      },
    ],
    ["rejects", () => Promise.reject(new Error("notion down"))],
    [
      "streams, then throws",
      async function* () {
        yield { id: "p0" };
        await Promise.resolve();
        throw new Error("notion down");
      },
    ],
  ])(
    "a tool that %s: tool_failed, nothing sent, the model gets the tool's error",
    async (_n, body) => {
      const { p, sent } = port([v("VERIFIED", 1)]);
      const lr = handle(p);
      const s = setup(lr, [[write("A", "call_1")]], { create_page: pageTool(body).t });
      await expect(lr.runWithGate(s.go, "go")).rejects.toBeInstanceOf(LevyrailGateError);
      expect(sent).toHaveLength(0);
      expect(lr.run.calls[0]?.outcome).toMatchObject({ reason: "tool_failed" });
      expect(s.results(1)).toContain("notion down");
    },
  );

  it("a tool that streams its output: verified once, on the last value", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    const seen: unknown[] = [];
    const lr = handle(p, {
      tools: {
        create_page: {
          type: "notion.create_page",
          expected: () => ({ title: "A" }),
          objectId: (_a: unknown, r: unknown) => {
            seen.push(r);
            return (r as { id: string }).id;
          },
        },
      },
    });
    const { t } = pageTool(async function* () {
      yield { id: "draft" };
      await Promise.resolve();
      yield { id: "p9" };
    });
    const s = setup(lr, [[write("A", "call_1")]], { create_page: t });
    const { result, gate } = await lr.runWithGate(s.go, "go");
    expect(gate?.passed).toBe(true);
    expect(seen).toEqual([{ id: "p9" }]);
    expect(sent[0]?.body.object).toEqual({ id: "p9" });
    expect(s.results(1)).toContain("[levyrail] VERIFIED");
    expect(result.steps[0]?.toolResults[0]?.output).toEqual({ id: "p9" });
  });

  it("three parallel calls: three entries, three keys, each result with its own line", async () => {
    // answered by title: the three requests may arrive in any order
    const answers: Record<string, unknown> = { A: v("VERIFIED", 1), B: nf(2), C: v("VERIFIED", 3) };
    const { p: gets } = port([]);
    const sent: { key: string }[] = [];
    const p: VerificationsPort = {
      ...gets,
      create: (body, { idempotencyKey }) => {
        sent.push({ key: idempotencyKey });
        return Promise.resolve(answers[(body.expected as { title: string }).title]);
      },
    };
    const lr = handle(p, { gate: "report" });
    const s = setup(lr, [[write("A", "c1"), write("B", "c2"), write("C", "c3")]], {
      create_page: pageTool().t,
    });
    const { gate } = await lr.runWithGate(s.go, "go");
    expect(new Set(sent.map((x) => x.key)).size).toBe(3);
    expect(gate).toMatchObject({ passed: false, verified: 2 });
    const parts = s.model.doGenerateCalls[1]?.prompt.at(-1)?.content as { output: unknown }[];
    expect(parts.map((x) => /VERIFIED|NOT_FOUND/.exec(JSON.stringify(x.output))?.[0])).toEqual([
      "VERIFIED",
      "NOT_FOUND",
      "VERIFIED",
    ]);
  });
});

describe("what the model gets, by the shape of the result", () => {
  const seenByModel = async (create_page: ReturnType<typeof pageTool>["t"]) => {
    const lr = handle(port([v("VERIFIED", 1)]).p);
    const s = setup(lr, [[write("A", "call_1")]], { create_page });
    await lr.runWithGate(s.go, "go");
    return (s.model.doGenerateCalls[1]?.prompt.at(-1)?.content as { output: unknown }[])[0]?.output;
  };
  const line = `[levyrail] VERIFIED notion.create_page (verification ${id(1)}).`;

  it.each([
    ["text", () => "made it", `made it\n\n${line}`],
    ["nothing", () => undefined, `null\n\n${line}`],
    ["a bigint", () => ({ id: 1n }), `(the tool's result has no JSON form)\n\n${line}`],
  ])("%s", async (_n, body, value) => {
    expect(await seenByModel(pageTool(body).t)).toMatchObject({ type: "text", value });
  });

  it.each([
    [
      { type: "text", value: "ok" },
      { type: "text", value: `ok\n\n${line}` },
    ],
    [
      { type: "json", value: [1] },
      { type: "text", value: `[1]\n\n${line}` },
    ],
    [
      { type: "error-text", value: "no" },
      { type: "error-text", value: `no\n\n${line}` },
    ],
    [
      { type: "error-json", value: [1] },
      { type: "error-text", value: `[1]\n\n${line}` },
    ],
    [
      { type: "content", value: [{ type: "text", text: "ok" }] },
      {
        type: "content",
        value: [
          { type: "text", text: "ok" },
          { type: "text", text: line },
        ],
      },
    ],
    [{ type: "execution-denied" }, { type: "execution-denied", reason: line }],
    [
      { type: "execution-denied", reason: "no" },
      { type: "execution-denied", reason: `no\n\n${line}` },
    ],
  ] as const)("the tool's own toModelOutput: %j", async (own, expected) => {
    const t = { ...pageTool().t, toModelOutput: () => own as never };
    expect(await seenByModel(t)).toMatchObject(expected);
  });
});

describe("refusals (§4 cases 4, 10)", () => {
  it("the same write again after NOT_FOUND: refused, the tool runs once, the model gets the reason", async () => {
    const { p, sent } = port([nf(1)]);
    const lr = handle(p, { gate: "report" });
    const { t, ran } = pageTool();
    const s = setup(lr, [[write("A", "c1")], [write("A", "c2")]], { create_page: t });
    const { result } = await lr.runWithGate(s.go, "go");
    expect([ran.length, sent.length]).toEqual([1, 1]);
    expect(s.results(2)).toContain("Do not call it again");
    const refused = result.steps[1]?.content.find((c) => c.type === "tool-error");
    expect(refused).toMatchObject({ error: expect.any(LevyrailRefusal) as unknown });
  });

  it("two identical calls in one step: one runs", async () => {
    const lr = handle(port([v("VERIFIED", 1)]).p);
    const { t, ran } = pageTool();
    const s = setup(lr, [[write("A", "c1"), write("A", "c2")]], { create_page: t });
    expect((await lr.runWithGate(s.go, "go")).gate?.passed).toBe(true);
    expect(ran).toHaveLength(1);
  });

  it("unmapped block: an unmapped tool never runs, dynamic ones too; a readOnly one runs", async () => {
    const lr = handle(port([]).p, { unmapped: "block", readOnly: ["search"], gate: "off" });
    const ran: string[] = [];
    const t = (name: string) =>
      tool({
        inputSchema: z.object({}),
        execute: () => {
          ran.push(name);
          return name;
        },
      });
    const mcp = dynamicTool({
      description: "an MCP tool",
      inputSchema: jsonSchema({ type: "object" }),
      execute: () => {
        ran.push("mcp");
        return "mcp";
      },
    });
    const s = setup(
      lr,
      [[use("send_email", {}, "c1"), use("search", {}, "c2"), use("mcp", {}, "c3")]],
      { send_email: t("send_email"), search: t("search"), mcp },
    );
    await lr.runWithGate(s.go, "go");
    expect(ran).toEqual(["search"]);
    expect(s.results(1)).toContain("`send_email` is not a verified tool: blocked.");
    expect(s.results(1)).toContain("`mcp` is not a verified tool: blocked.");
  });
});

describe("the outer loop (§2.4; §4 cases 2, 3, 5, 6)", () => {
  it("a MISMATCH: the history runs again with the gate's message, and the fix passes", async () => {
    const lr = handle(port([v("MISMATCH", 1, "title"), v("VERIFIED", 2)]).p);
    const s = setup(lr, [[write("A", "c1")], [say("done")], [say("fixed it")]], {
      create_page: pageTool().t,
    });
    const { result, gate, messages } = await lr.runWithGate(s.go, "make a page");
    expect(gate).toMatchObject({ passed: true, round: 2 });
    expect(result.text).toBe("fixed it");
    expect(messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(s.given(2)).toContain("make a page");
    expect(s.given(2)).toContain("differs at the source");
  });

  it.each(["MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"])(
    "%s for good: LevyrailGateError after maxGateRounds",
    async (verdict) => {
      const lr = handle(port([1, 2, 3, 4].map((n) => v(verdict, n, "title"))).p);
      const s = setup(lr, [[write("A", "c1")]], { create_page: pageTool().t });
      await expect(lr.runWithGate(s.go, "go")).rejects.toBeInstanceOf(LevyrailGateError);
      expect(s.model.doGenerateCalls).toHaveLength(4);
    },
  );

  it("report returns the failed gate after one run; off has no gate", async () => {
    for (const [gate, passed] of [
      ["report", false],
      ["off", true],
    ] as const) {
      const lr = handle(port([nf(1)]).p, { gate });
      const s = setup(lr, [[write("A", "c1")]], { create_page: pageTool().t });
      expect((await lr.runWithGate(s.go, "go")).gate).toMatchObject({ mode: gate, passed });
      expect(s.model.doGenerateCalls).toHaveLength(2);
    }
  });

  it("a 202 leaves READING; the gate reads the verdict and passes", async () => {
    const lr = handle(
      port([{ verification_id: id(1), state: "reading", verdict: null }], [v("VERIFIED", 1)]).p,
    );
    const s = setup(lr, [[write("A", "c1")]], { create_page: pageTool().t });
    expect((await lr.runWithGate(s.go, "go")).gate?.passed).toBe(true);
    expect(s.results(1)).toContain("NOT CONFIRMED");
  });

  it("a run your stopWhen ended is not run again: one LevyrailGateError, or a pass", async () => {
    const run = async (answer: unknown) => {
      const lr = handle(port([answer]).p);
      const s = setup(lr, [[write("A", "c1")]], { create_page: pageTool().t });
      const out = await lr
        .runWithGate((m: ModelMessage[]) => s.go(m, 1), "go")
        .catch((e: unknown) => e);
      expect(s.model.doGenerateCalls).toHaveLength(1);
      return out;
    };
    expect(await run(nf(1))).toBeInstanceOf(LevyrailGateError);
    expect(await run(v("VERIFIED", 1))).toMatchObject({ gate: { passed: true } });
  });

  it("the SDK's own error is that error, even while the gate is failing", async () => {
    const lr = handle(port([nf(1)]).p);
    await expect(
      lr.runWithGate(() => Promise.reject(new Error("model 500")), "go"),
    ).rejects.toThrow("model 500");
  });

  it("an approval: gate null and nothing has run; the approved call then runs once", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    const lr = handle(p);
    const { t, ran } = pageTool();
    const s = setup(lr, [[write("A", "c1")]], { create_page: t }, { create_page: "user-approval" });
    const first = await lr.runWithGate(s.go, "go");
    expect([first.gate, ran.length]).toEqual([null, 0]);
    const asked = first.result.content.find((c) => c.type === "tool-approval-request");
    if (asked === undefined) throw new Error("an approval request was expected");
    const answer: ModelMessage = {
      role: "tool",
      content: [{ type: "tool-approval-response", approvalId: asked.approvalId, approved: true }],
    };
    const second = await lr.runWithGate(s.go, [...first.messages, answer]);
    expect(second.gate?.passed).toBe(true);
    expect([ran.length, sent.length]).toEqual([1, 1]);
    expect(s.results(1)).toContain("[levyrail] VERIFIED");
  });

  it("a call to a client-side tool: gate null", async () => {
    const lr = handle(port([]).p);
    const confirm = tool({ inputSchema: z.object({}), outputSchema: z.string() });
    const s = setup(lr, [[use("confirm", {}, "c1")]], { confirm });
    expect((await lr.runWithGate(s.go, "go")).gate).toBeNull();
  });

  it("a ToolLoopAgent runs through the same loop", async () => {
    const lr = handle(port([v("VERIFIED", 1)]).p);
    const agent = new ToolLoopAgent({
      model: mockModel([[write("A", "c1")]]),
      tools: lr.wrap({ create_page: pageTool().t }),
    });
    const { result, gate } = await lr.runWithGate(
      (messages: ModelMessage[]) => agent.generate({ messages }),
      "go",
    );
    expect([gate?.passed, result.text]).toEqual([true, "done"]);
  });
});

describe("streams (§4 case 17)", () => {
  it("finish() after the stream: a pass, or one LevyrailGateError", async () => {
    const end = async (answer: unknown, p: VerificationsPort = port([answer]).p) => {
      const lr = handle(p);
      const s = setup(lr, [[write("A", "c1")]], { create_page: pageTool().t });
      const text = await s.stream("go").text;
      expect(text).toBe("done");
      expect(JSON.stringify(s.model.doStreamCalls[1]?.prompt)).toContain("[levyrail]");
      return lr.finish();
    };
    expect((await end(v("VERIFIED", 1))).passed).toBe(true);
    await expect(end(nf(1))).rejects.toBeInstanceOf(LevyrailGateError);
  });

  it("runWithGate refuses a streamText result: its run has not ended", async () => {
    const lr = handle(port([v("VERIFIED", 1)]).p, { minVerified: 0 });
    const s = setup(lr, [[write("A", "c1")]], { create_page: pageTool().t });
    await expect(
      lr.runWithGate(() => Promise.resolve(s.stream("go") as never), "go"),
    ).rejects.toThrow(/for a stream use finish/);
    expect(lr.run.gateResult).toBeNull();
  });
});
