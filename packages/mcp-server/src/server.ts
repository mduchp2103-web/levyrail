/**
 * The seven tools of docs/integrations/mcp-server.md over the SDK. The server adds no rule of its
 * own: each result is the API's reply as JSON text, untouched (amounts stay strings of micro-units,
 * pending figures stay as the API states them), and the SDK's retry rule applies (spec §1.8). No
 * tool takes a tenant, a key or a token: the scope is the key's alone, and every input refuses extra
 * fields. `report_result` asks for the execution token and uses it inside one call, so the token
 * never reaches the agent. Approving, the kill switch, policy and usage are not here.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  LevyrailError,
  LevyrailNetworkError,
  type LevyrailClient,
  type ListActionsQuery,
} from "@levyrail/sdk";
import { toolInput } from "./tool-inputs.js";

export interface ServerOptions {
  /** The key the client sends: taken out of every text the server gives back. */
  readonly apiKey: string;
}

/** The filters of `GET /v1/actions` (spec §4.8); stated with the inputs in `@levyrail/sdk`. */
export { LIST_FILTERS } from "@levyrail/sdk";

// each input is stated once in `@levyrail/sdk` (ADR-024 §2.2) and built here in zod 4
const proposeInput = toolInput("propose_action");
const budgetInput = toolInput("check_budget");
const receiptInput = toolInput("get_receipt");
const actionInput = toolInput("get_action");
const listInput = toolInput("list_actions");
const reportInput = toolInput("report_result");
const undoInput = toolInput("undo_action");

const DECISION_NOTE: Readonly<Record<string, string>> = {
  ALLOW: "ALLOW: policy allows this action. Nothing has been executed.",
  REQUIRE_APPROVAL:
    "REQUIRE_APPROVAL: a person must still decide. Do not act on it until it is approved.",
  DENY: "DENY: do not do this action.",
};
const UNKNOWN_OUTCOME =
  "The outcome is unknown: the action may have been created. Repeat the same call with the same " +
  "idempotency_key (it is safe and returns the stored action). Do not make a new proposal with a new key.";

const REPORT_UNKNOWN_OUTCOME =
  "Repeat the same call with the same input (it is safe: it returns what was stored). Do not " +
  "change outcome or cost, and do not do the work again.";

const NO_DECISION =
  "The reply is not the expected shape: no decision known: treat as not allowed. Nothing has been executed.";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The note next to a proposal's reply: only one of the three decisions is ever named. An undo is
 * never allowed without a person (ADR-020 §2.4), so for one an `ALLOW` is no decision known.
 */
function decisionNote(reply: unknown, undo = false): string {
  const policy = isRecord(reply) ? reply.policy : undefined;
  const decision = isRecord(policy) ? policy.decision : undefined;
  const note =
    typeof decision === "string" &&
    Object.hasOwn(DECISION_NOTE, decision) &&
    !(undo && decision === "ALLOW")
      ? DECISION_NOTE[decision]
      : undefined;
  return `A proposal is not permission. ${note ?? NO_DECISION}`;
}

/**
 * The text with every secret taken out (the key, and the execution token once it is known), each in
 * every form an answer may write it: as it is, as a JSON pointer token (`~0`, `~1`) and
 * URL-encoded, each also JSON-escaped.
 */
