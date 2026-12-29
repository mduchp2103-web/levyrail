// A fake of ADR-032's two routes, and the real AI SDK (`ai`, an exact dev dependency) with its own
// mock model: no network, no key.
import { generateText, isStepCount, streamText, tool, type ModelMessage, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { VerificationsPort } from "@levyrail/sdk";
import { z } from "zod";
import { levyrailTools, type LevyrailTools } from "../src/index.js";

export const NOW = Date.parse("2026-12-24T12:00:00.000Z");
export const id = (n: number) => `3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b${String(n).padStart(2, "0")}`;
export const v = (verdict: string, n: number, code: string | null = null) => ({
  verification_id: id(n),
  state: "done",
  verdict,
  code,
  failed: verdict === "MISMATCH" ? code : null,
});

/** Each create or get answers the next entry; an Error is a rejection. */
export function port(creates: unknown[], gets: unknown[] = []) {
  const sent: { body: Record<string, unknown>; key: string }[] = [];
  const next = (list: unknown[]) => {
    const x = list.shift();
    return x instanceof Error ? Promise.reject(x) : Promise.resolve(x);
  };
  const p: VerificationsPort = {
    create: (body, { idempotencyKey }) => {
      sent.push({ body: structuredClone(body), key: idempotencyKey });
      return next(creates);
    },
    get: () => next(gets),
  };
  return { p, sent };
}

export const base = {
  tools: {
    create_page: {
      type: "notion.create_page",
      expected: (args: unknown) => ({ title: (args as { title: string }).title }),
      objectId: () => "p1",
    },
  },
  now: () => NOW,
};
export const handle = (p: VerificationsPort, o: Record<string, unknown> = {}) =>
  levyrailTools({ ...base, verifications: p, ...o });

type Generated = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;
type Content = Generated["content"][number];
type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer P>
    ? P
    : never;
export const say = (text: string): Content => ({ type: "text", text });
export const use = (toolName: string, input: unknown, toolCallId: string): Content => ({
  type: "tool-call",
  toolCallId,
  toolName,
  input: JSON.stringify(input),
});
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const finish = (content: Content[]) => ({
  unified: content.some((c) => c.type === "tool-call")
    ? ("tool-calls" as const)
    : ("stop" as const),
  raw: undefined,
});

/** The SDK's mock model: each turn answers with the next entry, then with "done". */
export function mockModel(turns: Content[][]) {
  const take = () => turns.shift() ?? [say("done")];
  return new MockLanguageModelV4({
    doGenerate: () => {
      const content = take();
      return Promise.resolve({ content, finishReason: finish(content), usage, warnings: [] });
    },
    doStream: () => {
      const content = take();
      const parts: StreamPart[] = content.flatMap((c): StreamPart[] =>
        c.type === "text"
          ? [
              { type: "text-start", id: "t" },
              { type: "text-delta", id: "t", delta: c.text },
              { type: "text-end", id: "t" },
            ]
          : [c as StreamPart],
      );
      parts.push({ type: "finish", finishReason: finish(content), usage });
      return Promise.resolve({
        stream: new ReadableStream<StreamPart>({
          start: (c) => {
            for (const x of parts) c.enqueue(x);
            c.close();
          },
        }),
      });
    },
  });
}

/** A tool that writes a page and counts its runs. */
export function pageTool(body: (input: { title: string }) => unknown = () => ({ id: "p1" })) {
  const ran: string[] = [];
  const t = tool({
    description: "Create a page",
    inputSchema: z.object({ title: z.string() }),
    execute: (input) => {
      ran.push(input.title);
      return body(input);
    },
  });
  return { t, ran };
}

/** One handle, one mock model, and the two ways to run it. */
export function setup(
  lr: LevyrailTools,
  turns: Content[][],
  tools: ToolSet,
  toolApproval: Record<string, "user-approval"> = {},
) {
  const model = mockModel(turns);
  const wrapped = lr.wrap(tools);
  const go = (messages: ModelMessage[], steps = 10) =>
    generateText({ model, tools: wrapped, messages, toolApproval, stopWhen: isStepCount(steps) });
  const stream = (prompt: string) =>
    streamText({ model, tools: wrapped, prompt, stopWhen: isStepCount(10) });
  /** What the model was given at its n-th turn. */
  const given = (n: number) => JSON.stringify(model.doGenerateCalls[n]?.prompt ?? null);
  /** Only the tool results of it. */
  const results = (n: number) =>
    JSON.stringify((model.doGenerateCalls[n]?.prompt ?? []).filter((m) => m.role === "tool"));
  return { go, stream, given, results, model, wrapped };
}
