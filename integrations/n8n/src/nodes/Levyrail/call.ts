/**
 * One item, one call, through the SDK: its retry rule (spec §1.8) is the only one. A keyed call
 * (propose, execution token, result) carries one `Idempotency-Key` per item per run, or the user's,
 * and the SDK resends it with that same key and body; nothing else that changes state is ever sent.
 * A 2xx is the reply, untouched; anything else is an error with `code` and `outcome_unknown`. The
 * key is in no output and no error: the SDK never writes it, and every text is redacted again here.
 */
import { randomUUID } from "node:crypto";
import {
  NodeApiError,
  NodeOperationError,
  type IDataObject,
  type IExecuteFunctions,
  type INode,
  type INodeExecutionData,
  type JsonObject,
} from "n8n-workflow";
import {
  createClient,
  LevyrailError,
  LevyrailNetworkError,
  type LevyrailClient,
  type ListActionsQuery,
  type ProposeBody,
} from "@levyrail/sdk";

export interface Connection {
  readonly client: LevyrailClient;
  readonly apiKey: string;
}
type ResultBody = Parameters<LevyrailClient["actions"]["reportResult"]>[1];

/** The documented shape (spec §1.2): it also keeps the redaction from matching ordinary text. */
const KEY_SHAPE = /^lr_(test|live)_[A-Za-z0-9_-]+$/;

/** The credentials, checked; no message repeats a value (the key, or an address with a password). */
export function connect(node: INode, credentials: Record<string, unknown>): Connection {
  const apiKey = typeof credentials.apiKey === "string" ? credentials.apiKey : "";
  const baseUrl = typeof credentials.baseUrl === "string" ? credentials.baseUrl : "";
  if (!KEY_SHAPE.test(apiKey))
    throw new NodeOperationError(
      node,
      "The Levyrail API key must have the documented shape: lr_test_ or lr_live_, then letters, digits, _ and -",
    );
  try {
    return { apiKey, client: createClient({ apiKey, baseUrl }) };
  } catch {
    // the key is valid: only the address can be refused here
    throw new NodeOperationError(
      node,
      "The Levyrail base URL must be https (or http to localhost) with no user name, query or fragment",
    );
  }
}

/** A parameter refused before anything is sent. */
class ParameterError extends Error {}

const text = (v: unknown, name: string): string => {
  if (typeof v !== "string") throw new ParameterError(`${name} must be text, not a ${typeof v}`);
  return v;
};
const object = (v: unknown, name: string): Record<string, unknown> => {
  let parsed: unknown = v;
  if (typeof v === "string")
    try {
      parsed = JSON.parse(v);
    } catch {
      throw new ParameterError(`${name} must be a JSON object`);
    }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new ParameterError(`${name} must be a JSON object`);
  return parsed as Record<string, unknown>;
};
const LIST_FILTERS: Record<string, string> = {
  authorizationStatus: "authorization_status",
  executionStatus: "execution_status",
  verificationStatus: "verification_status",
  type: "type",
  executionMode: "execution_mode",
  limit: "limit",
  cursor: "cursor",
};

interface Call {
  readonly run: () => Promise<unknown>;
  readonly key: string | null;
}

