// Stand-ins for a run against the contract mock: a model that costs nothing and a Notion that is
// not there. Your own project needs neither.
import { MockLanguageModelV4 } from "ai/test";

/** The AI SDK's mock model: it calls the tool once, then says it is done, whatever happened. */
export const fakeModel = (title: string): MockLanguageModelV4 =>
  new MockLanguageModelV4({
    doGenerate: ({ prompt }) => {
      const called = prompt.some((m) => m.role === "tool");
      return Promise.resolve({
        content: called
          ? [{ type: "text", text: "Done: the page is there." }]
          : [
              {
                type: "tool-call",
                toolCallId: "call_1",
                toolName: "create_notion_page",
                input: JSON.stringify({ title }),
              },
            ],
        finishReason: { unified: called ? "stop" : "tool-calls", raw: undefined },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
        warnings: [],
      });
    },
  });

/**
 * Answers a page create as Notion does, and keeps the requests. The contract mock never asks it
 * anything: the mock's verdict comes from the start of the page's id. So for a page "saved" with
 * another title, this gives the id the mock answers MISMATCH for.
 */
export function fakeNotion(options: { wrongTitle?: boolean } = {}) {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const fetch = (url: string, init?: RequestInit): Promise<Response> => {
    requests.push({ url, init });
    const id = `${options.wrongTitle === true ? "wrong-title-" : ""}${crypto.randomUUID()}`;
    return Promise.resolve(Response.json({ object: "page", id }));
  };
  return { fetch, requests };
}
