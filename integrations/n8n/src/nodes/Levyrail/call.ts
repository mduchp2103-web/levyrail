/**
 * One item, one call, through the SDK: its retry rule (spec §1.8) is the only one. A keyed call
 * (propose, execution token, result, verify) carries one `Idempotency-Key` per item per run, or the user's,
 * and the SDK resends it with that same key and body; nothing else that changes state is ever sent.
 * A 2xx is the reply, untouched; anything else is an error with `code` and `outcome_unknown`. The
 * key is in no output and no error: the SDK never writes it, and every text is redacted again here.
 */
import { createHash } from "node:crypto";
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

/** The credentials, checked: the key or the address is refused with a message that repeats no value. */
export type Checked =
  | { readonly ok: true; readonly connection: Connection }
  | { readonly ok: false; readonly message: string };

const BAD_KEY =
  "The Levyrail API key must have the documented shape: lr_test_ or lr_live_, then letters, digits, _ and -";
const BAD_URL =
  "The Levyrail base URL must be https (or http to localhost) with no user name, query or fragment";

/** The checks of `connect`, as a value: the node throws them, the credential test reports them. */
export function checkCredentials(
  credentials: Record<string, unknown>,
  limits: { readonly timeoutMs?: number; readonly maxRetries?: number } = {},
): Checked {
  const apiKey = typeof credentials.apiKey === "string" ? credentials.apiKey : "";
  const baseUrl = typeof credentials.baseUrl === "string" ? credentials.baseUrl : "";
  if (!KEY_SHAPE.test(apiKey)) return { ok: false, message: BAD_KEY };
  try {
    const client = createClient({ apiKey, baseUrl, ...limits });
    return { ok: true, connection: { apiKey, client } };
  } catch {
    // the key is valid: only the address can be refused here
    return { ok: false, message: BAD_URL };
  }
}