/** Reads the parameters of one item and makes its call; it sends nothing. */
function build(ctx: IExecuteFunctions, client: LevyrailClient, i: number): Call {
  const p = (name: string) => ctx.getNodeParameter(name, i);
  const id = () => text(p("actionId"), "actionId");
  const read = (run: () => Promise<unknown>): Call => ({ run, key: null });
  // one key per item per run, made here so an error can name it; or the user's own
  const newKey = () => text(p("idempotencyKey"), "idempotencyKey") || randomUUID();
  const operation = text(p("operation"), "operation");
  switch (operation) {
    case "propose": {
      const body = {
        type: text(p("actionType"), "actionType"),
        payload: object(p("payload"), "payload"),
        estimate: {
          amount_micros: text(p("amountMicros"), "amountMicros"),
          currency: text(p("currency"), "currency"),
        },
        expires_at: text(p("expiresAt"), "expiresAt"),
      } as ProposeBody;
      const key = newKey();
      return { key, run: () => client.actions.propose(body, { idempotencyKey: key }) };
    }
    case "get": {
      const actionId = id();
      return read(() => client.actions.get(actionId));
    }
    case "getReceipt": {
      const actionId = id();
      return read(() => client.actions.receipt(actionId));
    }
    case "list": {
      const filters = object(p("filters"), "filters");
      const query = Object.fromEntries(
        Object.entries(filters).flatMap(([k, v]) =>
          LIST_FILTERS[k] === undefined || v === "" ? [] : [[LIST_FILTERS[k], v]],
        ),
      ) as ListActionsQuery;
      return read(() => client.actions.list(query));
    }
    case "getBudget": {
      const currency = text(p("budgetCurrency"), "budgetCurrency");
      return read(() => client.budget.get(currency === "" ? {} : { currency }));
    }
    case "issueExecutionToken": {
      const actionId = id();
      const ttl = p("ttlSeconds");
      if (typeof ttl !== "number") throw new ParameterError("ttlSeconds must be a number");
      const key = newKey();
      const body = ttl === 0 ? undefined : { ttl_seconds: ttl };
      return {
        key,
        run: () => client.actions.issueExecutionToken(actionId, body, { idempotencyKey: key }),
      };
    }
    case "reportResult": {
      const actionId = id();
      const external = text(p("externalActionId"), "externalActionId");
      const items = (object(p("costItems"), "costItems").item ?? []) as Record<string, unknown>[];
      const cost =
        text(p("costState"), "costState") === "unknown"
          ? { state: "unknown" }
          : {
              state: "reported",
              items: items.map((c) => ({
                provider_id: text(c.providerId, "providerId"),
                provider_request_id: text(c.providerRequestId, "providerRequestId"),
                amount_micros: text(c.amountMicros, "amountMicros"),
              })),
            };
      const body = {
        execution_token: text(p("executionToken"), "executionToken"),
        outcome: text(p("outcome"), "outcome"),
        ...(external === "" ? {} : { external_action_id: external }),
        cost,
      } as ResultBody;
      const key = newKey();
      return {
        key,
        run: () => client.actions.reportResult(actionId, body, { idempotencyKey: key }),
      };
    }
    default:
      throw new ParameterError(`unknown operation ${operation}`);
  }
}

/**
 * The text with the key taken out, in every form an answer may write it: as it is, as a JSON
 * pointer token (`~0`, `~1`) and URL-encoded, each also JSON-escaped (as packages/mcp-server does).
 */
export function redact(value: string, apiKey: string): string {
  const pointer = apiKey.replaceAll("~", "~0").replaceAll("/", "~1");
  const forms = new Set(
    [apiKey, pointer, encodeURIComponent(apiKey)].flatMap((f) => [
      f,
      JSON.stringify(f).slice(1, -1),
    ]),
  );
  return [...forms]
    .sort((a, b) => b.length - a.length)
    .reduce((s, k) => s.split(k).join("[redacted]"), value);
}

/** The error of a failed call: never the key, the body or the address. */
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
  // refused here, or by the SDK before it sends anything (a TypeError: an id that is not a UUID)
  if (e instanceof ParameterError || e instanceof TypeError)
    return {
      code: e instanceof ParameterError ? "invalid_parameter" : "invalid_request",
      status: null,
      retryable: false,
      outcome_unknown: false,
      attempts: 0,
      idempotency_key: idempotencyKey,
      message: e.message,
    };
  // anything else may have come after the request left: a keyed call may have been done (rule 5)
  return {
    code: "unknown_error",
    status: null,
    retryable: false,
    outcome_unknown: idempotencyKey !== null,
    attempts: null,
    idempotency_key: idempotencyKey,
  };
}

/** One item: the reply as the API gave it, or the failure (as output, or thrown). */
export async function runItem(
  ctx: IExecuteFunctions,
  conn: Connection,
  i: number,
): Promise<INodeExecutionData> {
  const clean = (v: unknown): unknown => {
    const json = JSON.stringify(v);
    const safe = redact(json, conn.apiKey);
    return safe === json ? v : JSON.parse(safe);
  };
  let key: string | null = null;
  try {
    const call = build(ctx, conn.client, i);
    key = call.key;
    return { json: clean(await call.run()) as IDataObject, pairedItem: { item: i } };
  } catch (e) {
    const f = clean(failure(e, key)) as Record<string, unknown>;
    if (ctx.continueOnFail()) return { json: { error: f }, pairedItem: { item: i } };
    const status = typeof f.status === "number" ? ` (${String(f.status)})` : "";
    const detail = typeof f.message === "string" ? `: ${f.message}` : "";
    const message = `Levyrail ${String(f.code)}${status}, outcome_unknown: ${String(f.outcome_unknown)}${detail}`;
    const description =
      f.outcome_unknown === true && key !== null
        ? `The call may have been done. Run it again with the idempotency key ${key}, never with a new key. ${JSON.stringify(f)}`
        : JSON.stringify(f);
    const options = { message, description, itemIndex: i };
    if (e instanceof LevyrailError)
      throw new NodeApiError(ctx.getNode(), f as JsonObject, {
        ...options,
        httpCode: String(e.status),
      });
    throw new NodeOperationError(ctx.getNode(), message, options);
  }
}
