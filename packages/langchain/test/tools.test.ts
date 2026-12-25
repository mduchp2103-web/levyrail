// Each mapped tool through LangChain's own `invoke`, with a ToolCall and with plain arguments: what
// the model gets, what is sent, and what the wrapper refuses, keeps and leaves alone.
import { ToolMessage } from "@langchain/core/messages";
import { load } from "@langchain/core/load";
import { RunnableLambda } from "@langchain/core/runnables";
import {
  DynamicStructuredTool,
  StructuredTool,
  tool,
  type StructuredToolInterface,
} from "@langchain/core/tools";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import { Command, NodeInterrupt } from "@langchain/langgraph";
import { LevyrailError, LevyrailGateError, LevyrailNetworkError } from "@levyrail/sdk";
import type { VerificationsPort } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { levyrailTools, type LevyrailTools } from "../src/index.js";
import {
  NOW,
  base,
  handle,
  id,
  nf,
  pageTool,
  port,
  reading,
  toolCall,
  v,
  verified,
  wrapOne,
  write,
} from "./helpers.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const refused = (status: number, code: string) =>
  new LevyrailError({ status, code, retryable: false, attempts: 1 });
const offline = () =>
  new LevyrailNetworkError({ timedOut: false, outcomeUnknown: true, attempts: 3 });
const actionId = (body: Record<string, unknown> | undefined) =>
  (body?.external as { action_id: string }).action_id;