/** The credentials, checked; no message repeats a value (the key, or an address with a password). */
export function connect(node: INode, credentials: Record<string, unknown>): Connection {
  const checked = checkCredentials(credentials);
  if (!checked.ok) throw new NodeOperationError(node, checked.message);
  return checked.connection;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_TEXT = /^[\x20-\x7e]{1,255}$/;
/** `POST /v1/verifications` refuses a space in the key (spec §4.20): `!` to `~` only. */
const VERIFY_KEY_TEXT = /^[\x21-\x7e]{1,255}$/;
/** `external.action_id`: the contract's `AsciiId`, 1 to 255 printable ASCII with no space. */
const ACTION_ID_TEXT = /^[\x21-\x7e]{1,255}$/;
type VerifyBody = Parameters<LevyrailClient["verify"]>[0];

/** A parameter refused before anything is sent. */
export class ParameterError extends Error {}

const text = (v: unknown, name: string): string => {
  if (typeof v !== "string") throw new ParameterError(`${name} must be text, not a ${typeof v}`);
  return v;
};
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const object = (v: unknown, name: string): Record<string, unknown> => {
  // a text that is not JSON is no object either: the one refusal below, not a throw inside `catch`
  const parsed: unknown = typeof v === "string" ? parseJson(v) : v;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new ParameterError(`${name} must be a JSON object`);
  // the SDK refuses these too, but there an error no longer says that nothing was sent
  try {
    JSON.stringify(parsed, (_key, x: unknown) => {
      if (typeof x === "number" && !Number.isFinite(x))
        throw new ParameterError(`${name} holds a number that is too large for JSON`);
      return x;
    });
  } catch (e) {
    if (e instanceof RangeError) throw new ParameterError(`${name} is nested too deeply`);
    throw e;
  }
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
  /** Set when `run` gives the bytes of a file, not JSON: the item then carries it as binary data. */
  readonly file?: {
    readonly of: { readonly kind: string; readonly id: string };
    readonly name: string;
  };
}

/** Reads the parameters of one item and makes its call; it sends nothing. */
function build(ctx: IExecuteFunctions, client: LevyrailClient, i: number): Call {
  const p = (name: string) => ctx.getNodeParameter(name, i);
  const id = () => {
    const value = text(p("actionId"), "actionId");
    if (!UUID.test(value)) throw new ParameterError("actionId must be a UUID");
    return value;
  };
  const verificationId = () => {
    const value = text(p("verificationId"), "verificationId");
    if (!UUID.test(value)) throw new ParameterError("verificationId must be a UUID");
    return value;
  };
  /** The receipt an operation is about: its kind and the id of its action or verification. */
  const receipt = () => {
    const kind = text(p("receiptOf"), "receiptOf");
    if (kind === "action") return { kind, id: id() } as const;
    if (kind === "verification") return { kind, id: verificationId() } as const;
    throw new ParameterError("receiptOf must be action or verification");
  };
  const read = (run: () => Promise<unknown>): Call => ({ run, key: null });
  const operation = text(p("operation"), "operation");
  // The user's own key, or one made from what the call IS: n8n's execution, this node, its run (a
  // loop makes a new one), the item and the request. "Retry On Fail" runs the node again in the
  // same run of the same execution, so the same item gets the same key and the API answers with
  // the stored reply instead of making a second action (hard rule 5). A different request, item,
  // run or execution is a different key. Made here so an error can name it.
  /** `seed` is what the API compares for a replay: no more (spec 4.1: not `expires_at`; 4.2: not the body). */
  const newKey = (seed: unknown, pattern = KEY_TEXT): string => {
    const given = text(p("idempotencyKey"), "idempotencyKey");
    let key = given;
    if (given === "") {
      const execution = ctx.getExecutionId();
      if (typeof execution !== "string" || execution === "")
        throw new ParameterError("n8n gave no execution id: set the Idempotency Key");
      const material = JSON.stringify([
        execution,
        ctx.getNode().id,
        ctx.evaluateExpression("{{ $runIndex }}", i),
        i,
        operation,
        seed,
      ]);
      key = `n8n-${createHash("sha256").update(material).digest("hex").slice(0, 48)}`;
    }
    if (!pattern.test(key))
      throw new ParameterError(
        pattern === KEY_TEXT
          ? "idempotencyKey must be 1 to 255 printable ASCII characters"
          : "idempotencyKey must be 1 to 255 printable ASCII characters, with no space",
      );
    return key;
  };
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
      // expires_at is left out: an expression like now + 1 day changes on every retry
      const key = newKey({ type: body.type, payload: body.payload, estimate: body.estimate });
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
          Object.hasOwn(LIST_FILTERS, k) && v !== "" ? [[LIST_FILTERS[k], v]] : [],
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
      const body = ttl === 0 ? undefined : { ttl_seconds: ttl };
      const key = newKey(actionId); // the server keeps no fingerprint of this body (spec 4.2)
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
      // a result is kept once: the same key with another body is 409 idempotency_key_mismatch, and
      // another key after one was accepted is 409 result_already_reported (spec 4.3)
      const key = newKey(actionId);
      return {
        key,
        run: () => client.actions.reportResult(actionId, body, { idempotencyKey: key }),
      };
    }
    case "verify": {
      // ADR-032 §5: placed after any node that writes. The node names itself (`external.source`),
      // and n8n's execution id is the caller's own id: stored and shown, never used to find
      // anything. The tenant is the key's (rule 2): no field here names an org or a client.
      const objectId = text(p("objectId"), "objectId");
      const account = text(p("account"), "account");
      // n8n's execution id names the caller's run, but only with a derived key: the API compares the
      // whole body on a replay, so with the user's own key (set for re-runs, which are new
      // executions) a changing `action_id` would turn the replay into 409 idempotency_key_mismatch
      const execution =
        text(p("idempotencyKey"), "idempotencyKey") === "" ? ctx.getExecutionId() : undefined;
      const body = {
        type: text(p("verifyType"), "verifyType"),
        expected: object(p("expected"), "expected"),
        ...(objectId === "" ? {} : { object: { id: objectId } }),
        ...(account === "" ? {} : { account }),
        since: text(p("since"), "since"),
        tier: text(p("tier"), "tier"),
        wait: text(p("wait"), "wait"),
        external: {
          source: "n8n",
          ...(typeof execution === "string" && ACTION_ID_TEXT.test(execution)
            ? { action_id: execution }
            : {}),
        },
      } as VerifyBody;
      // a verification is a read at the source: the same key and body is a replay that answers the
      // record's current state (spec §4.20), so "Retry On Fail" never makes a second one. `wait`
      // and `external` are not in the seed: within one execution they never change
      const key = newKey(
        {
          type: body.type,
          expected: body.expected,
          object: body.object,
          account: body.account,
          since: body.since,
          tier: body.tier,
        },
        VERIFY_KEY_TEXT,
      );
      return { key, run: () => client.verify(body, { idempotencyKey: key }) };
    }
    case "getVerification": {
      const id = verificationId();
      return read(() => client.getVerification(id));
    }
    case "getConfirmations": {
      const of = receipt();
      return read(() =>
        of.kind === "action"
          ? client.actions.confirmations(of.id)
          : client.getVerificationConfirmations(of.id),
      );
    }
    case "getEvidencePack": {
      const of = receipt();
      return {
        key: null,
        run: () =>
          of.kind === "action"
            ? client.actions.evidencePack(of.id)
            : client.getVerificationEvidencePack(of.id),
        file: { of, name: `levyrail-evidence-${of.id}.zip` },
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

/**
 * The error of a failed call: never the key, the request body or the address. A refusal keeps the
 * API's own `title`, `detail` and `remediation`, redacted with the whole item in `runItem`.
 */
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
      // the API's own words for a person (which field, what to do): never branched on, and
      // redacted whole with the rest of the item (`clean` in runItem)
      ...(e.title === undefined ? {} : { title: e.title }),
      ...(e.detail === undefined ? {} : { detail: e.detail }),
      ...(e.remediation === undefined ? {} : { remediation: e.remediation }),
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
  // refused here, before anything is sent (the ids and the key are checked in `build`)
  if (e instanceof ParameterError)
    return {
      code: "invalid_parameter",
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
    ...(e instanceof Error ? { message: e.message } : {}),
  };
}

// a server's text in an n8n message stays on one line
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

// ... and its `code` is named there only when it has the shape of one, as in the SDK
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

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
    const reply = await call.run();
    if (call.file === undefined)
      return { json: clean(reply) as IDataObject, pairedItem: { item: i } };
    // a signed file: its bytes are never changed, so nothing in it is redacted
    const { of, name } = call.file;
    const u8 = reply as Uint8Array;
    const bytes = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength); // a view, not a copy
    return {
      json: { receipt_of: of.kind, id: of.id, file_name: name, bytes: bytes.byteLength },
      binary: { data: await ctx.helpers.prepareBinaryData(bytes, name, "application/zip") },
      pairedItem: { item: i },
    };
  } catch (e) {
    const f = clean(failure(e, key)) as Record<string, unknown>;
    if (ctx.continueOnFail()) return { json: { error: f }, pairedItem: { item: i } };
    const status = typeof f.status === "number" ? ` (${String(f.status)})` : "";
    // the API's own words (which field, what is wrong), else the local error's message; redacted
    // the whole text is redacted first, then cut to one line of 200 characters: a cut or split
    // key would no longer match (C4 B1 on #2137). The base URL is the user's: any server's text.
    const said =
      e instanceof LevyrailError
        ? redact(e.detail ?? "", conn.apiKey)
            .replace(CONTROL, " ")
            .slice(0, 200)
        : f.message;
    const detail = typeof said === "string" && said !== "" ? `: ${said}` : "";
    const code = typeof f.code === "string" && CODE.test(f.code) ? f.code : "invalid_code";
    const message = `Levyrail ${code}${status}, outcome_unknown: ${String(f.outcome_unknown)}${detail}`;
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
