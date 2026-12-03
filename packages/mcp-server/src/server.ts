/**
 * The three tools of docs/integrations/mcp-server.md over the SDK. The server adds no rule of its
 * own: each result is the API's reply as JSON text, untouched (amounts stay strings of micro-units,
 * pending figures stay as the API states them), and the SDK's retry rule applies (spec §1.8). No
 * tool takes a tenant or a key: the scope is the key's alone, and every input refuses extra fields.
 * Approving, the execution token, the result report, the kill switch, policy and usage are not here.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LevyrailError, LevyrailNetworkError, type LevyrailClient } from "@levyrail/sdk";
import { z } from "zod";

export interface ServerOptions {
  /** The key the client sends: taken out of every text the server gives back. */
  readonly apiKey: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const proposeInput = z.strictObject({
  type: z.string().describe("The action type, e.g. http.request (spec §4.1)."),
  execution_mode: z.enum(["managed", "delegated"]).optional(),
  // zod leaves an own `__proto__` key out of a record without a word: refused here, before that
  payload: z
    .preprocess(
      (v, ctx) => {
        if (typeof v === "object" && v !== null && Object.hasOwn(v, "__proto__"))
          ctx.addIssue({ code: "custom", message: "__proto__ is not a payload field" });
        return v;
      },
      z.record(z.string(), z.unknown()),
    )
    .describe("The action's payload, as the type defines."),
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

const DECISION_NOTE: Readonly<Record<string, string>> = {
  ALLOW: "ALLOW: policy allows this action. Nothing has been executed.",
  REQUIRE_APPROVAL:
    "REQUIRE_APPROVAL: a person must still decide. Do not act on it until it is approved.",
  DENY: "DENY: do not do this action.",
};
const UNKNOWN_OUTCOME =
  "The outcome is unknown: the action may have been created. Repeat the same call with the same " +
  "idempotency_key (it is safe and returns the stored action). Do not make a new proposal with a new key.";

const NO_DECISION =
  "The reply is not the expected shape: no decision known: treat as not allowed. Nothing has been executed.";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The note next to a proposal's reply: only one of the three decisions is ever named. */
function decisionNote(reply: unknown): string {
  const policy = isRecord(reply) ? reply.policy : undefined;
  const decision = isRecord(policy) ? policy.decision : undefined;
  const note =
    typeof decision === "string" && Object.hasOwn(DECISION_NOTE, decision)
      ? DECISION_NOTE[decision]
      : undefined;
  return `A proposal is not permission. ${note ?? NO_DECISION}`;
}

/**
 * The text with the key taken out, in every form an answer may write it: as it is, as a JSON
 * pointer token (`~0`, `~1`) and URL-encoded, each also JSON-escaped.
 */
export function redact(text: string, apiKey: string): string {
  const pointer = apiKey.replaceAll("~", "~0").replaceAll("/", "~1");
  const forms = new Set(
    [apiKey, pointer, encodeURIComponent(apiKey)].flatMap((f) => [
      f,
      JSON.stringify(f).slice(1, -1),
    ]),
  );
  forms.delete("");
  // the longest first, so a form inside another is not left half-done
  return [...forms]
    .sort((a, b) => b.length - a.length)
    .reduce((s, k) => s.split(k).join("[redacted]"), text);
}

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
  // a TypeError is the SDK's refusal before it sends anything (its inputs are checked here first)
  if (e instanceof TypeError)
    return {
      code: "invalid_request",
      status: null,
      retryable: false,
      outcome_unknown: false,
      attempts: 0,
      idempotency_key: idempotencyKey,
    };
  // anything else may have come after the request left: a create may have been done (hard rule 5)
  return {
    code: "unknown_error",
    status: null,
    retryable: false,
    outcome_unknown: idempotencyKey !== null,
    attempts: null,
    idempotency_key: idempotencyKey,
  };
}

export function createServer(client: LevyrailClient, options: ServerOptions): McpServer {
  const text = (t: string): Text => ({ type: "text", text: redact(t, options.apiKey) });
  /** One call: the reply as JSON text, or the failure as JSON text with `isError`. */
  async function run<T>(
    call: () => Promise<T>,
    note: (reply: unknown) => string[],
    idempotencyKey: string | null = null,
  ): Promise<ToolResult> {
    let reply: T;
    try {
      reply = await call();
    } catch (e) {
      const f = failure(e, idempotencyKey);
      const unknown = f.outcome_unknown === true && idempotencyKey !== null;
      return {
        isError: true,
        content: [JSON.stringify(f), ...(unknown ? [UNKNOWN_OUTCOME] : [])].map(text),
      };
    }
    // received: whatever its shape, it is the answer, never a failure (the action may exist)
    return {
      content: [(JSON.stringify(reply) as string | undefined) ?? "null", ...note(reply)].map(text),
    };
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
        (reply) => [decisionNote(reply)],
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
