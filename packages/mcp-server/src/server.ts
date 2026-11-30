import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { LevyrailError, LevyrailNetworkError, type LevyrailClient } from "@levyrail/sdk";
import { z } from "zod";

/** The part of the SDK the three tools use. */
export interface ToolClient {
  readonly actions: Pick<LevyrailClient["actions"], "propose" | "receipt">;
  readonly budget: LevyrailClient["budget"];
}

// Every input is strict: a field a tool does not have, above all a tenant or a principal, is a
// refusal the agent can read, not something dropped without a word (spec §1.4, CLAUDE.md rule 2).
const Currency = z.string().regex(/^[A-Z]{3}$/);
/** Money is a canonical string of micro-units, never a number (CLAUDE.md rule 1). */
const Micros = z.string().regex(/^(0|[1-9][0-9]*)$/);

const ProposeInput = z.strictObject({
  type: z.string().describe("The kind of action, `<domain>.<verb>`, e.g. `http.request`."),
  payload: z
    .record(z.string(), z.unknown())
    .describe("Exactly what you are about to do: the request, the post, the transfer."),
  estimate: z
    .strictObject({
      amount_micros: Micros.describe(
        'What it may cost, in millionths of the currency, as a string: "250000" is 0.25.',
      ),
      currency: Currency.describe("Three capital letters, e.g. USD."),
    })
    .describe("The most this action may cost. Never a number."),
  expires_at: z.string().describe("RFC 3339 time after which the proposal lapses."),
  idempotency_key: z
    .string()
    .regex(/^[\x20-\x7E]{1,255}$/)
    .optional()
    .describe(
      "Send the same key to propose the same thing once, even if you repeat the call. If an " +
        "answer says outcome_unknown, repeat the call with exactly the same arguments and the " +
        "idempotency_key it gave: never a new key.",
    ),
});

const BudgetInput = z.strictObject({
  currency: Currency.optional().describe("Three capital letters; the budget in that currency."),
});

const ReceiptInput = z.strictObject({
  action_id: z.uuid().describe("The `action_id` that `propose_action` returned."),
});

const text = (value: unknown, isError = false): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  ...(isError ? { isError: true } : {}),
});

const keyOf = (key: string | undefined) => (key === undefined ? {} : { idempotency_key: key });

/**
 * What an agent may read of a failure: the problem's code and advice, never a message or the API
 * key. When the outcome is unknown the call may have been done: the answer then carries the
 * `idempotency_key` of the call, which the agent sends again with the same arguments to get what
 * the server already made (it is the agent's own key for this call, not a secret).
 */
const describeFailure = (e: unknown): Record<string, unknown> => {
  if (e instanceof LevyrailError)
    return {
      code: e.code,
      status: e.status,
      retryable: e.retryable,
      ...(e.title === undefined ? {} : { title: e.title }),
      ...(e.detail === undefined ? {} : { detail: e.detail }),
      ...(e.remediation === undefined ? {} : { remediation: e.remediation }),
      ...(e.errors === undefined ? {} : { errors: e.errors }),
      ...(e.retryAfterSeconds === undefined ? {} : { retry_after_seconds: e.retryAfterSeconds }),
      ...(e.outcomeUnknown ? { outcome_unknown: true, ...keyOf(e.idempotencyKey) } : {}),
    };
  if (e instanceof LevyrailNetworkError)
    return {
      code: "network_error",
      outcome_unknown: e.outcomeUnknown,
      timed_out: e.timedOut,
      // only a call that changes state has a key, and such a call that got no answer is unknown
      ...keyOf(e.idempotencyKey),
    };
  return { code: "internal_error" };
};

async function run(call: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return text(await call());
  } catch (e) {
    return text({ error: describeFailure(e) }, true);
  }
}

/** An MCP server with the three tools of LEV-016, acting as whoever owns the SDK client's key. */
export function createLevyrailServer(client: ToolClient): McpServer {
  const server = new McpServer({ name: "levyrail", version: "0.0.0" });

  server.registerTool(
    "propose_action",
    {
      title: "Propose an action",
      description:
        "Ask Levyrail whether an action may run, before you do it. Nothing is executed: the answer " +
        "is the policy decision (ALLOW, REQUIRE_APPROVAL or DENY) and an action id. Act only on " +
        "ALLOW, or once a person has approved a REQUIRE_APPROVAL; on DENY do not act. A person " +
        "approves, never you: no tool here can approve, cancel or decide. If the answer is an error " +
        "with outcome_unknown, the proposal may exist: repeat the call with the same arguments " +
        "and the idempotency_key it gave, never a new key.",
      inputSchema: ProposeInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ idempotency_key, ...proposal }) =>
      run(() =>
        client.actions.propose(
          proposal,
          idempotency_key === undefined ? undefined : { idempotencyKey: idempotency_key },
        ),
      ),
  );

  server.registerTool(
    "check_budget",
    {
      title: "Check the budget",
      description:
        "Read the budget you are acting under: limit, spent, held and available, each in millionths " +
        "of the currency as a string, and whether it is blocked. An amount that is not known yet " +
        "is pending, never 0.",
      inputSchema: BudgetInput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ currency }) => run(() => client.budget.get(currency === undefined ? {} : { currency })),
  );

  server.registerTool(
    "get_receipt",
    {
      title: "Get a receipt",
      description:
        "Read the receipt of an action: the policy decision, who approved it, what ran, whether an " +
        "independent check confirmed it (`verified`) or only you said so (`self_reported`), and " +
        "what it cost. Use it to settle an outcome you are not sure of; do not repeat the action.",
      inputSchema: ReceiptInput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ action_id }) => run(() => client.actions.receipt(action_id)),
  );

  return server;
}
