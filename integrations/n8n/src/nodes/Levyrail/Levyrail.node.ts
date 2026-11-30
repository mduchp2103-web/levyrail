import type { NodeDescription, NodeOption, NodeProperty, Routing } from "../../n8n-types";

/**
 * Levyrail for n8n: an agent workflow asks before it acts. Declarative: every operation is one
 * request of the public API (docs/api-spec-v1.md), nothing is computed here.
 *
 * What is deliberately **not** here: approving or rejecting an action, resolving an unknown
 * outcome, policy, kill switch, keys. Those are for people. A workflow that could approve its own
 * action would make the control meaningless.
 */

/**
 * Inside a URL expression (`=/v1/actions/${ACTION_ID}`): an id is a UUID, 36 characters of hex and
 * hyphens, or the fixed word `not-a-uuid` (the API then answers 404). Encoding is not enough: `..`
 * survives it, and an HTTP client collapses it, so `/v1/actions/..` would reach `/v1/`.
 */
const ACTION_ID =
  '{{ /^[0-9a-f-]+$/i.test($parameter["actionId"]) && $parameter["actionId"].length === 36 ? $parameter["actionId"] : "not-a-uuid" }}';
/**
 * The same key on every attempt of one node run, so n8n's own retry of a failed node cannot create
 * a second action; a different one for each item and each node. RFC 9651 string: in quotes.
 * (In a manual test run the execution id is the same every time: the second run then replays the
 * first answer, or says `idempotency_key_mismatch` if the input changed. Set a key yourself to
 * change that.)
 */
const IDEMPOTENCY_KEY =
  "={{ '\"' + String($parameter[\"idempotencyKey\"] || ($execution.id + ':' + $nodeId + ':' + $itemIndex)).replace(/[\\\\\"]/g, '\\\\$&') + '\"' }}";

const create = (url: string): Routing => ({
  request: { method: "POST", url, headers: { "Idempotency-Key": IDEMPOTENCY_KEY } },
});

const ACTION_OPERATIONS: readonly NodeOption[] = [
  {
    name: "Propose",
    value: "propose",
    action: "Propose an action",
    description: "Ask whether an action may run. Nothing is executed",
    routing: create("/v1/actions"),
  },
  {
    name: "Get",
    value: "get",
    action: "Get an action",
    description: "Read the status of an action",
    routing: { request: { method: "GET", url: `=/v1/actions/${ACTION_ID}` } },
  },
  {
    name: "Get Many",
    value: "getMany",
    action: "List actions",
    description: "List the actions of this key, newest first",
    routing: { request: { method: "GET", url: "/v1/actions" } },
  },
  {
    name: "Get Receipt",
    value: "getReceipt",
    action: "Get the receipt of an action",
    description: "Read the receipt: decision, approval, execution, verification and cost",
    routing: { request: { method: "GET", url: `=/v1/actions/${ACTION_ID}/receipt` } },
  },
  {
    name: "Request Execution Token",
    value: "issueExecutionToken",
    action: "Ask for permission to execute",
    description: "Only an authorised action gets a token, and only once",
    routing: create(`=/v1/actions/${ACTION_ID}/execution-token`),
  },
  {
    name: "Report Result",
    value: "reportResult",
    action: "Report what happened",
    description: "Say whether the action succeeded, failed or is unknown, with the cost",
    routing: create(`=/v1/actions/${ACTION_ID}/result`),
  },
  {
    name: "Cancel",
    value: "cancel",
    action: "Cancel an action",
    description: "Withdraw an action that has not run. Never retried by itself",
    routing: { request: { method: "POST", url: `=/v1/actions/${ACTION_ID}/cancel` } },
  },
];

const BUDGET_OPERATIONS: readonly NodeOption[] = [
  {
    name: "Check",
    value: "get",
    action: "Check the budget",
    description: "Limit, spent, held and available; an unknown amount is pending, never 0",
    routing: { request: { method: "GET", url: "/v1/budget" } },
  },
];

const show = (resource: string, ...operation: string[]) => ({
  show: { resource: [resource], ...(operation.length === 0 ? {} : { operation }) },
});

