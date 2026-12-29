// ADR-033 §4 through the OpenAI Agents SDK's wrapping. `sdkTool` stands in for the SDK's `tool()`
// (`@openai/agents-core` 0.25.0) where it matters: its `invoke` parses the arguments, calls
// `execute(input, context, details)`, and turns a throw into text for the model, so a wrapper of
// `invoke` would never see it. `runWithGate` drives a fake runner. The logic is the core's; these
// cases pin the wrapping: what the model gets, what is refused, and when the run goes on.
import { LevyrailGateError, type VerificationsPort } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import {
  LevyrailRefusal,
  SOURCE,
  levyrailAgents,
  type Execute,
  type FunctionToolLike,
} from "../src/index.js";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const id = (n: number) => `3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b${String(n).padStart(2, "0")}`;
const v = (verdict: string, n: number, code: string | null = null) => ({
  verification_id: id(n),
  state: "done",
  verdict,
  code,
  failed: verdict === "MISMATCH" ? code : null,
});
const reading = (n: number) => ({ verification_id: id(n), state: "reading", verdict: null });
const SDK_ERROR_TEXT = "An error occurred while running the tool.";

function port(creates: unknown[], gets: unknown[] = []) {
  const sent: { body: Record<string, unknown>; key: string }[] = [];
  const read: string[] = [];
  const p: VerificationsPort = {
    create: (body, { idempotencyKey }) => {
      sent.push({ body: structuredClone(body), key: idempotencyKey });
      const x = creates.shift();
      return x instanceof Error ? Promise.reject(x) : Promise.resolve(x);
    },
    get: (vid) => {
      read.push(vid);
      return Promise.resolve(gets.shift());
    },
  };
  return { p, sent, read };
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

/** The SDK's `tool()` as far as this package depends on it. */
function sdkTool(name: string, execute: Execute<unknown, unknown>): FunctionToolLike {
  return {
    type: "function",
    name,
    invoke: async (ctx, input, details) => {
      try {
        return await execute(JSON.parse(input) as unknown, ctx, details);
      } catch {
        return SDK_ERROR_TEXT; // the SDK's default errorFunction
      }
    },
  };
}
/** A tool body counting its runs. */
function body(...given: [unknown?]) {
  const result = given.length > 0 ? given[0] : { id: "p1" };
  const ran: unknown[] = [];
  const fn = (input: unknown) => {
    ran.push(input);
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  };
  return { fn, ran };
}
const call = (t: FunctionToolLike, args: unknown, callId?: string) =>
  t.invoke(
    {} as never,
    typeof args === "string" ? args : JSON.stringify(args),
    (callId === undefined ? undefined : { toolCall: { callId } }) as never,
  );
const page = (lr: ReturnType<typeof make>, fn: Execute<unknown, unknown> = body().fn) =>
  sdkTool("create_page", lr.execute("create_page", fn));

describe("a mapped tool through execute (§4 cases 1, 9, 15, 16)", () => {
  it("runs once, sends one POST with the call id, and adds the line to the result", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    const lr = make(p);
    const b = body();
    const out = await call(page(lr, b.fn), { title: "Canary 7781" }, "call_01");
    expect(b.ran).toEqual([{ title: "Canary 7781" }]);
    expect(out).toBe(
      `{"id":"p1"}\n\n[levyrail] VERIFIED notion.create_page (verification ${id(1)}).`,
    );
    expect(sent[0]?.body).toMatchObject({ external: { source: SOURCE, action_id: "call_01" } });
    expect(sent[0]?.key).toMatch(/^lr-va-[0-9a-f]{64}$/);
    expect(JSON.stringify(sent[0]?.body)).not.toMatch(/org|client|agent_id/);
    expect(String(out).split("\n\n")[1]).not.toContain("Canary");
  });

  it("with no call id the action_id is a fresh UUID", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    await call(page(make(p)), { title: "A" });
    const actionId = (sent[0]?.body.external as { action_id: string }).action_id;
    expect(actionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("a tool that throws, caught by tool(): no POST, tool_failed, the SDK's own text", async () => {
    const { p, sent } = port([v("NOT_FOUND", 1, "page_not_found")]);
    const lr = make(p);
    expect(await call(page(lr, body(new Error("notion down")).fn), { title: "A" }, "c1")).toBe(
      SDK_ERROR_TEXT,
    );
    expect(sent).toHaveLength(0);
    expect(lr.run.calls[0]?.outcome).toMatchObject({ state: "NOT_CHECKED", reason: "tool_failed" });
  });

  it("a string result gets the line after it; undefined gets the line alone", async () => {
    const lr = make(port([v("VERIFIED", 1), v("VERIFIED", 2)]).p, {
      tools: { create_page: { ...tools.create_page, objectId: () => "p1" } },
    });
    expect(await call(page(lr, body("made").fn), { title: "A" }, "c1")).toMatch(
      /^made\n\n\[levyrail\] VERIFIED/,
    );
    expect(await call(page(lr, body(undefined).fn), { title: "B" }, "c2")).toMatch(
      /^\[levyrail\] VERIFIED/,
    );
  });

  it("the SDK's output items stay items, and the line is one more text item", async () => {
    const lr = make(port([v("VERIFIED", 1), v("VERIFIED", 2)]).p, {
      tools: { create_page: { ...tools.create_page, objectId: () => "p1" } },
    });
    const img = { type: "image", image: "data:image/png;base64,AAAA" };
    const one = (await call(page(lr, body(img).fn), { title: "A" }, "c1")) as unknown[];
    expect(one[0]).toEqual(img);
    expect(one[1]).toMatchObject({ type: "text" });
    expect((one[1] as { text: string }).text).toMatch(/^\[levyrail\] /);
    const two = (await call(page(lr, body([img, img]).fn), { title: "B" }, "c2")) as unknown[];
    expect(two).toHaveLength(3);
  });

  it("a result with no JSON form still gets the line", async () => {
    const lr = make(port([v("VERIFIED", 1)]).p, {
      tools: { create_page: { ...tools.create_page, objectId: () => "p1" } },
    });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(await call(page(lr, body(circular).fn), { title: "A" }, "c1")).toMatch(
      /^\(the tool's result has no JSON form\)\n\n\[levyrail\] VERIFIED/,
    );
  });

  it("structured: the result goes as it is; the verdict is on the handle", async () => {
    const lr = make(port([v("VERIFIED", 1)]).p);
    const t = sdkTool("create_page", lr.execute("create_page", body().fn, { structured: true }));
    expect(await call(t, { title: "A" }, "c1")).toEqual({ id: "p1" });
    expect(lr.run.calls[0]?.outcome).toMatchObject({ state: "VERIFIED" });
  });

  it("a port that throws: the tool's result still comes back, marked not confirmed", async () => {
    const lr = make(port([new Error("socket hang up")]).p);
    expect(await call(page(lr), { title: "A" }, "c1")).toMatch(/NOT CONFIRMED/);
  });

  it("a 202 leaves READING; the gate reads the verdict and passes (case 6)", async () => {
    const { p, read } = port([reading(1)], [v("VERIFIED", 1)]);
    const lr = make(p);
    expect(await call(page(lr), { title: "A" }, "c1")).toMatch(/NOT CONFIRMED/);
    expect((await lr.finish()).passed).toBe(true);
    expect(read).toEqual([id(1)]);
  });

  it("execute for a name not in the map is a TypeError", () => {
    expect(() => make(port([]).p).execute("send_email", body().fn)).toThrow(TypeError);
  });
});

describe("refusals before the tool runs (§4 cases 4, 10)", () => {
  it("the same write again after NOT_FOUND is refused, and the tool runs once", async () => {
    const { p, sent } = port([v("NOT_FOUND", 1, "page_not_found")]);
    const lr = make(p);
    const b = body();
    const t = page(lr, b.fn);
    await call(t, { title: "A" }, "c1");
    const again = await call(t, { title: "A" }, "c2");
    expect(again).toMatch(/\S/);
    expect(again).not.toBe(SDK_ERROR_TEXT);
    expect([b.ran.length, sent.length]).toEqual([1, 1]);
  });

  it("structured: a refusal is thrown as LevyrailRefusal, and the tool does not run", async () => {
    const lr = make(port([v("NOT_FOUND", 1, "page_not_found")]).p);
    const b = body();
    const ex = lr.execute("create_page", b.fn, { structured: true });
    await ex({ title: "A" });
    await expect(ex({ title: "A" })).rejects.toBeInstanceOf(LevyrailRefusal);
    expect(b.ran).toHaveLength(1);
  });

  it("unmapped block: an unmapped tool is refused; a readOnly one and a hosted one are as they were", async () => {
    const lr = make(port([]).p, { unmapped: "block", readOnly: ["read_page"] });
    const send = body("sent");
    const reader = sdkTool("read_page", () => "text");
    const hosted = { type: "hosted_tool", name: "web_search" };
    const [s, r, h] = lr.wrap<unknown>([sdkTool("send_email", send.fn), reader, hosted]);
    expect(await call(s as FunctionToolLike, { to: "x" }, "c1")).toMatch(/\S/);
    expect(send.ran).toHaveLength(0);
    expect(r).toBe(reader);
    expect(h).toBe(hosted);
    expect(await call(s as FunctionToolLike, "not json", "c2")).toMatch(/\S/);
  });

  it("unmapped allow: wrap returns every tool as it is", () => {
    const lr = make(port([]).p);
    const t = sdkTool("send_email", body().fn);
    expect(lr.wrap([t])[0]).toBe(t);
  });

  it("wrap: a mapped tool built with execute is as it is; one built without is a TypeError", () => {
    const lr = make(port([]).p);
    const raw = sdkTool("create_page", body().fn);
    expect(() => lr.wrap([raw])).toThrow(TypeError);
    const t = page(lr);
    expect(lr.wrap([t])[0]).toBe(t);
  });

  it("minVerified 1: a write only through an unmapped tool does not pass (case 11)", async () => {
    const lr = make(port([]).p);
    const [s] = lr.wrap([sdkTool("send_email", body("sent").fn)]);
    expect(await call(s as FunctionToolLike, { to: "x" }, "c1")).toBe("sent");
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});

describe("runWithGate, the outer loop (§2.4; §4 cases 2, 3, 5)", () => {
  /** A runner whose each run calls the mapped tool once with the next title. */
  function runner(lr: ReturnType<typeof make>, titles: string[]) {
    const t = page(lr);
    const inputs: unknown[] = [];
    let n = 0;
    const run = async (input: unknown) => {
      inputs.push(input);
      const title = titles[n] ?? "same";
      n += 1;
      await call(t, { title }, `call_${String(n)}`);
      return {
        history: [...(Array.isArray(input) ? (input as unknown[]) : [input]), `ran ${title}`],
      };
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

  it("an interruption returns with no gate; the resumed state is the next input", async () => {
    const lr = make(port([v("VERIFIED", 1)]).p);
    const r = await lr.runWithGate(
      () => Promise.resolve({ history: [], interruptions: [{}] }),
      "go",
    );
    expect(r.gate).toBeNull();
    const state = { resumed: true };
    const seen: unknown[] = [];
    const t = page(lr);
    const resumed = await lr.runWithGate(async (input) => {
      seen.push(input);
      await call(t, { title: "A" }, "c1");
      return { history: [] };
    }, state);
    expect([resumed.gate?.passed, seen[0]]).toEqual([true, state]);
  });

  it("the SDK's turn limit ends the run: one LevyrailGateError with the SDK's error as cause", async () => {
    const lr = make(port([v("NOT_FOUND", 1, "page_not_found")]).p);
    const t = page(lr);
    const limit = Object.assign(new Error("Max turns (10) exceeded"), {
      name: "MaxTurnsExceededError",
    });
    const failing = async () => {
      await call(t, { title: "A" }, "c1");
      throw limit;
    };
    const e = await lr.runWithGate(failing, "go").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LevyrailGateError);
    expect((e as { cause: unknown }).cause).toBe(limit);
  });

  it("any other SDK error is that error, even while the gate is failing, and nothing is sent", async () => {
    const { p, sent } = port([v("NOT_FOUND", 1, "page_not_found")]);
    const lr = make(p);
    const t = page(lr);
    const boom = new Error("model 500");
    const failing = async () => {
      await call(t, { title: "A" }, "c1");
      throw boom;
    };
    await expect(lr.runWithGate(failing, "go")).rejects.toBe(boom);
    expect(sent).toHaveLength(1);
  });

  it("a turn limit while the gate would pass is the SDK's error", async () => {
    const lr = make(port([]).p, { minVerified: 0 });
    const limit = Object.assign(new Error("Max turns"), { name: "MaxTurnsExceededError" });
    await expect(lr.runWithGate(() => Promise.reject(limit), "go")).rejects.toBe(limit);
  });

  it("one handle is one run: a second run never passes on the first one's write", async () => {
    const lr = make(port([v("VERIFIED", 1)]).p);
    const { run, inputs } = runner(lr, ["A"]);
    const first = lr.runWithGate(run, "go");
    await expect(lr.runWithGate(run, "at once")).rejects.toThrow(/already running/);
    expect((await first).gate?.passed).toBe(true);
    await expect(lr.runWithGate(run, "again")).rejects.toThrow(/has ended/);
    expect(inputs).toHaveLength(1);
    const failed = make(port([]).p, { maxGateRounds: 0 });
    const idle = () => Promise.resolve({ history: [] });
    await expect(failed.runWithGate(idle, "go")).rejects.toBeInstanceOf(LevyrailGateError);
    await expect(failed.runWithGate(idle, "go")).rejects.toThrow(/has ended/);
    const streamed = make(port([]).p, { minVerified: 0 });
    await streamed.finish();
    await expect(streamed.runWithGate(idle, "go")).rejects.toThrow(/has ended/);
  });

  it("a second streamed run never passes on the first one's write", async () => {
    const lr = make(port([v("VERIFIED", 1)]).p);
    await call(page(lr), { title: "A" }, "c1");
    expect((await lr.finish()).passed).toBe(true);
    // the second stream wrote nothing
    await expect(lr.finish()).rejects.toThrow(/has ended/);
    const failed = make(port([]).p);
    await expect(failed.finish()).rejects.toBeInstanceOf(LevyrailGateError);
    await expect(failed.finish()).rejects.toThrow(/has ended/);
  });

  it("finish() is refused during runWithGate and after it, and does not end the running one", async () => {
    const lr = make(port([v("VERIFIED", 1)]).p);
    const first = lr.runWithGate(runner(lr, ["A"]).run, "go");
    await expect(lr.finish()).rejects.toThrow(/already running/);
    expect((await first).gate?.passed).toBe(true);
    await expect(lr.finish()).rejects.toThrow(/has ended/);
  });

  it("a run that the SDK's own error stopped may go on", async () => {
    const lr = make(port([v("VERIFIED", 1)]).p);
    const down = () => Promise.reject(new Error("model down"));
    await expect(lr.runWithGate(down, "go")).rejects.toThrow("model down");
    expect((await lr.runWithGate(runner(lr, ["A"]).run, "go")).gate?.passed).toBe(true);
  });

  it("finish(): the end of a streamed run", async () => {
    const lr = make(port([v("PENDING", 1, "not_published")]).p);
    await call(page(lr), { title: "A" }, "c1");
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});

describe("parallel calls and two tenants (§4 cases 12, 13)", () => {
  it("three parallel calls: three entries, three keys", async () => {
    const { p, sent } = port([v("VERIFIED", 1), v("VERIFIED", 2), v("VERIFIED", 3)]);
    const lr = make(p);
    const t = page(lr);
    await Promise.all(["a", "b", "c"].map((x) => call(t, { title: x }, `c_${x}`)));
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
    const opts = { tools, verifications: factory, now: () => NOW };
    const lrA = levyrailAgents(opts, { apiKey: "lr_test_org_a" });
    const lrB = levyrailAgents(opts, { apiKey: "lr_test_org_b" });
    await Promise.all([
      call(page(lrA), { title: "A" }, "c1"),
      call(page(lrB), { title: "B" }, "c1"),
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