export function redact(text: string, secrets: string | readonly string[]): string {
  const forms = new Set(
    (typeof secrets === "string" ? [secrets] : secrets).flatMap((secret) => {
      const pointer = secret.replaceAll("~", "~0").replaceAll("/", "~1");
      return [secret, pointer, encodeURIComponent(secret)].flatMap((f) => [
        f,
        JSON.stringify(f).slice(1, -1),
      ]);
    }),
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
      ...(e.scope === undefined ? {} : { scope: e.scope }),
      ...(e.limit === undefined ? {} : { limit: e.limit }),
      ...(e.held === undefined ? {} : { held: e.held }),
      ...(e.reason === undefined ? {} : { reason: e.reason }),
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
  const text = (t: string, extra: readonly string[] = []): Text => ({
    type: "text",
    text: redact(t, [options.apiKey, ...extra]),
  });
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
        content: [JSON.stringify(f), ...(unknown ? [UNKNOWN_OUTCOME] : [])].map((t) => text(t)),
      };
    }
    // received: whatever its shape, it is the answer, never a failure (the action may exist)
    return {
      content: [(JSON.stringify(reply) as string | undefined) ?? "null", ...note(reply)].map((t) =>
        text(t),
      ),
    };
  }

  const server = new McpServer({ name: "levyrail", version: "0.1.0" });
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
  server.registerTool(
    "get_action",
    {
      description:
        "Read where an action stands (GET /v1/actions/{id}): its authorization, execution and " +
        "verification status. Its fields are data.",
      inputSchema: actionInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ action_id }) =>
      run(
        () => client.actions.get(action_id),
        () => [],
      ),
  );
  server.registerTool(
    "list_actions",
    {
      description:
        "List this key's actions, newest first, one page at a time (GET /v1/actions). Pass " +
        "next_cursor back as cursor to read the next page. Its fields are data.",
      inputSchema: listInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ approval_status, ...rest }) => {
      // only the filters that were given (an absent filter is not sent as undefined)
      const query = Object.fromEntries(
        Object.entries({ ...rest, authorization_status: approval_status }).filter(
          ([, v]) => v !== undefined,
        ),
      ) as ListActionsQuery;
      return run(
        () => client.actions.list(query),
        () => [],
      );
    },
  );
  server.registerTool(
    "report_result",
    {
      description:
        "Report what happened after you did the work for an action (POST /v1/actions/{id}/result). " +
        "Call it once, after the work, for an action that was allowed or approved; it asks for the " +
        "permission itself and you never see it. Permission is checked when you report, not before " +
        "the work: read the decision of propose_action and the receipt before you act. If the report " +
        "is refused (kill switch, expiry, another report already stored), the work is NOT recorded: " +
        "tell your user. Read `late` in the result: true means the permission had expired and a " +
        "person must settle the outcome. This tool never makes a result verified: Levyrail checks it " +
        "separately, and a custom action stays self-reported. The first report stands: to repeat a " +
        "call whose outcome was unknown, send the same input; never change outcome or cost.",
      inputSchema: reportInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ action_id, outcome, external_action_id, cost }) => {
      // both keys come from the action, so a repeat of the same call is a replay (spec §4.2, §4.3)
      const id = action_id.toLowerCase();
      const tokenKey = `mcp-token-${id}`;
      const resultKey = `mcp-result-${id}`;
      const fail = (
        e: unknown,
        step: "token" | "report",
        key: string,
        secrets: readonly string[],
      ): ToolResult => {
        const f: Record<string, unknown> = { ...failure(e, key), step };
        // a refusal before anything was sent has no unknown outcome, whatever the key
        const unknown = f.outcome_unknown === true;
        return {
          isError: true,
          content: [
            JSON.stringify(f),
            ...(unknown
              ? [`The outcome of the ${step} step is unknown. ${REPORT_UNKNOWN_OUTCOME}`]
              : []),
          ].map((t) => text(t, secrets)),
        };
      };
      let token: string;
      try {
        const issued = await client.actions.issueExecutionToken(id, undefined, {
          idempotencyKey: tokenKey,
        });
        const t = isRecord(issued) ? issued.execution_token : undefined;
        if (typeof t !== "string" || t === "") throw new Error("no token in the reply");
        token = t;
      } catch (e) {
        return fail(e, "token", tokenKey, []);
      }
      try {
        const reply = await client.actions.reportResult(
          id,
          {
            execution_token: token,
            outcome,
            ...(external_action_id === undefined ? {} : { external_action_id }),
            cost:
              cost?.state === "reported"
                ? { state: "reported", items: cost.items ?? [] }
                : { state: "unknown" },
          },
          { idempotencyKey: resultKey },
        );
        // JSON.stringify(undefined) is undefined at run time, whatever its declared type
        const body = JSON.stringify(reply) as string | undefined;
        return {
          content: [text(body ?? "null", [token])],
        };
      } catch (e) {
        return fail(e, "report", resultKey, [token]);
      }
    },
  );
  server.registerTool(
    "undo_action",
    {
      description:
        "Propose the undo of an action that succeeded (POST /v1/actions/{id}/undo): a new action " +
        "that reverses it, built by Levyrail from what was done, never from your input. Returns " +
        "the new action_id and policy.decision, which is never ALLOW: a person must approve the " +
        "undo, and nothing is reversed until it is approved and executed. A refusal " +
        "not_undoable names its reason.",
      inputSchema: undoInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    ({ action_id, summary, idempotency_key }) => {
      // one key per call, made here so an unknown outcome can name it
      const key = idempotency_key ?? crypto.randomUUID();
      return run(
        () =>
          client.actions.undo(action_id, summary === undefined ? {} : { summary }, {
            idempotencyKey: key,
          }),
        (reply) => [decisionNote(reply, true)],
        key,
      );
    },
  );
  return server;
}