describe("a mapped tool (§4 cases 1, 2, 14, 15, 16)", () => {
  it("a ToolCall: runs once, one POST with the call id, a ToolMessage with the line", async () => {
    const { p, sent } = port({ "Canary 7781": [v("VERIFIED", 1)] });
    const lr = handle(p);
    const { t, ran } = pageTool();
    const out = await write(wrapOne(lr, t), "Canary 7781", "call_1");
    expect(ran).toEqual(["Canary 7781"]);
    expect(out).toBeInstanceOf(ToolMessage);
    expect(out).toMatchObject({
      content: `{"id":"p1"}\n\n${verified(1)}`,
      tool_call_id: "call_1",
      name: "create_page",
      status: "success",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({
      type: "notion.create_page",
      external: { source: "langchain", action_id: "call_1" },
      expected: { title: "Canary 7781" },
      object: { id: "p1" },
      since: "2026-12-24T11:59:00.000Z",
    });
    expect(sent[0]?.key).toMatch(/^lr-va-[0-9a-f]{64}$/);
    expect(JSON.stringify(sent[0]?.body)).not.toMatch(/org|client|agent_id/);
    expect((await lr.finish()).verificationIds).toEqual([id(1)]);
  });

  it("plain arguments: a text gets the line; any other value comes back as it is", async () => {
    const { p, sent } = port({ A: [v("VERIFIED", 1)], B: [v("VERIFIED", 2)] });
    const lr = handle(p);
    const text = wrapOne(lr, pageTool(() => "made it").t);
    expect(await text.invoke({ title: "A" })).toBe(`made it\n\n${verified(1)}`);
    const page = { id: "p1" };
    expect(await wrapOne(lr, pageTool(() => page).t).invoke({ title: "B" })).toBe(page);
    expect(actionId(sent[0]?.body)).toMatch(UUID);
    expect(await lr.finish()).toMatchObject({ passed: true, verified: 2 });
  });

  it("the older call() with a config's toolCall is covered too, and batch", async () => {
    const { p, sent } = port({ A: [v("VERIFIED", 1)], B: [v("VERIFIED", 2)] });
    const t = wrapOne(handle(p), pageTool().t);
    const older = t as unknown as { call: (a: unknown, config: unknown) => Promise<ToolMessage> };
    const out = await older.call({ title: "A" }, { toolCall: { id: "c1" } });
    expect(out.content).toContain(verified(1));
    expect(actionId(sent[0]?.body)).toBe("c1");
    const [b] = (await t.batch([toolCall("B", "c2")])) as unknown as ToolMessage[];
    expect(b?.content).toContain(verified(2));
    expect(sent).toHaveLength(2);
  });

  it.each(["MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"])(
    "%s: the model is told, without the tool's arguments",
    async (verdict) => {
      const lr = handle(port({ "Canary 7781": [v(verdict, 1, "title")] }).p);
      const out = await write(wrapOne(lr, pageTool().t), "Canary 7781", "c1");
      expect(out.content).toContain(`[levyrail] ${verdict} notion.create_page: `);
      expect(out.content).not.toContain("Canary");
      await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
    },
  );
});

describe("the shape of the result", () => {
  const image = { type: "image_url", image_url: { url: "data:," } };
  const at = async (
    body: () => unknown,
    fields: Record<string, unknown> = {},
    maps?: unknown[],
  ) => {
    const { p } = port({ A: [v("VERIFIED", 1)] });
    const create_page = {
      ...base.tools.create_page,
      objectId: (_a: unknown, r: unknown) => (maps?.push(r), "p1"),
    };
    const lr = handle(p, { tools: { create_page } });
    return write(wrapOne(lr, pageTool(body, fields).t), "A", "c1");
  };

  it("content and artifact: the map reads the pair, and the artifact is not changed", async () => {
    const artifact = { id: "p1" };
    const maps: unknown[] = [];
    const responseFormat = "content_and_artifact";
    const out = await at(() => ["made it", artifact], { responseFormat }, maps);
    expect(out.content).toBe(`made it\n\n${verified(1)}`);
    expect(out.artifact).toBe(artifact);
    expect(maps).toEqual([["made it", { id: "p1" }]]);
  });

  it("content blocks get one more text block", async () => {
    const out = await at(() => [image]);
    expect(out.content).toEqual([image, { type: "text", text: verified(1) }]);
  });

  it("a ToolMessage of the tool's own is copied, never changed; it serialises with the line", async () => {
    const own = new ToolMessage({ content: "ok", tool_call_id: "c1", artifact: [1], id: "m1" });
    const out = await at(() => own);
    expect([own.content, out.content]).toEqual(["ok", `ok\n\n${verified(1)}`]);
    expect([out.artifact, out.id]).toEqual([[1], "m1"]);
    const again = await load<ToolMessage>(JSON.stringify(out));
    expect(again.content).toBe(out.content);
    // LangGraph gives a message its id in place: never in the tool's own message
    out._updateId("m2");
    expect([own.id, own.lc_kwargs.id]).toEqual(["m1", "m1"]);
  });

  it("a Command is passed on as it is; the call is on the ledger", async () => {
    const command = new Command({ update: { done: true } });
    expect(await at(() => command)).toBe(command);
  });

  it.each([
    [
      "a circular value",
      () => {
        const x: { me?: unknown } = {};
        x.me = x;
        return x;
      },
    ],
    ["a bigint", () => ({ id: 1n })],
    ["nothing", () => undefined],
  ])("%s: the model still gets the line", async (_n, body) => {
    expect((await at(body)).content).toContain(verified(1));
  });

  it("an async generator: its events pass, and the value it returns is verified once", async () => {
    const maps: unknown[] = [];
    const events: unknown[] = [];
    const { p, sent } = port({ A: [v("VERIFIED", 1)] });
    const create_page = {
      ...base.tools.create_page,
      objectId: (_a: unknown, r: unknown) => (maps.push(r), "p1"),
    };
    const { t } = pageTool(async function* () {
      yield await Promise.resolve("half");
      return { id: "p9" };
    });
    const out = (await wrapOne(handle(p, { tools: { create_page } }), t).invoke(
      toolCall("A", "c1"),
      { callbacks: [{ handleToolEvent: (chunk: unknown) => void events.push(chunk) }] },
    )) as ToolMessage;
    expect(events).toEqual(["half"]);
    expect(maps).toEqual([{ id: "p9" }]);
    expect(sent).toHaveLength(1);
    expect(out.content).toBe(`{"id":"p9"}\n\n${verified(1)}`);
  });
});

describe("a tool that failed (§4 case 9)", () => {
  const down = () => new Error("notion down");
  it.each([
    [
      "throws",
      () => {
        throw down();
      },
    ],
    ["rejects", () => Promise.reject(down())],
    [
      "yields, then throws",
      async function* () {
        yield await Promise.resolve(1);
        throw down();
      },
    ],
  ])("%s: tool_failed, nothing sent, the tool's own error", async (_n, body) => {
    const { p, sent } = port({ A: [v("VERIFIED", 1)] });
    const lr = handle(p);
    await expect(write(wrapOne(lr, pageTool(body).t), "A", "c1")).rejects.toThrow("notion down");
    expect(sent).toEqual([]);
    expect(lr.run.calls[0]?.outcome).toEqual({ state: "NOT_CHECKED", reason: "tool_failed" });
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });

  it("an input the schema refuses: tool_failed, and the tool does not run (as in Python)", async () => {
    const lr = handle(port({}).p);
    const { t, ran } = pageTool();
    await expect(wrapOne(lr, t).invoke({ title: 1 })).rejects.toThrow(/expected schema/);
    expect(ran).toEqual([]);
    expect(lr.run.calls[0]?.outcome).toMatchObject({ reason: "tool_failed" });
  });

  const content = [{ type: "text", text: "no such parent" }];
  const message = (o: { status?: "error" | "success" } = {}) =>
    new ToolMessage({ content: "no such parent", tool_call_id: "c1", ...o });
  const pair = { responseFormat: "content_and_artifact" };
  it.each([
    ["a ToolMessage with status error", () => message({ status: "error" }), {}],
    ["an MCP result with isError", () => ({ content, isError: true }), {}],
    ["an MCP result as the artifact", () => ["text", { content, isError: true }], pair],
  ])("returned as %s: nothing sent, and the model is told", async (_n, body, fields) => {
    const { p, sent } = port({ A: [v("VERIFIED", 1)] });
    const lr = handle(p);
    const out = await write(wrapOne(lr, pageTool(body, fields).t), "A", "c1");
    expect(sent).toEqual([]);
    expect(lr.run.calls[0]?.outcome).toMatchObject({ reason: "tool_failed" });
    expect(out.content).toContain("the tool failed, so there is nothing to check");
  });

  it.each([
    ["a ToolMessage that succeeded", () => message({ status: "success" })],
    ["a ToolMessage with no status", () => message()],
    ["a page with the status error", () => ({ id: "p1", status: "error" })],
    ["isError with no MCP content", () => ({ id: "p1", isError: true })],
    ["content that is not a list", () => ({ content: "text", isError: true })],
    ["isError that is not true", () => ({ content, isError: "yes" })],
    ["a list with an MCP failure, of a tool with no artifact", () => [{ content, isError: true }]],
  ])("%s is a result, and is verified", async (_n, body) => {
    const { p, sent } = port({ A: [v("VERIFIED", 1)] });
    const lr = handle(p);
    await write(wrapOne(lr, pageTool(body).t), "A", "c1");
    expect(sent).toHaveLength(1);
    expect((await lr.finish()).passed).toBe(true);
  });
});

describe("no verdict (§4 cases 7, 8)", () => {
  it.each([
    [refused(400, "validation_failed"), "rejected"],
    [refused(401, "unauthorized"), "unauthorized"],
    [refused(403, "forbidden_scope"), "unauthorized"],
    [refused(404, "not_found"), "rejected"],
    [refused(409, "idempotency_key_mismatch"), "rejected"],
    [refused(422, "invalid_since"), "rejected"],
    [refused(422, "object_required"), "rejected"],
    [refused(422, "sandbox_not_verifiable"), "rejected"],
    [refused(418, "teapot"), "rejected"],
    [offline(), "levyrail_unavailable"],
    [refused(429, "quota_exceeded"), "quota_exceeded"],
  ])("%s: the result comes back; only the last two pass under open", async (e, reason) => {
    for (const onNoVerdict of ["closed", "open"] as const) {
      const lr = handle(port({ A: [e] }).p, { onNoVerdict, minVerified: 0 });
      const out = await write(wrapOne(lr, pageTool().t), "A", "c1");
      expect(out.content).toMatch(/^\{"id":"p1"\}\n\n\[levyrail\] NOT CONFIRMED/);
      expect(lr.run.calls[0]?.outcome).toMatchObject({ state: "NOT_CHECKED", reason });
      if (onNoVerdict === "open" && ["levyrail_unavailable", "quota_exceeded"].includes(reason))
        expect(await lr.finish()).toMatchObject({ verified: 0, notChecked: ["create_page"] });
      else await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
    }
  });

  it("the same runId in a new handle sends a new key", async () => {
    const keys: (string | undefined)[] = [];
    for (const now of [NOW, NOW + 5]) {
      const { p, sent } = port({ A: [v("VERIFIED", 1)] });
      const o = { ...base, now: () => now, verifications: p };
      await write(wrapOne(levyrailTools(o, { runId: "t-1" }), pageTool().t), "A", "c1");
      keys.push(sent[0]?.key);
    }
    expect(keys[0]).not.toBe(keys[1]);
  });
});

describe("the gate's evidence (§4 cases 13, 19)", () => {
  it("three parallel calls: three entries, three keys, each message with its own line", async () => {
    const { p, sent } = port({ A: [v("VERIFIED", 1)], B: [nf(2)], C: [v("VERIFIED", 3)] });
    const lr = handle(p);
    const t = wrapOne(lr, pageTool().t);
    const out = await Promise.all(["A", "B", "C"].map((x) => write(t, x, `c-${x}`)));
    expect(new Set(sent.map((x) => x.key)).size).toBe(3);
    expect(out.map((m) => [m.tool_call_id, /VERIFIED|NOT_FOUND/.exec(m.text)?.[0]])).toEqual([
      ["c-A", "VERIFIED"],
      ["c-B", "NOT_FOUND"],
      ["c-C", "VERIFIED"],
    ]);
    await expect(lr.finish()).rejects.toMatchObject({ result: { verified: 2 } });
  });

  it("a call id used twice, at once: each message has its own verdict, and the gate fails", async () => {
    const lr = handle(port({ A: [v("VERIFIED", 1)], B: [nf(2)] }).p);
    const t = wrapOne(lr, pageTool().t);
    const [a, b] = await Promise.all([write(t, "A", "c1"), write(t, "B", "c1")]);
    expect(a.content).toContain("] VERIFIED");
    expect(b.content).toContain("] NOT_FOUND");
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });

  it("two writes with one verification id, or one write replayed, count once", async () => {
    for (const [answers, second, callId] of [
      [{ A: [v("VERIFIED", 1)], B: [v("VERIFIED", 1)] }, "B", "c2"],
      [{ A: [v("VERIFIED", 1), v("VERIFIED", 2)] }, "A", "c1"],
    ] as const) {
      const lr = handle(port(answers as never).p, { minVerified: 2 });
      const t = wrapOne(lr, pageTool().t);
      await write(t, "A", "c1");
      await write(t, second, callId);
      await expect(lr.finish()).rejects.toMatchObject({ result: { verified: 1 } });
    }
  });

  it("a GET that answers about another verification leaves the call READING", async () => {
    const lr = handle(port({ A: [reading(1)] }, [v("VERIFIED", 2)]).p);
    await write(wrapOne(lr, pageTool().t), "A", "c1");
    await expect(lr.finish()).rejects.toMatchObject({ result: { calls: [{ state: "READING" }] } });
  });
});

describe("two tenants, two accounts at once (§4 case 12, rules 2 and 16)", () => {
  it("each run's key, account and ledger stay its own, with one tool wrapped twice", async () => {
    const accounts = [
      "01900000-0000-7000-8000-0000000000aa",
      "01900000-0000-7000-8000-0000000000bb",
    ];
    const sent = new Map<string, unknown[]>();
    const account = (c: unknown) => (c as { account: string }).account;
    const options = {
      ...base,
      tools: { create_page: { ...base.tools.create_page, account } },
      verifications: (key: string): VerificationsPort => ({
        create: (body) => {
          sent.set(key, [...(sent.get(key) ?? []), body.account]);
          return Promise.resolve(key === "lr_test_org_a" ? v("VERIFIED", 1) : nf(2));
        },
        get: () => Promise.reject(new Error("no read expected")),
      }),
    };
    const [a, b] = ["lr_test_org_a", "lr_test_org_b"].map((apiKey, n) =>
      levyrailTools(options, { apiKey, context: { account: accounts[n] } }),
    ) as [LevyrailTools, LevyrailTools];
    const { t } = pageTool();
    const [ra, rb] = await Promise.all([
      write(wrapOne(a, t), "A", "c1"),
      write(wrapOne(b, t), "A", "c1"),
    ]);
    expect([...sent].sort()).toEqual([
      ["lr_test_org_a", [accounts[0]]],
      ["lr_test_org_b", [accounts[1]]],
    ]);
    expect([ra.text, rb.text].map((x) => /VERIFIED|NOT_FOUND/.exec(x)?.[0])).toEqual([
      "VERIFIED",
      "NOT_FOUND",
    ]);
    expect((await a.finish()).passed).toBe(true);
    await expect(b.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});

describe("refusals (§4 cases 4, 10)", () => {
  it("the same write after NOT_FOUND: the tool runs once; the model gets a failed ToolMessage", async () => {
    const { p, sent } = port({ A: [nf(1)] });
    const seen: string[] = [];
    const { t, ran } = pageTool(() => ["made it", 1], {
      responseFormat: "content_and_artifact",
      callbacks: [{ handleToolStart: () => void seen.push("start") }],
    });
    const w = wrapOne(handle(p), t);
    await write(w, "A", "c1");
    const again = await write(w, "A", "c2");
    expect(again).toBeInstanceOf(ToolMessage);
    expect(again).toMatchObject({ tool_call_id: "c2", name: "create_page", status: "error" });
    expect(again.toJSON()).toMatchObject({ kwargs: { status: "error" } });
    expect(again.content).toContain("Do not call it again");
    expect(await w.invoke({ title: "A" })).toBe(again.content);
    // no trace says that a refused tool started
    expect([ran.length, sent.length, seen.length]).toEqual([1, 1, 1]);
  });

  it("a paused call: only the same call again takes its place", async () => {
    let paused = true;
    const { t, ran } = pageTool(() => {
      if (paused) throw new NodeInterrupt("may I?");
      return "made it";
    });
    const lr = handle(port({ B: [v("VERIFIED", 1)] }).p);
    const w = wrapOne(lr, t);
    for (const x of ["A", "B"]) await expect(write(w, x, "c1")).rejects.toThrow("may I?");
    paused = false;
    // another call id is another call: a repeat of one that is not verified
    expect((await write(w, "B", "c2")).status).toBe("error");
    expect((await write(w, "B", "c1")).content).toContain(verified(1));
    expect(ran).toEqual(["A", "B", "B"]);
    // A is still paused, so the run is not done
    await expect(lr.finish()).rejects.toMatchObject({ result: { verified: 1 } });
  });

  it("a pause is LangGraph's three errors, and the other tool's call is another call", async () => {
    for (const name of ["GraphInterrupt", "NodeInterrupt", "GraphDrained"]) {
      let error: Error | undefined = Object.assign(new Error("later"), { name });
      const body = () => {
        if (error) throw error;
        return "made it";
      };
      const lr = handle(port({ A: [v("VERIFIED", 1), v("VERIFIED", 2)] }).p, {
        tools: { ...base.tools, make_page: base.tools.create_page },
      });
      const one = wrapOne(lr, pageTool(body).t);
      const two = wrapOne(lr, pageTool(body, { name: "make_page" }).t);
      await expect(write(one, "A", "c1")).rejects.toThrow("later");
      error = undefined;
      await write(two, "A", "c1");
      // the first is still paused: the second did not take its place
      expect(lr.run.calls).toHaveLength(2);
      await write(one, "A", "c1");
      expect(lr.run.calls.map((c) => c.tool)).toEqual(["make_page", "create_page"]);
      expect((await lr.finish()).passed).toBe(true);
    }
  });

  it("a paused call whose arguments JSON cannot hold is refused when it comes again", async () => {
    const lr = handle(port({}).p);
    const { t, ran } = pageTool(() => {
      throw new NodeInterrupt("may I?");
    });
    const w = wrapOne(lr, t);
    const call = { ...toolCall("A", "c1"), args: { title: "A", n: 1n } } as never;
    await expect(w.invoke(call)).rejects.toThrow("may I?");
    expect(await w.invoke(call)).toMatchObject({ status: "error" });
    expect(ran).toHaveLength(1);
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });

  it("two identical calls at once: one runs", async () => {
    const { t, ran } = pageTool();
    const w = wrapOne(handle(port({ A: [v("VERIFIED", 1)] }).p), t);
    const out = await Promise.all([write(w, "A", "c1"), write(w, "A", "c2")]);
    expect(ran).toHaveLength(1);
    expect(out.map((m) => m.status)).toEqual(["success", "error"]);
  });

  it("block: an unmapped tool never runs, however it is built; a readOnly one runs", async () => {
    const ran: string[] = [];
    class Mail extends StructuredTool {
      name = "send_email";
      description = "";
      schema = z.object({ title: z.string() });
      _call = () => Promise.resolve("unused");
      override call(): never {
        ran.push(this.name);
        throw new Error("ran");
      }
    }
    const runnable = RunnableLambda.from(() => void ran.push("runnable")).asTool({
      name: "runnable",
      schema: z.object({ title: z.string() }),
    });
    const search = pageTool(() => "found", { name: "search" }).t;
    const lr = handle(port({}).p, { unmapped: "block", readOnly: ["search"], gate: "off" });
    const [mail, other, s] = lr.wrap<unknown>([
      new Mail(),
      runnable,
      search,
    ]) as StructuredToolInterface[];
    const blocked = (await mail?.invoke(toolCall("A", "c1", "send_email"))) as ToolMessage;
    expect(blocked).toMatchObject({ status: "error", tool_call_id: "c1" });
    expect(blocked.content).toContain("`send_email` is not a verified tool");
    const second = (await other?.invoke(toolCall("A", "c2", "runnable"))) as ToolMessage;
    expect(second).toMatchObject({ status: "error", tool_call_id: "c2", name: "runnable" });
    expect(second.content).toContain("`runnable` is not");
    expect(s).toBe(search);
    expect(ran).toEqual([]);
  });

  it("a refusal runs no code of a tool that is not LangChain's own class", async () => {
    const ran: unknown[] = [];
    class Own {
      description = "";
      schema = z.object({ title: z.string() });
      constructor(readonly name: string) {}
      invoke(input: unknown) {
        return this.call(input);
      }
      call(input: unknown) {
        ran.push(input);
        return Promise.resolve("done");
      }
      _call() {
        return Promise.resolve("unused");
      }
    }
    const lr = handle(port({}).p, { unmapped: "block" });
    const [other, page] = lr.wrap<unknown>([
      new Own("wipe"),
      new Own("create_page"),
    ]) as StructuredToolInterface[];
    expect((await write(other as never, "A", "c1")).content).toContain("blocked");
    expect(ran).toEqual([]);
    await write(page as never, "A", "c1");
    expect((await write(page as never, "A", "c2")).status).toBe("error");
    expect(ran).toHaveLength(1);
  });

  it("the options are read once: a later change to the caller's object changes nothing", async () => {
    const readOnly: string[] = [];
    const options = {
      ...base,
      verifications: port({}).p,
      unmapped: "block" as "block" | "allow",
      readOnly,
    };
    const lr = levyrailTools(options);
    options.unmapped = "allow";
    readOnly.push("send_email");
    const { t, ran } = pageTool(undefined, { name: "send_email" });
    expect(await wrapOne(lr, t).invoke({ title: "A" })).toContain("blocked");
    expect(ran).toEqual([]);
  });

  it("a tool this process does not run: an error if mapped, or under block unless readOnly", () => {
    const hosted = { type: "web_search_preview" };
    const definition = { type: "function", function: { name: "create_page" } };
    expect(handle(port({}).p).wrap([hosted, null])).toEqual([hosted, null]);
    expect(() => handle(port({}).p).wrap([definition])).toThrow(TypeError);
    const block = { unmapped: "block" };
    expect(() => handle(port({}).p, block).wrap([hosted])).toThrow(/web_search_preview/);
    expect(() => handle(port({}).p, block).wrap([null])).toThrow(TypeError);
    const lr = handle(port({}).p, { ...block, readOnly: ["web_search_preview"] });
    expect(lr.wrap([hosted])[0]).toBe(hosted);
    const runnable = RunnableLambda.from(() => 1).asTool({
      name: "create_page",
      schema: z.object({}),
    });
    expect(() => handle(port({}).p).wrap([runnable])).toThrow(TypeError);
  });

  it("rejects, never throws at the call, whatever it is given", async () => {
    const lr = handle(port({}).p);
    const w = wrapOne(lr, pageTool().t);
    const hostile = {
      get type(): string {
        throw new Error("no");
      },
    };
    for (const input of [undefined, null, 1n, hostile] as never[]) {
      const pending = w.invoke(input);
      await expect(pending).rejects.toBeInstanceOf(Error);
    }
  });
});

describe("wrap", () => {
  it("does not change the caller's tool or list; an unmapped tool is the same object", async () => {
    const { t } = pageTool();
    const other = pageTool(undefined, { name: "search" }).t;
    const before = Object.getOwnPropertyDescriptors(t);
    const list = Object.freeze([t, other]);
    const wrapped = handle(port({ A: [nf(1)] }).p).wrap(list);
    expect(wrapped[1]).toBe(other);
    expect(wrapped[0]).not.toBe(t);
    await write(wrapped[0] as StructuredToolInterface, "A", "c1");
    expect(Object.getOwnPropertyDescriptors(t)).toEqual(before);
  });

  it("wrapping twice verifies once; a tool of another run is a TypeError", async () => {
    const { p, sent } = port({ A: [v("VERIFIED", 1)] });
    const lr = handle(p);
    const once = wrapOne(lr, pageTool().t);
    expect(wrapOne(lr, once)).toBe(once);
    await write(wrapOne(lr, once), "A", "c1");
    expect(sent).toHaveLength(1);
    expect(() => handle(port({}).p).wrap([once])).toThrow(/another run/);
  });

  it("a subclass keeps its class, its own `this`, its private state, name and schema", async () => {
    class Page extends StructuredTool {
      readonly #schema = z.object({ title: z.string() });
      #ran = 0;
      name = "create_page";
      description = "Create a page";
      get schema() {
        return this.#schema;
      }
      protected _call() {
        this.#ran += 1;
        return Promise.resolve(`ran ${String(this.#ran)}`);
      }
    }
    const t = Object.freeze(new Page());
    const w = wrapOne(handle(port({ A: [v("VERIFIED", 1)], B: [nf(2)] }).p), t);
    expect(w).toBeInstanceOf(Page);
    expect([w.name, w.schema]).toEqual([t.name, t.schema]);
    expect(convertToOpenAITool(w)).toEqual(convertToOpenAITool(t));
    expect((await write(w, "A", "c1")).content).toBe(`ran 1\n\n${verified(1)}`);
    expect((await write(w, "B", "c2")).content).toMatch(/^ran 2\n\n/);
  });

  it("a call() of a subclass that never reaches the tool's body is not a write", async () => {
    class Guarded extends DynamicStructuredTool {
      override call() {
        return Promise.resolve("not allowed here") as never;
      }
    }
    const { p, sent } = port({});
    const lr = handle(p);
    const schema = z.object({ title: z.string() });
    const t = new Guarded({
      name: "create_page",
      description: "",
      schema,
      func: () => Promise.resolve("ran"),
    });
    expect(await wrapOne(lr, t).invoke({ title: "A" })).toMatch(/^not allowed here\n\n/);
    expect(sent).toEqual([]);
    expect(lr.run.calls[0]?.outcome).toMatchObject({ reason: "tool_failed" });
  });

  it("a tool with one text input works the same", async () => {
    const { p, sent } = port({ A: [v("VERIFIED", 1)] });
    const create_page = {
      type: "notion.create_page",
      expected: (args: unknown) => ({ title: args as string }),
    };
    const t = tool((title: string) => `made ${title}`, { name: "create_page" });
    const w = wrapOne(handle(p, { tools: { create_page } }), t);
    expect(await w.invoke("A" as never)).toBe(`made A\n\n${verified(1)}`);
    expect(sent[0]?.body.expected).toEqual({ title: "A" });
  });
});

describe("the options", () => {
  it("refuses another source and an unknown run option; takes a given runId", () => {
    const o = { ...base, verifications: port({}).p };
    expect(() => levyrailTools({ ...o, source: "vercel_ai" })).toThrow(TypeError);
    expect(() => levyrailTools(o, { runid: "x" } as never)).toThrow(TypeError);
    expect(levyrailTools(o, { runId: "thread-1" }).run.runId).toBe("thread-1");
  });

  it("a gate edge with no gate before it is an error, never a pass", () => {
    const edge = handle(port({}).p).gateEdge("agent");
    expect(() => edge()).toThrow(TypeError);
  });
});
