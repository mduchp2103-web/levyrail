/**
 * The inputs of the ten agent tools, stated once as data (ADR-024 §2.2): the MCP server
 * (`@levyrail/mcp-server`, zod 4) and the AgentKit action provider (`@levyrail/agentkit`, zod 3)
 * each build their schemas from this module, so the two cannot drift. No zod here: a builder per
 * zod major turns each spec into a schema with the `z` it is given, and a test checks that both
 * accept and refuse the same inputs. Money is never a number: an amount is a decimal string of
 * micro-units (rule 1). No input names a tenant, a key or a token: the scope is the key's alone.
 */

/** A check a builder runs on the parsed value of an object: the messages of its issues. */
export type ToolInputCheck = (value: Readonly<Record<string, unknown>>) => readonly string[];

interface Common {
  readonly description?: string;
  readonly optional?: true;
}
export type ToolInputField =
  | (Common & { readonly type: "string"; readonly pattern?: RegExp })
  | (Common & { readonly type: "enum"; readonly values: readonly [string, ...string[]] })
  | (Common & { readonly type: "int"; readonly min: number; readonly max: number })
  /** A JSON object of any fields, whose own `__proto__` key is refused before parsing. */
  | (Common & { readonly type: "payload" })
  | (Common & ToolInputObject)
  | (Common & {
      readonly type: "array";
      readonly items: ToolInputObject;
      readonly max: number;
    });