const properties: readonly NodeProperty[] = [
  {
    displayName: "Resource",
    name: "resource",
    type: "options",
    noDataExpression: true,
    default: "action",
    options: [
      { name: "Action", value: "action" },
      { name: "Budget", value: "budget" },
    ],
  },
  {
    displayName: "Operation",
    name: "operation",
    type: "options",
    noDataExpression: true,
    default: "propose",
    displayOptions: show("action"),
    options: ACTION_OPERATIONS,
  },
  {
    displayName: "Operation",
    name: "operation",
    type: "options",
    noDataExpression: true,
    default: "get",
    displayOptions: show("budget"),
    options: BUDGET_OPERATIONS,
  },

  // Propose
  {
    displayName: "Type",
    name: "type",
    type: "string",
    required: true,
    default: "http.request",
    description: "The kind of action, `<domain>.<verb>`",
    displayOptions: show("action", "propose"),
    routing: { send: { type: "body", property: "type" } },
  },
  {
    displayName: "Payload (JSON)",
    name: "payload",
    type: "json",
    required: true,
    default:
      '{\n  "method": "POST",\n  "url": "https://api.example.com/v1/orders",\n  "summary": "Create an order"\n}',
    description: "Exactly what the workflow is about to do",
    displayOptions: show("action", "propose"),
    routing: { send: { type: "body", property: "payload", value: "={{ JSON.parse($value) }}" } },
  },
  {
    displayName: "Estimate (Micro-Units)",
    name: "estimateAmountMicros",
    type: "string",
    required: true,
    default: "250000",
    description:
      "The most it may cost, in millionths of the currency, as a string of digits: 250000 is 0.25. Never a decimal number",
    displayOptions: show("action", "propose"),
    routing: { send: { type: "body", property: "estimate.amount_micros" } },
  },
  {
    displayName: "Currency",
    name: "currency",
    type: "string",
    required: true,
    default: "USD",
    description: "Three capital letters",
    displayOptions: show("action", "propose"),
    routing: { send: { type: "body", property: "estimate.currency" } },
  },
  {
    displayName: "Expires At",
    name: "expiresAt",
    type: "string",
    required: true,
    default: "={{ $now.plus({ days: 1 }).toUTC().toISO() }}",
    description: "RFC 3339, after now and at most 7 days away; the proposal lapses then",
    displayOptions: show("action", "propose"),
    routing: { send: { type: "body", property: "expires_at" } },
  },

  // An action
  {
    displayName: "Action ID",
    name: "actionId",
    type: "string",
    required: true,
    default: "",
    description: "The `action_id` that Propose returned",
    displayOptions: show(
      "action",
      "get",
      "getReceipt",
      "issueExecutionToken",
      "reportResult",
      "cancel",
    ),
  },

  // Report result
  {
    displayName: "Execution Token",
    name: "executionToken",
    type: "string",
    typeOptions: { password: true },
    required: true,
    default: "",
    description: "The token that Request Execution Token returned. Keep it out of logs",
    displayOptions: show("action", "reportResult"),
    routing: { send: { type: "body", property: "execution_token" } },
  },
  {
    displayName: "Outcome",
    name: "outcome",
    type: "options",
    required: true,
    default: "succeeded",
    description:
      "`failed` means it was not applied. If you do not know, say `unknown` and do not repeat it",
    displayOptions: show("action", "reportResult"),
    options: [
      { name: "Succeeded", value: "succeeded" },
      { name: "Failed", value: "failed" },
      { name: "Unknown", value: "unknown" },
    ],
    routing: { send: { type: "body", property: "outcome" } },
  },
  {
    displayName: "Cost (JSON)",
    name: "cost",
    type: "json",
    required: true,
    default: '{ "state": "unknown" }',
    description:
      'What it cost: { "state": "unknown" }, or { "state": "reported", "items": [{ "provider_id", "provider_request_id", "amount_micros" }] }. Amounts are strings',
    displayOptions: show("action", "reportResult"),
    routing: { send: { type: "body", property: "cost", value: "={{ JSON.parse($value) }}" } },
  },

  // Cancel
  {
    displayName: "Reason",
    name: "reason",
    type: "string",
    default: "",
    description: "Why it is withdrawn (optional)",
    displayOptions: show("action", "cancel"),
    routing: { send: { type: "body", property: "reason", value: "={{ $value || undefined }}" } },
  },

  // Get Many
  {
    displayName: "Authorization Status",
    name: "authorizationStatus",
    type: "string",
    default: "",
    description: "Only actions in this authorization status, e.g. PENDING (optional)",
    displayOptions: show("action", "getMany"),
    routing: {
      send: {
        type: "query",
        property: "authorization_status",
        value: "={{ $value || undefined }}",
      },
    },
  },
  {
    displayName: "Limit",
    name: "limit",
    type: "string",
    default: "25",
    description: "1 to 100 actions in one answer",
    displayOptions: show("action", "getMany"),
    routing: { send: { type: "query", property: "limit" } },
  },

  // Budget
  {
    displayName: "Currency",
    name: "budgetCurrency",
    type: "string",
    default: "",
    description:
      "Three capital letters; needed only when the organisation has more than one budget (optional)",
    displayOptions: show("budget", "get"),
    routing: { send: { type: "query", property: "currency", value: "={{ $value || undefined }}" } },
  },

  // The one idempotency override
  {
    displayName: "Idempotency Key",
    name: "idempotencyKey",
    type: "string",
    default: "",
    description:
      "Optional. The same key sends the same request once, however often it runs. Left empty, one is made from the execution, the node and the item",
    displayOptions: show("action", "propose", "issueExecutionToken", "reportResult"),
  },
];

export class Levyrail {
  description: NodeDescription = {
    displayName: "Levyrail",
    name: "levyrail",
    icon: "file:levyrail.svg",
    group: ["transform"],
    version: 1,
    subtitle: '={{ $parameter["operation"] + ": " + $parameter["resource"] }}',
    description:
      "Ask before an agent acts: propose an action, get permission, report the result, read the receipt",
    defaults: { name: "Levyrail" },
    inputs: ["main"],
    outputs: ["main"],
    credentials: [{ name: "levyrailApi", required: true }],
    requestDefaults: {
      baseURL: "={{ $credentials.baseUrl }}",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
    },
    properties,
  };
}
