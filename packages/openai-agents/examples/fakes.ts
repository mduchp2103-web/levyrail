// Stand-ins for a run against the contract mock: a model that costs nothing and a Notion that is
// not there. Your own project needs neither.
import { Usage, type Model, type ModelResponse } from "@openai/agents-core";

type Output = ModelResponse["output"][number];

/** The model asks for the page. */
export const use = (title: string, callId: string): Output => ({
  type: "function_call",
  name: "create_notion_page",
  callId,
  status: "completed",
  arguments: JSON.stringify({ title }),
});

const done: Output = {
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "Done: the page is there." }],
};

/** The SDK's `Model` interface with fixed turns. After them it says it is done, whatever happened. */
export function scriptedModel(script: readonly Output[]): Model {
  const turns = [...script];
  return {
    getResponse: () => Promise.resolve({ usage: new Usage(), output: [turns.shift() ?? done] }),
    getStreamedResponse: () => {
      throw new Error("this example does not stream");
    },
  };
}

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
