// Stand-ins for a run against the contract mock: a model that costs nothing and a Notion that is
// not there. Your own project needs neither.
import { AIMessage } from "@langchain/core/messages";
import { fakeModel, type FakeBuiltModel } from "@langchain/core/testing";

/** The model asks for the page. */
export const use = (title: string, id: string): AIMessage =>
  new AIMessage({
    content: "",
    tool_calls: [{ type: "tool_call", id, name: "create_notion_page", args: { title } }],
  });

/** LangChain's fake chat model with fixed turns. After them it says it is done, whatever happened. */
export function scriptedModel(script: readonly AIMessage[]): FakeBuiltModel {
  const model = fakeModel();
  // one end for each run of the agent: the first, and one for each round of the gate
  const ends = Array.from({ length: 3 }, () => new AIMessage("Done: the page is there."));
  for (const turn of [...script, ...ends]) model.respond(turn);
  return model;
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
