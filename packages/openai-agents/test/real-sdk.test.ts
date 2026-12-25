// The package with the real SDK (`@openai/agents-core`, an exact dev dependency) and a fake model:
// no network, no key. Types: a real `tool()` and a real run result fit this package's structural
// types. Behaviour: what the model receives, a tool's own throw, the outer loop and an approval.
import { Agent, Runner, Usage, tool } from "@openai/agents-core";
import type { FunctionTool, Model, ModelRequest, ModelResponse } from "@openai/agents-core";
import { LevyrailGateError, type VerificationsPort } from "@levyrail/sdk";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { levyrailAgents, type FunctionToolLike, type RunResultLike } from "../src/index.js";

const id = (n: number) => `3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b${String(n).padStart(2, "0")}`;
const v = (verdict: string, n: number, code: string | null = null) => ({
  verification_id: id(n),
  state: "done",
  verdict,
  code,
  failed: verdict === "MISMATCH" ? code : null,
});
function port(creates: unknown[]) {
  const sent: Record<string, unknown>[] = [];
  const p: VerificationsPort = {
    create: (body) => {
      sent.push(structuredClone(body));
      return Promise.resolve(creates.shift());
    },
    get: () => Promise.reject(new Error("no read expected")),
  };
  return { p, sent };
}

type Output = ModelResponse["output"][number];
const say = (text: string): Output => ({
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text }],
});
const use = (name: string, args: unknown, callId: string): Output => ({
  type: "function_call",
  name,
  callId,
  status: "completed",
  arguments: JSON.stringify(args),
});
/** A model that answers each turn with the next entry and keeps what it was given. */
function fakeModel(turns: Output[][]) {
  const inputs: ModelRequest["input"][] = [];
  const model: Model = {
    getResponse: (request) => {
      inputs.push(structuredClone(request.input));
      return Promise.resolve({ usage: new Usage(), output: turns.shift() ?? [say("done")] });
    },
    getStreamedResponse: () => {
      throw new Error("not streamed here");
    },
  };
  return { model, inputs };
}
const options = {
  tools: {
    create_page: {
      type: "notion.create_page",
      expected: (args: unknown) => ({ title: (args as { title: string }).title }),
      objectId: (_a: unknown, result: unknown) => (result as { id: string }).id,
    },
  },
};
const runner = new Runner({ tracingDisabled: true });

function setup(
  creates: unknown[],
  turns: Output[][],
  body: () => unknown = () => ({ id: "p1" }),
  extra: { needsApproval?: boolean } = {},
) {
  const { p, sent } = port(creates);
  const { model, inputs } = fakeModel(turns);
  const lr = levyrailAgents({ ...options, verifications: p });
  const createPage = tool({
    name: "create_page",
    description: "Create a page",
    parameters: z.object({ title: z.string() }),
    execute: lr.execute("create_page", body),
    ...extra,
  });
  const agent = new Agent({ name: "writer", model, tools: lr.wrap([createPage]) });
  type Input = Parameters<typeof runner.run<typeof agent>>[1];
  const go = (input: unknown) => runner.run(agent, input as Input);
  return { lr, sent, inputs, go };
}
const outputs = (input: ModelRequest["input"] | undefined) =>
  JSON.stringify(
    (Array.isArray(input) ? input : []).filter((i) => i.type === "function_call_result"),
  );

describe("the real SDK with a fake model", () => {
  it("a real tool and a real result fit the structural types; a hosted tool does not", () => {
    expectTypeOf<FunctionTool>().toExtend<FunctionToolLike>();
    expectTypeOf<Awaited<ReturnType<ReturnType<typeof setup>["go"]>>>().toExtend<RunResultLike>();
    expectTypeOf<{ type: "hosted_tool"; name: string }>().not.toExtend<FunctionToolLike>();
    expect(true).toBe(true);
  });

  it("one run: one POST with the SDK's callId, and the model receives the result and the line", async () => {
    const t = setup([v("VERIFIED", 1)], [[use("create_page", { title: "A" }, "call_1")]]);
    const { gate } = await t.lr.runWithGate(t.go, "make a page");
    expect(gate).toMatchObject({ passed: true, verificationIds: [id(1)] });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({
      external: { source: "openai_agents", action_id: "call_1" },
    });
    expect(outputs(t.inputs[1])).toContain("[levyrail] VERIFIED notion.create_page");
  });

  it("a tool that throws: tool_failed, nothing sent, and no success for the run", async () => {
    const t = setup([v("VERIFIED", 1)], [[use("create_page", { title: "A" }, "call_1")]], () => {
      throw new Error("notion down");
    });
    await expect(t.lr.runWithGate(t.go, "make a page")).rejects.toBeInstanceOf(LevyrailGateError);
    expect(t.sent).toHaveLength(0);
    expect(t.lr.run.calls[0]?.outcome).toMatchObject({ reason: "tool_failed" });
  });

  it("a MISMATCH: the real history runs again with the gate's message, and the fix passes", async () => {
    const t = setup(
      [v("MISMATCH", 1, "title"), v("VERIFIED", 2)],
      [[use("create_page", { title: "A" }, "call_1")], [say("done")], [say("fixed it")]],
    );
    const { result, gate } = await t.lr.runWithGate(t.go, "make a page");
    expect(gate?.passed).toBe(true);
    expect(result.finalOutput).toBe("fixed it");
    expect(JSON.stringify(t.inputs[2]?.slice(-1))).toMatch(/"role":"user".*differs at the source/);
  });

  it("an approval: gate null and the tool has not run; the resumed state runs it once", async () => {
    let ran = 0;
    const t = setup(
      [v("VERIFIED", 1)],
      [[use("create_page", { title: "A" }, "call_1")]],
      () => {
        ran += 1;
        return { id: "p1" };
      },
      { needsApproval: true },
    );
    const first = await t.lr.runWithGate(t.go, "make a page");
    expect([first.gate, ran]).toEqual([null, 0]);
    const [asked] = first.result.interruptions;
    if (asked === undefined) throw new Error("an interruption was expected");
    first.result.state.approve(asked);
    const second = await t.lr.runWithGate(t.go, first.result.state);
    expect([second.gate?.passed, ran]).toEqual([true, 1]);
  });
});
