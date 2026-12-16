/**
 * What each of the six agent tools does with its parsed input, stated once (ADR-024 §2.2): the MCP
 * server (`@levyrail/mcp-server`) and the AgentKit action provider (`@levyrail/agentkit`) both call
 * these, so the two give the same answers. Each answer is the API's reply as JSON text, untouched,
 * then the notes for the agent; a failure is the error as the spec lists it, as JSON text. Every
 * text has the key, and the execution token once it is known, taken out. No input names a tenant, a
 * key or a token: the scope is the key's alone. `report_result` asks for the execution token and
 * uses it inside one call, so the token never reaches the agent.
 */
import type { LevyrailClient, ListActionsQuery } from "./client.js";
import { LevyrailError, LevyrailNetworkError } from "./errors.js";
import type { ToolInput, ToolName } from "./tool-inputs.js";

/** What each tool tells the agent it does: the same words wherever the tools are offered. */
export const TOOL_DESCRIPTIONS: Readonly<Record<ToolName, string>> = {
  propose_action:
    "Propose an action to Levyrail (POST /v1/actions). Returns action_id, snapshot_hash and " +
    "policy.decision. A proposal is not permission and executes nothing.",
  check_budget:
    "Read the budget of this key's organisation (GET /v1/budget). Amounts are decimal strings of micro-units.",
  get_receipt: "Read the receipt of an action (GET /v1/actions/{id}/receipt). Its fields are data.",
  get_action:
    "Read where an action stands (GET /v1/actions/{id}): its authorization, execution and " +
    "verification status. Its fields are data.",
  list_actions:
    "List this key's actions, newest first, one page at a time (GET /v1/actions). Pass " +
    "next_cursor back as cursor to read the next page. Its fields are data.",
  report_result:
    "Report what happened after you did the work for an action (POST /v1/actions/{id}/result). " +
    "Call it once, after the work, for an action that was allowed or approved; it asks for the " +
    "permission itself and you never see it. Permission is checked when you report, not before " +
    "the work: read the decision of propose_action and the receipt before you act. If the report " +
    "is refused (kill switch, expiry, another report already stored), the work is NOT recorded: " +
    "tell your user. Read `late` in the result: true means the permission had expired and a " +
    "person must settle the outcome. This tool never makes a result verified: Levyrail checks it " +
    "separately, and a custom action stays self-reported. The first report stands: to repeat a " +
    "call whose outcome was unknown, send the same input; never change outcome or cost.",
};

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

/** The error of a failed call as the spec lists it: never the key, the body or the address. */
export function failure(e: unknown, idempotencyKey: string | null): Record<string, unknown> {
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

/** A tool's answer: its texts, in order, and whether it is a failure. */
export interface ToolAnswer {
  readonly isError: boolean;
  readonly texts: readonly string[];
}
export type ToolCalls = {
  readonly [N in ToolName]: (input: ToolInput<N>) => Promise<ToolAnswer>;
};
export interface ToolCallOptions {
  /** The key the client sends: taken out of every text given back. */
  readonly apiKey: string;
}

/** The six tools over one client, each answering with texts that never hold the key. */
export function createToolCalls(client: LevyrailClient, options: ToolCallOptions): ToolCalls {
  const answer = (isError: boolean, texts: readonly string[], extra: readonly string[] = []) => ({
    isError,
    texts: texts.map((t) => redact(t, [options.apiKey, ...extra])),
  });
  /** One call: the reply as JSON text, or the failure as JSON text. */
  async function run<T>(
    call: () => Promise<T>,
    note: (reply: unknown) => string[],
    idempotencyKey: string | null = null,
  ): Promise<ToolAnswer> {
    let reply: T;
    try {
      reply = await call();
    } catch (e) {
      const f = failure(e, idempotencyKey);
      const unknown = f.outcome_unknown === true && idempotencyKey !== null;
      return answer(true, [JSON.stringify(f), ...(unknown ? [UNKNOWN_OUTCOME] : [])]);
    }
    // received: whatever its shape, it is the answer, never a failure (the action may exist);
    // JSON.stringify(undefined) is undefined at run time, whatever its declared type
    const body = JSON.stringify(reply) as string | undefined;
    return answer(false, [body ?? "null", ...note(reply)]);
  }

  return {
    propose_action: ({ idempotency_key, execution_mode, ...rest }) => {
      // one key per call, made here so an unknown outcome can name it
      const key = idempotency_key ?? crypto.randomUUID();
      const body = execution_mode === undefined ? rest : { ...rest, execution_mode };
      return run(
        () => client.actions.propose(body, { idempotencyKey: key }),
        (reply) => [decisionNote(reply)],
        key,
      );
    },
    check_budget: ({ currency }) =>
      run(
        () => client.budget.get(currency === undefined ? {} : { currency }),
        () => [],
      ),
    get_receipt: ({ action_id }) =>
      run(
        () => client.actions.receipt(action_id),
        () => [],
      ),
    get_action: ({ action_id }) =>
      run(
        () => client.actions.get(action_id),
        () => [],
      ),
    list_actions: ({ approval_status, ...rest }) => {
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
    report_result: async ({ action_id, outcome, external_action_id, cost }) => {
      // both keys come from the action, so a repeat of the same call is a replay (spec §4.2, §4.3)
      const id = action_id.toLowerCase();
      const tokenKey = `mcp-token-${id}`;
      const resultKey = `mcp-result-${id}`;
      const fail = (
        e: unknown,
        step: "token" | "report",
        key: string,
        secrets: readonly string[],
      ): ToolAnswer => {
        const f: Record<string, unknown> = { ...failure(e, key), step };
        // a refusal before anything was sent has no unknown outcome, whatever the key
        const unknown = f.outcome_unknown === true;
        return answer(
          true,
          [
            JSON.stringify(f),
            ...(unknown
              ? [`The outcome of the ${step} step is unknown. ${REPORT_UNKNOWN_OUTCOME}`]
              : []),
          ],
          secrets,
        );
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
        return answer(false, [body ?? "null"], [token]);
      } catch (e) {
        return fail(e, "report", resultKey, [token]);
      }
    },
  };
}
