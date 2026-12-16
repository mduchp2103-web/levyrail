/**
 * The six tools of docs/integrations/mcp-server.md over the SDK. What each tool does is stated once
 * in `@levyrail/sdk` (`createToolCalls`, ADR-024 §2.2); the server adds no rule of its own: each result is the API's reply as JSON text, untouched (amounts stay strings of micro-units,
 * pending figures stay as the API states them), and the SDK's retry rule applies (spec §1.8). No
 * tool takes a tenant, a key or a token: the scope is the key's alone, and every input refuses extra
 * fields. `report_result` asks for the execution token and uses it inside one call, so the token
 * never reaches the agent. Approving, the kill switch, policy and usage are not here.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createToolCalls,
  TOOL_DESCRIPTIONS,
  type LevyrailClient,
  type ToolAnswer,
} from "@levyrail/sdk";
import { toolInput } from "./tool-inputs.js";

export interface ServerOptions {
  /** The key the client sends: taken out of every text the server gives back. */
  readonly apiKey: string;
}

/** The filters of `GET /v1/actions` (spec §4.8); stated with the inputs in `@levyrail/sdk`. */
export { LIST_FILTERS } from "@levyrail/sdk";
/** Takes every written form of the secrets out of a text; stated with the tool calls. */
export { redact } from "@levyrail/sdk";

// each input is stated once in `@levyrail/sdk` (ADR-024 §2.2) and built here in zod 4
const proposeInput = toolInput("propose_action");
const budgetInput = toolInput("check_budget");
const receiptInput = toolInput("get_receipt");
const actionInput = toolInput("get_action");
const listInput = toolInput("list_actions");
const reportInput = toolInput("report_result");

type ToolResult = { content: { type: "text"; text: string }[]; isError?: true };
const result = ({ isError, texts }: ToolAnswer): ToolResult => {
  const content = texts.map((text) => ({ type: "text" as const, text }));
  return isError ? { isError: true, content } : { content };
};

export function createServer(client: LevyrailClient, options: ServerOptions): McpServer {
  const calls = createToolCalls(client, options);
  const server = new McpServer({ name: "levyrail", version: "0.1.0" });
  server.registerTool(
    "propose_action",
    {
      description: TOOL_DESCRIPTIONS.propose_action,
      inputSchema: proposeInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (input) => result(await calls.propose_action(input)),
  );
  server.registerTool(
    "check_budget",
    {
      description: TOOL_DESCRIPTIONS.check_budget,
      inputSchema: budgetInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (input) => result(await calls.check_budget(input)),
  );
  server.registerTool(
    "get_receipt",
    {
      description: TOOL_DESCRIPTIONS.get_receipt,
      inputSchema: receiptInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (input) => result(await calls.get_receipt(input)),
  );
  server.registerTool(
    "get_action",
    {
      description: TOOL_DESCRIPTIONS.get_action,
      inputSchema: actionInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (input) => result(await calls.get_action(input)),
  );
  server.registerTool(
    "list_actions",
    {
      description: TOOL_DESCRIPTIONS.list_actions,
      inputSchema: listInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (input) => result(await calls.list_actions(input)),
  );
  server.registerTool(
    "report_result",
    {
      description: TOOL_DESCRIPTIONS.report_result,
      inputSchema: reportInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (input) => result(await calls.report_result(input)),
  );
  return server;
}
