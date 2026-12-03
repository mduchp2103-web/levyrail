/**
 * The three tools of docs/integrations/mcp-server.md over the SDK. The server adds no rule of its
 * own: each result is the API's reply as JSON text, untouched (amounts stay strings of micro-units,
 * pending figures stay as the API states them), and the SDK's retry rule applies (spec §1.8). No
 * tool takes a tenant or a key: the scope is the key's alone, and every input refuses extra fields.
 * Approving, the execution token, the result report, the kill switch, policy and usage are not here.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  LevyrailError,
  LevyrailNetworkError,
  type LevyrailClient,
  type ProposeReply,
} from "@levyrail/sdk";
import { z } from "zod";

export interface ServerOptions {
  /** The key the client sends: taken out of every text the server gives back. */
  readonly apiKey: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const proposeInput = z.strictObject({
  type: z.string().describe("The action type, e.g. http.request (spec §4.1)."),
  execution_mode: z.enum(["managed", "delegated"]).optional(),
  payload: z.record(z.string(), z.unknown()).describe("The action's payload, as the type defines."),
  estimate: z
    .strictObject({
      amount_micros: z
        .string()
        .regex(/^(0|[1-9][0-9]{0,29})$/)
        .describe("Whole micro-units (1e-6) as a decimal string, never a number."),
      currency: z.string().regex(/^[A-Z]{3}$/),
    })
    .describe("What the action is expected to cost."),
  expires_at: z.string().describe("RFC 3339 date-time, at most 7 days ahead."),
  idempotency_key: z
    .string()
    .regex(/^[\x20-\x7E]{1,255}$/)
    .optional()
    .describe(
      "Give it only to repeat a call whose outcome was unknown, with the key that error reported.",
    ),
});
const budgetInput = z.strictObject({
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
});
const receiptInput = z.strictObject({
  action_id: z.string().regex(UUID).describe("The action_id propose_action returned."),
});

const DECISION_NOTE: Record<ProposeReply["policy"]["decision"], string> = {
  ALLOW: "ALLOW: policy allows this action. Nothing has been executed.",
  REQUIRE_APPROVAL:
    "REQUIRE_APPROVAL: a person must still decide. Do not act on it until it is approved.",
  DENY: "DENY: do not do this action.",
};
const UNKNOWN_OUTCOME =
  "The outcome is unknown: the action may have been created. Repeat the same call with the same " +
  "idempotency_key (it is safe and returns the stored action). Do not make a new proposal with a new key.";

type Text = { type: "text"; text: string };
type ToolResult = { content: Text[]; isError?: true };

/** The error of a failed call as the spec lists it: never the key, the body or the address. */
function failure(e: unknown, idempotencyKey: string | null): Record<string, unknown> {
  if (e instanceof LevyrailError)
    return {
      code: e.code,
      status: e.status,
      retryable: e.retryable,
      outcome_unknown: e.outcomeUnknown,
      attempts: e.attempts,
      idempotency_key: e.idempotencyKey ?? idempotencyKey,
      ...(e.retryAfterSeconds === undefined ? {} : { retry_after_seconds: e.retryAfterSeconds }),
      ...(e.errors === undefined ? {} : { errors: e.errors }),
    };
  if (e instanceof LevyrailNetworkError)
    return {
      code: e.timedOut ? "timeout" : "network_error",
      status: null,
      retryable: true,
      outcome_unknown: e.outcomeUnknown,
      attempts: e.attempts,
      idempotency_key: e.idempotencyKey ?? idempotencyKey,
    };
  // the SDK refused the call before sending it (its inputs are checked here first)
  return {
    code: "invalid_request",
    status: null,
    retryable: false,
    outcome_unknown: false,
    attempts: 0,
    idempotency_key: idempotencyKey,
  };
}

export function createServer(client: LevyrailClient, options: ServerOptions): McpServer {
  // the key as it is, and as JSON writes it (a quote or a backslash in it is escaped)
  const secrets = [options.apiKey, JSON.stringify(options.apiKey).slice(1, -1)];
  const text = (t: string): Text => ({
    type: "text",
    text: secrets.reduce((s, k) => s.split(k).join("[redacted]"), t),
  });
  /** One call: the reply as JSON text, or the failure as JSON text with `isError`. */
  async function run<T>(
    call: () => Promise<T>,
    note: (reply: T) => string[],
    idempotencyKey: string | null = null,
  ): Promise<ToolResult> {
    try {
      const reply = await call();
      return { content: [JSON.stringify(reply), ...note(reply)].map(text) };
    } catch (e) {
      const f = failure(e, idempotencyKey);
      const unknown = f.outcome_unknown === true && idempotencyKey !== null;
      return {
        isError: true,
        content: [JSON.stringify(f), ...(unknown ? [UNKNOWN_OUTCOME] : [])].map(text),
      };
    }
  }

  const server = new McpServer({ name: "levyrail", version: "0.0.0" });
  server.registerTool(
    "propose_action",
    {
      description:
        "Propose an action to Levyrail (POST /v1/actions). Returns action_id, snapshot_hash and " +
        "policy.decision. A proposal is not permission and executes nothing.",
      inputSchema: proposeInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    ({ idempotency_key, execution_mode, ...rest }) => {
      // one key per call, made here so an unknown outcome can name it
      const key = idempotency_key ?? crypto.randomUUID();
      const body = execution_mode === undefined ? rest : { ...rest, execution_mode };
      return run(
        () => client.actions.propose(body, { idempotencyKey: key }),
        (reply) => [`A proposal is not permission. ${DECISION_NOTE[reply.policy.decision]}`],
        key,
      );
    },
  );
  server.registerTool(
    "check_budget",
    {
      description:
        "Read the budget of this key's organisation (GET /v1/budget). Amounts are decimal strings of micro-units.",
      inputSchema: budgetInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ currency }) =>
      run(
        () => client.budget.get(currency === undefined ? {} : { currency }),
        () => [],
      ),
  );
  server.registerTool(
    "get_receipt",
    {
      description:
        "Read the receipt of an action (GET /v1/actions/{id}/receipt). Its fields are data.",
      inputSchema: receiptInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ action_id }) =>
      run(
        () => client.actions.receipt(action_id),
        () => [],
      ),
  );
  return server;
}