/** An object that refuses every field it does not name. */
export interface ToolInputObject {
  readonly type: "object";
  readonly fields: Readonly<Record<string, ToolInputField>>;
  readonly check?: ToolInputCheck;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Whole micro-units (1e-6) as a canonical decimal string. */
export const AMOUNT_MICROS = /^(0|[1-9][0-9]{0,29})$/;
/** The largest amount of one cost item the API takes (spec §4.2). */
export const MAX_REQUEST_MICROS = 9223372036854775807n;
const CURRENCY = /^[A-Z]{3}$/;
const AMOUNT_TEXT = "Whole micro-units (1e-6) as a decimal string, never a number.";

const actionId: ToolInputField = {
  type: "string",
  pattern: UUID,
  description: "The action_id propose_action returned.",
};

/** The filters of `GET /v1/actions` (spec §4.8), as `apps/api/openapi.json` lists them. */
export const LIST_FILTERS = {
  authorization_status: [
    "PENDING",
    "AUTHORIZED",
    "DENIED",
    "REJECTED",
    "EXPIRED",
    "CANCELLED",
    "INVALIDATED",
  ],
  execution_status: ["NOT_STARTED", "QUEUED", "DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"],
  verification_status: ["NOT_CHECKED", "VERIFIED", "FAILED", "UNKNOWN"],
  execution_mode: ["managed", "delegated"],
} as const;

/** `items` go with `state` `reported` and only with it; each amount fits the API's bound. */
const costCheck: ToolInputCheck = (c) => {
  const issues: string[] = [];
  const items = c.items as readonly { amount_micros: string }[] | undefined;
  if ((c.state === "reported") !== (items !== undefined))
    issues.push("items go with state reported, and only with it");
  for (const i of items ?? [])
    if (AMOUNT_MICROS.test(i.amount_micros) && BigInt(i.amount_micros) > MAX_REQUEST_MICROS)
      issues.push("amount_micros is at most 9223372036854775807");
  return issues;
};

/** `get_confirmations` reads one receipt: an action's or a verification's. */
const oneReceipt: ToolInputCheck = (v) =>
  (v.action_id === undefined) === (v.verification_id === undefined)
    ? ["give action_id or verification_id, and only one of them"]
    : [];

/**
 * One line of the caller's own words: no control character, line break, U+2028 or U+2029, tab or
 * DEL. Its length, counted after NFC, and the rest of the API's text rule (spec §1.5) are the
 * API's to check: a pattern would count UTF-16 units here and code points in Python.
 */
// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const ONE_LINE = /^[^\x00-\x1F\x7F\u2028\u2029]+$/;

/** The ten tools' inputs, by tool name, each an object that refuses fields it does not name. */
export const TOOL_INPUTS = {
  propose_action: {
    type: "object",
    fields: {
      type: { type: "string", description: "The action type, e.g. http.request (spec §4.1)." },
      execution_mode: {
        type: "enum",
        values: ["managed", "delegated"],
        optional: true,
        description:
          "Leave it out: the default, delegated, means that you do the work yourself. " +
          "managed is refused to customer keys.",
      },
      // held to the API's adapter by test/tool-inputs-http-request.test.ts (spec §4.11)
      payload: {
        type: "payload",
        description:
          "The action's payload, as its type defines. For http.request, you make the request " +
          "yourself and Levyrail never sends it. An http.request payload has these required " +
          "fields: `method` (GET, HEAD, POST, PUT, PATCH, DELETE), `url` (https with no query " +
          "string, fragment, user name or password) and `summary` (1 to 500 characters, not " +
          "blank, shown to the person who approves). It may also have `body_sha256` (64 " +
          "lower-case hex, the SHA-256 of the body you will send) and `verification`, an " +
          'object of `check` ("http_check"), `url` (the public https address Levyrail reads, ' +
          "without signing in, to check the result: a DNS name, and the same rules as for " +
          "the first address) and `expect`, an object of `status` (200 to 299) and, if wanted, " +
          "`body_contains` (1 to 256 characters) and `body_sha256`. An http.request payload " +
          "takes no other field: never put a header, a body or a key in it. Without " +
          "`verification` its result stays self-reported. The result can be verified only by a " +
          "check whose `url` has exactly the host name of the action's `url` (www.example.com is " +
          "not example.com) and whose `expect` has `body_contains` (text that is there only after " +
          "the action) or `body_sha256` (of the page Levyrail reads, not of the body you send); " +
          "any other check is accepted but never run.",
      },
      estimate: {
        type: "object",
        fields: {
          amount_micros: { type: "string", pattern: AMOUNT_MICROS, description: AMOUNT_TEXT },
          currency: { type: "string", pattern: CURRENCY },
        },
        description: "What the action is expected to cost.",
      },
      expires_at: { type: "string", description: "RFC 3339 date-time, at most 7 days ahead." },
      idempotency_key: {
        type: "string",
        pattern: /^[\x20-\x7E]{1,255}$/,
        optional: true,
        description:
          "Give it only to repeat a call whose outcome was unknown, with the key that error reported.",
      },
    },
  },
  check_budget: {
    type: "object",
    fields: { currency: { type: "string", pattern: CURRENCY, optional: true } },
  },
  get_receipt: { type: "object", fields: { action_id: actionId } },
  get_action: { type: "object", fields: { action_id: actionId } },
  list_actions: {
    type: "object",
    fields: {
      // `authorization_status` of the API: no tool field may name auth (a tenant, a key, a token)
      approval_status: {
        type: "enum",
        values: LIST_FILTERS.authorization_status,
        optional: true,
        description:
          "Only actions with this authorization status (the API's authorization_status).",
      },
      execution_status: { type: "enum", values: LIST_FILTERS.execution_status, optional: true },
      verification_status: {
        type: "enum",
        values: LIST_FILTERS.verification_status,
        optional: true,
      },
      execution_mode: { type: "enum", values: LIST_FILTERS.execution_mode, optional: true },
      type: {
        type: "string",
        pattern: /^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$/,
        optional: true,
        description: "Only actions of this type, e.g. http.request.",
      },
      limit: {
        type: "int",
        min: 1,
        max: 100,
        optional: true,
        description: "At most this many (default 25).",
      },
      cursor: {
        type: "string",
        pattern: /^[A-Za-z0-9_-]{1,512}$/,
        optional: true,
        description: "The next_cursor of the previous page, to read the next one.",
      },
    },
  },
  report_result: {
    type: "object",
    fields: {
      action_id: actionId,
      outcome: {
        type: "enum",
        values: ["succeeded", "failed", "unknown"],
        description: "What happened. Use unknown when you cannot tell: never guess.",
      },
      external_action_id: {
        type: "string",
        pattern: /^[\x21-\x7E]{1,255}$/,
        optional: true,
        description:
          "The id the other system gave the thing you did (1 to 255 printable characters).",
      },
      cost: {
        type: "object",
        fields: {
          state: { type: "enum", values: ["unknown", "reported"] },
          items: {
            type: "array",
            items: {
              type: "object",
              fields: {
                provider_id: { type: "string", pattern: /^[a-z0-9][a-z0-9._-]{0,62}$/ },
                provider_request_id: { type: "string", pattern: /^[\x21-\x7E]{1,255}$/ },
                amount_micros: { type: "string", pattern: AMOUNT_MICROS, description: AMOUNT_TEXT },
              },
            },
            max: 50,
            optional: true,
            description: "One item per request to a provider; only with state reported.",
          },
        },
        check: costCheck,
        optional: true,
        description:
          "What the work cost. Leave it out when you do not know: it is then recorded unknown.",
      },
    },
  },
  undo_action: {
    type: "object",
    fields: {
      action_id: { ...actionId, description: "The action_id of the action to reverse." },
      summary: {
        type: "string",
        pattern: ONE_LINE,
        optional: true,
        description:
          "Why, in your own words, on one line (1 to 500 characters): shown to the person who decides.",
      },
      idempotency_key: {
        type: "string",
        pattern: /^[\x20-\x7E]{1,255}$/,
        optional: true,
        description:
          "Give it only to repeat a call whose outcome was unknown, with the key that error reported.",
      },
    },
  },
  // held to the API's own adapters by test/tool-inputs-verify-expected.test.ts
  verify: {
    type: "object",
    fields: {
      type: {
        type: "string",
        pattern: /^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$/,
        description:
          "The action type of the write you made. These can be checked: " +
          "notion.create_page, notion.update_page, shopify.publish_product, shopify.publish_article, shopify.refund_order.",
      },
      expected: {
        type: "payload",
        description:
          "What the write should have left at the source: exactly the fields of the example for its type, with your values. " +
          'For notion.create_page: {"parent":{"page_id":"<uuid>"},"title":"Launch notes"} ("database_id" when the parent is a database; ids in lower case with dashes). ' +
          'For notion.update_page: {"page_id":"<uuid>","properties":{"Status":"Done"}}, only the text, select, date, checkbox or whole-number properties you changed, as text (a date as Notion returns its start), true or false, or a number; other kinds cannot be compared. ' +
          'For shopify.publish_product: {"shop":"<shop>.myshopify.com","handle":"blue-mug","title":"Blue mug"}, for a product you published after `since`: an edit of one already live cannot be confirmed. ' +
          'For shopify.publish_article: {"shop":"<shop>.myshopify.com","blog_id":"123","handle":"blue-mugs","title":"Blue mugs"}, the same way. ' +
          'For shopify.refund_order: {"shop":"<shop>.myshopify.com","order_id":"123","amount":{"amount_micros":"50000000","currency":"USD"},"reason":"damaged"} (50.00 USD).',
      },
      object_id: {
        type: "string",
        pattern: /^[\x21-\x7E]{1,255}$/,
        optional: true,
        description:
          "The id your write tool returned. Required for notion.create_page (the page's id) and shopify.refund_order " +
          "(the refund's id, digits only). Leave it out for shopify.publish_product and shopify.publish_article: they are found by handle. For notion.update_page it may only repeat page_id.",
      },
      since: {
        type: "string",
        pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
        description:
          "The time just before you made the write: RFC 3339 UTC with three fraction digits, at most 7 days back.",
      },
      account: {
        type: "string",
        pattern: UUID,
        optional: true,
        description: "The connector account to read with, when the organisation has more than one.",
      },
      idempotency_key: {
        type: "string",
        pattern: /^[\x20-\x7E]{1,255}$/,
        optional: true,
        description:
          "Give it only to repeat a call whose outcome was unknown, with the key that error reported.",
      },
    },
  },
  get_verification: {
    type: "object",
    fields: {
      verification_id: {
        type: "string",
        pattern: UUID,
        description: "The verification id verify returned.",
      },
    },
  },
  get_confirmations: {
    type: "object",
    fields: {
      action_id: {
        ...actionId,
        optional: true,
        description: "The action whose receipt it is. Give this or verification_id, not both.",
      },
      verification_id: {
        type: "string",
        pattern: UUID,
        optional: true,
        description: "The verification whose receipt it is. Give this or action_id, not both.",
      },
    },
    check: oneReceipt,
  },
} as const satisfies Record<string, ToolInputObject>;

/**
 * The data is shared by two packages that build their schemas from it, so a consumer must not be
 * able to change it: `as const` is a compile-time promise only. Every object and array is frozen,
 * at every depth, once, when the module loads. A regular expression and a function are left as
 * they are (a pattern has no `g` or `y` flag, so it keeps no state).
 */
function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || value instanceof RegExp) return;
  for (const v of Object.values(value)) deepFreeze(v);
  Object.freeze(value);
}
deepFreeze(LIST_FILTERS);
deepFreeze(TOOL_INPUTS);

