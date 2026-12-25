// An agent makes one Notion page with its own tool. Levyrail then reads the page at the source, and
// the run ends as done only if the page is there as the tool was asked to make it.
// How to run it, and what a pass means: README.md in this folder.
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { coerceMessageLikeToMessage, type BaseMessageLike } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import { levyrailTools } from "@levyrail/langchain";
import { LevyrailGateError, type GateResult } from "@levyrail/sdk";
import { z } from "zod";
import { fakeNotion, scriptedModel, use } from "./fakes.js";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Your agent's own access to Notion. Levyrail never sees this token. */
export const notionClient = (token: string, parent: string, request: Fetch = fetch) => ({
  parent,
  /** One request, never repeated: after an error or a timeout the page may still be there. */
  async create(title: string): Promise<{ id: string }> {
    const response = await request("https://api.notion.com/v1/pages", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "Content-Type": "application/json",
        "Notion-Version": "2022-06-28",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        parent: { page_id: parent },
        properties: { title: { title: [{ text: { content: title } }] } },
      }),
    });
    if (!response.ok) throw new Error(`Notion returned ${response.status}`);
    return (await response.json()) as { id: string };
  },
});

export interface Options {
  readonly apiKey: string;
  readonly baseUrl: string;
  /** Any LangChain chat model that can call tools. */
  readonly model: BaseChatModel;
  readonly notion: ReturnType<typeof notionClient>;
  readonly title: string;
  /** The Levyrail connector account to read with, if your org has more than one for Notion. */
  readonly account?: string | undefined;
}

/** One agent run. It throws `LevyrailGateError` when the page is not verified. */
export async function makePage(o: Options): Promise<GateResult> {
  const levyrail = levyrailTools(
    {
      apiKey: o.apiKey,
      baseUrl: o.baseUrl,
      tools: {
        create_notion_page: {
          type: "notion.create_page",
          expected: (args) => ({
            parent: { page_id: o.notion.parent },
            title: (args as { title: string }).title,
          }),
          objectId: (_args, result) => (result as { id: string }).id,
          account: (context) => (context as { account?: string }).account,
        },
      },
    },
    { context: { account: o.account } },
  );

  // Levyrail refuses the same call again. This also refuses one with another title, so a create
  // whose outcome is unknown is never followed by a second one.
  let sent = false;
  const createNotionPage = tool(
    ({ title }) => {
      if (sent) throw new Error("This run has sent its one page. Do not send another.");
      sent = true;
      return o.notion.create(title);
    },
    {
      name: "create_notion_page",
      description: "Create the Notion page. Call it once.",
      schema: z.object({ title: z.string().min(1).max(2000) }),
    },
  );
  const tools = levyrail.wrap([createNotionPage]);
  if (o.model.bindTools === undefined) throw new TypeError("This model cannot call tools");
  const model = o.model.bindTools(tools);
  const graph = new StateGraph(MessagesAnnotation)
    .addNode("agent", async ({ messages }) => ({ messages: [await model.invoke(messages)] }))
    .addNode("tools", new ToolNode(tools))
    .addEdge(START, "agent")
    .addConditionalEdges("agent", toolsCondition, ["tools", END])
    .addEdge("tools", "agent")
    .compile();

  const { gate } = await levyrail.runWithGate(
    (messages: BaseMessageLike[]) =>
      graph.invoke({ messages: messages.map(coerceMessageLikeToMessage) }, { recursionLimit: 10 }),
    `Create one Notion page with exactly this title: ${o.title}`,
  );
  // null: the run waits at an interrupt, and this graph has none
  if (gate === null) throw new Error("The run has not ended");
  return gate;
}

/** An empty variable is an unset one. */
const optional = (name: string): string | undefined => {
  const value = process.env[name];
  return value === "" ? undefined : value;
};
const env = (name: string): string => {
  const value = optional(name);
  if (value === undefined) throw new Error(`Set ${name}`);
  return value;
};

/** The 32 characters at the end of a Notion page's address, as Notion's API writes an id. */
const pageId = (raw: string): string => {
  const hex = raw.replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error("Use the parent page's 32-character id");
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
};

async function main(): Promise<void> {
  const production = "https://api.levyrail.com";
  const baseUrl = (optional("LEVYRAIL_BASE_URL") ?? production).replace(/\/+$/, "");
  // One switch: the real Levyrail with the real Notion, or the mock with the fake one. The mock would
  // call a real page VERIFIED without reading it, so the two are never mixed.
  const real = baseUrl === production;
  if (!real && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(baseUrl))
    throw new Error(`LEVYRAIL_BASE_URL is the mock's address on this machine, or unset`);
  const apiKey = env("LEVYRAIL_API_KEY");
  const title = optional("NOTION_TITLE") ?? `Made by an agent, ${new Date().toISOString()}`;
  const notion = real
    ? notionClient(env("NOTION_TOKEN"), pageId(env("NOTION_PARENT_PAGE_ID")))
    : notionClient(
        "no-token",
        "00000000-0000-4000-8000-000000000001",
        fakeNotion({ wrongTitle: process.argv.includes("--wrong-title") }).fetch,
      );
  // for a real model, put your own chat model here
  const model = scriptedModel([use(title, "call_1")]);
  const account = optional("LEVYRAIL_NOTION_ACCOUNT");

  try {
    const { verificationIds } = await makePage({ apiKey, baseUrl, model, notion, title, account });
    const id = `(verification ${verificationIds.join(", ")})`;
    console.log(
      real
        ? `VERIFIED: Levyrail read the page in Notion ${id}.`
        : `The mock answered VERIFIED ${id}. It read nothing, so this is no evidence.`,
    );
  } catch (e) {
    process.exitCode = 1;
    if (e instanceof LevyrailGateError) console.error(`Not done: ${e.message}.`);
    // only the error's name: a provider's message may repeat a part of a key
    else console.error(`The run stopped: ${e instanceof Error ? e.name : "unknown error"}.`);
    if (real)
      console.error("The page may exist all the same: look in Notion before you run again.");
  }
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : "unknown error");
    process.exitCode = 1;
  });
