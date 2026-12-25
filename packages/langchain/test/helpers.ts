// A fake of ADR-032's two routes, and the real LangChain and LangGraph (exact dev dependencies) with
// LangChain's own fake chat model: no network, no key.
import {
  AIMessage,
  type AIMessageFields,
  type BaseMessage,
  type BaseMessageLike,
} from "@langchain/core/messages";
import { ToolMessage, coerceMessageLikeToMessage } from "@langchain/core/messages";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import type { MemorySaver } from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import { fakeModel, type FakeBuiltModel } from "@langchain/core/testing";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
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
export const nf = (n: number) => v("NOT_FOUND", n, "page_not_found");
export const reading = (n: number) => ({
  verification_id: id(n),
  state: "reading",
  verdict: null,
});
export const verified = (n: number) =>
  `[levyrail] VERIFIED notion.create_page (verification ${id(n)}).`;

/**
 * Each create answers by the title it asks about, never by its order of arrival: the next entry of
 * that title's list. An Error is a rejection.
 */
export function port(creates: Record<string, unknown[]>, gets: unknown[] = []) {
  const sent: { body: Record<string, unknown>; key: string }[] = [];
  const next = (list: unknown[] | undefined) => {
    const x = list?.shift() ?? new Error("the fake has no answer for this");
    return x instanceof Error ? Promise.reject(x) : Promise.resolve(x);
  };
  const p: VerificationsPort = {
    create: (body, { idempotencyKey }) => {
      sent.push({ body: structuredClone(body), key: idempotencyKey });
      return next(creates[(body.expected as { title: string }).title]);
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

/** A tool that writes a page and counts its runs. */
export function pageTool(
  body: (input: { title: string }) => unknown = () => ({ id: "p1" }),
  fields: Record<string, unknown> = {},
) {
  const ran: string[] = [];
  const t = tool(
    (input: { title: string }) => {
      ran.push(input.title);
      return body(input);
    },
    {
      name: "create_page",
      description: "Create a page",
      schema: z.object({ title: z.string() }),
      ...fields,
    },
  ) as unknown as StructuredToolInterface;
  return { t, ran };
}
export const wrapOne = (lr: LevyrailTools, t: unknown) =>
  lr.wrap([t])[0] as StructuredToolInterface;
export const toolCall = (title: string, callId: string, name = "create_page") => ({
  type: "tool_call" as const,
  id: callId,
  name,
  args: { title },
});
/** One write as a tool node makes it: a ToolCall in, a ToolMessage out. */
export const write = (t: StructuredToolInterface, title: string, callId: string) =>
  t.invoke(toolCall(title, callId)) as Promise<ToolMessage>;

/** One turn of the fake model: the text it ends with, or the tool calls it makes. */
type Turn = string | ReturnType<typeof toolCall>[];
export const model = (...turns: Turn[]): FakeBuiltModel => {
  const m = fakeModel();
  for (const t of turns)
    if (typeof t === "string") m.respond(new AIMessage(t));
    else {
      const fields: AIMessageFields = { content: "", tool_calls: t };
      m.respond(new AIMessage(fields));
    }
  return m;
};
/** What the model was given at its n-th turn. */
export const given = (m: FakeBuiltModel, n: number) =>
  (m.calls[n]?.messages ?? []).map((x) => x.text).join("\n---\n");

/** The hand-written loop of plain LangChain: the model, its tool calls, and again. */
export function plainAgent(m: FakeBuiltModel, tools: StructuredToolInterface[]) {
  const bound = m.bindTools(tools as never);
  return async (messages: BaseMessageLike[]): Promise<BaseMessage[]> => {
    const history = messages.map(coerceMessageLikeToMessage);
    for (;;) {
      const ai = await bound.invoke(history);
      history.push(ai);
      if (!ai.tool_calls?.length) return history;
      history.push(
        ...(await Promise.all(
          ai.tool_calls.map((c) => {
            const t = tools.find((x) => x.name === c.name) as StructuredToolInterface;
            return t.invoke({ ...c, type: "tool_call" }) as Promise<ToolMessage>;
          }),
        )),
      );
    }
  };
}

/** The agent of LangGraph's guide: the model, a tool node, and again; then the end, or the gate. */
export function graphAgent(
  m: FakeBuiltModel,
  tools: StructuredToolInterface[],
  options: { checkpointer?: MemorySaver; gate?: LevyrailTools; [breakpoint: string]: unknown } = {},
) {
  const { gate, ...compile } = options;
  const bound = m.bindTools(tools as never);
  const g = new StateGraph(MessagesAnnotation)
    .addNode("agent", async ({ messages }) => ({ messages: [await bound.invoke(messages)] }))
    .addNode("tools", new ToolNode(tools))
    .addEdge(START, "agent")
    .addEdge("tools", "agent");
  if (gate === undefined)
    return g.addConditionalEdges("agent", toolsCondition, ["tools", END]).compile(compile);
  return g
    .addNode("gate", gate.gateNode)
    .addConditionalEdges("agent", toolsCondition, { tools: "tools", [END]: "gate" })
    .addConditionalEdges("gate", gate.gateEdge("agent"), ["agent", END])
    .compile(compile);
}