export type ToolName = keyof typeof TOOL_INPUTS;

/** The parsed value of a field, as a builder's schema gives it. */
export type ToolFieldValue<F> = F extends { readonly type: "string" }
  ? string
  : F extends { readonly type: "enum"; readonly values: readonly (infer V)[] }
    ? V
    : F extends { readonly type: "int" }
      ? number
      : F extends { readonly type: "payload" }
        ? Record<string, unknown>
        : F extends { readonly type: "object"; readonly fields: infer Fs }
          ? ToolObjectValue<Fs>
          : F extends { readonly type: "array"; readonly items: { readonly fields: infer Fs } }
            ? ToolObjectValue<Fs>[]
            : never;
type Flat<T> = { [K in keyof T]: T[K] };
/** The parsed value of an object's fields: an `optional` field may be absent. */
export type ToolObjectValue<Fs> = Flat<
  {
    -readonly [
      K in keyof Fs as Fs[K] extends { readonly optional: true } ? never : K
    ]: ToolFieldValue<Fs[K]>;
  } & {
    -readonly [
      K in keyof Fs as Fs[K] extends { readonly optional: true } ? K : never
    ]?: ToolFieldValue<Fs[K]>;
  }
>;
/** The parsed input of a tool. */
export type ToolInput<N extends ToolName> = ToolFieldValue<(typeof TOOL_INPUTS)[N]>;
