/**
 * The Levyrail node (docs/integrations/templates.md, "The n8n node"): eleven operations of the
 * public v1 API, through @levyrail/sdk, so the retry rule is the SDK's (spec §1.8). It does not
 * approve, deny or touch the kill switch: a person decides, with their own key, in the dashboard.
 * No field sets an org, a client or an agent, and every amount is a decimal string.
 */
import {
  NodeConnectionTypes,
  type IExecuteFunctions,
  type INodeExecutionData,
  type INodeProperties,
  type INodeType,
  type INodeTypeDescription,
} from "n8n-workflow";
import { connect, runItem } from "./call.js";
import { levyrailApiTest } from "./credentialTest.js";

const on = (...operation: string[]) => ({ show: { operation } });
/** The operations on one receipt, an action's or a verification's. */
const OF_A_RECEIPT = ["getConfirmations", "getEvidencePack"];
const KEYED = ["propose", "issueExecutionToken", "reportResult", "verify"];
const choices = (...values: string[]) => values.map((v) => ({ name: v, value: v }));

const properties: INodeProperties[] = [
  {
    displayName: "Operation",
    name: "operation",
    type: "options",
    noDataExpression: true,
    // n8n leaves a default out of a saved workflow, so changing it would change what a saved one does
    default: "propose",
    options: [
      {
        name: "Verify",
        value: "verify",
        action: "Verify a write another node made",
        description:
          "Place it after any node that writes. Levyrail reads the source and answers a verdict; only VERIFIED means it happened as claimed (ADR-032).",
      },
      {
        name: "Get Verification",
        value: "getVerification",
        action: "Get a verification's state",
      },
      { name: "Propose Action", value: "propose", action: "Propose an action" },
      { name: "Get Action", value: "get", action: "Get an action's state" },
      { name: "List Actions", value: "list", action: "List actions" },
      { name: "Get Budget", value: "getBudget", action: "Get the budget" },
      { name: "Get Receipt", value: "getReceipt", action: "Get an action's receipt" },
      { name: "Issue Execution Token", value: "issueExecutionToken", action: "Issue a token" },
      { name: "Report Result", value: "reportResult", action: "Report what happened" },
      {
        name: "Get Confirmations",
        value: "getConfirmations",
        action: "Get a receipt's confirmations",
        description:
          "Which side confirmed the receipt, the agency or the client. A confirmation is a person's statement and verifies nothing.",
      },
      {
        name: "Get Evidence Pack",
        value: "getEvidencePack",
        action: "Get a receipt's evidence pack",
        description:
          "The ZIP of a receipt's proofs, as a file. Nothing in it is checked by the download. As a tool of an AI agent it gives the name and size only, not the file.",
      },
    ],
  },
  {
    displayName: "Receipt Of",
    name: "receiptOf",
    type: "options",
    default: "action",
    options: [
      { name: "An Action", value: "action" },
      { name: "A Verification", value: "verification" },
    ],
    displayOptions: on(...OF_A_RECEIPT),
  },
  {
    displayName: "Action ID",
    name: "actionId",
    type: "string",
    required: true,
    default: "",
    displayOptions: { show: { operation: OF_A_RECEIPT, receiptOf: ["action"] } },
  },
  {
    displayName: "Verification ID",
    name: "verificationId",
    type: "string",
    required: true,
    default: "",
    displayOptions: { show: { operation: OF_A_RECEIPT, receiptOf: ["verification"] } },
  },
  {
    displayName: "Action ID",
    name: "actionId",
    type: "string",
    required: true,
    default: "",
    displayOptions: on("get", "getReceipt", "issueExecutionToken", "reportResult"),
  },
  {
    displayName: "Type",
    name: "actionType",
    type: "string",
    default: "http.request",
    displayOptions: on("propose"),
  },
  {
    displayName: "Payload (JSON)",
    name: "payload",
    type: "json",
    default: "{}",
    description: "For http.request: method, url and summary (what a person approves).",
    displayOptions: on("propose"),
  },
  {
    displayName: "Estimate (Micro-Units)",
    name: "amountMicros",
    type: "string",
    required: true,
    default: "",
    description: 'Whole micro-units as text: "250000" is 0.25. Never a number.',
    displayOptions: on("propose"),
  },
  {
    displayName: "Currency",
    name: "currency",
    type: "string",
    default: "USD",
    displayOptions: on("propose"),
  },
  {
    displayName: "Expires At",
    name: "expiresAt",
    type: "string",
    required: true,
    default: "",
    description: "RFC 3339 UTC time, after now and at most 7 days away.",
    displayOptions: on("propose"),
  },
  {
    displayName: "Filters",
    name: "filters",
    type: "collection",
    default: {},
    displayOptions: on("list"),
    options: [
      {
        displayName: "Authorization Status",
        name: "authorizationStatus",
        type: "options",
        default: "PENDING",
        options: choices(
          "PENDING",
          "AUTHORIZED",
          "DENIED",
          "REJECTED",
          "EXPIRED",
          "CANCELLED",
          "INVALIDATED",
        ),
      },
      {
        displayName: "Execution Status",
        name: "executionStatus",
        type: "options",
        default: "NOT_STARTED",
        options: choices("NOT_STARTED", "QUEUED", "DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"),
      },
      {
        displayName: "Verification Status",
        name: "verificationStatus",
        type: "options",
        default: "NOT_CHECKED",
        options: choices("NOT_CHECKED", "VERIFIED", "FAILED", "UNKNOWN"),
      },
      { displayName: "Type", name: "type", type: "string", default: "" },
      {
        displayName: "Execution Mode",
        name: "executionMode",
        type: "options",
        default: "delegated",
        options: choices("delegated", "managed"),
      },
      { displayName: "Limit", name: "limit", type: "number", default: 25 },
      { displayName: "Cursor", name: "cursor", type: "string", default: "" },
    ],
  },
  {
    displayName: "Currency",
    name: "budgetCurrency",
    type: "string",
    default: "",
    description: "Leave empty for every currency of the budget.",
    displayOptions: on("getBudget"),
  },
  {
    displayName: "Token Lifetime (Seconds)",
    name: "ttlSeconds",
    type: "number",
    default: 0,
    description: "1 to 600; 0 leaves it to the API.",
    displayOptions: on("issueExecutionToken"),
  },
  {
    displayName: "Execution Token",
    name: "executionToken",
    type: "string",
    typeOptions: { password: true },
    required: true,
    default: "",
    displayOptions: on("reportResult"),
  },
  {
    displayName: "Outcome",
    name: "outcome",
    type: "options",
    default: "succeeded",
    description: "Unknown when you do not know: never redo the work.",
    options: choices("succeeded", "failed", "unknown"),
    displayOptions: on("reportResult"),
  },
  {
    displayName: "External Action ID",
    name: "externalActionId",
    type: "string",
    default: "",
    displayOptions: on("reportResult"),
  },
  {
    displayName: "Cost",
    name: "costState",
    type: "options",
    default: "reported",
    description: "Unknown when there is no provider request ID or no amount. Never invent one.",
    options: choices("reported", "unknown"),
    displayOptions: on("reportResult"),
  },
  {
    displayName: "Cost Items",
    name: "costItems",
    type: "fixedCollection",
    typeOptions: { multipleValues: true },
    default: {},
    displayOptions: { show: { operation: ["reportResult"], costState: ["reported"] } },
    options: [
      {
        displayName: "Item",
        name: "item",
        values: [
          { displayName: "Provider ID", name: "providerId", type: "string", default: "" },
          {
            displayName: "Provider Request ID",
            name: "providerRequestId",
            type: "string",
            default: "",
          },
          {
            displayName: "Amount (Micro-Units)",
            name: "amountMicros",
            type: "string",
            default: "",
            description: "Whole micro-units as text. Never a number.",
          },
        ],
      },
    ],
  },
  {
    displayName: "Verifiable Type",
    name: "verifyType",
    type: "string",
    default: "",
    required: true,
    placeholder: "notion.create_page",
    description:
      "One of notion.create_page, notion.update_page, shopify.publish_product, shopify.publish_article and shopify.refund_order: the types that can be checked today",
    displayOptions: on("verify"),
  },
  {
    displayName: "Expected (JSON)",
    name: "expected",
    type: "json",
    default: "{}",
    required: true,
    description:
      "The claimed end state, in the payload the type takes. Never echoed or stored as sent.",
    displayOptions: on("verify"),
  },
  {
    displayName: "Object ID",
    name: "objectId",
    type: "string",
    default: "",
    description:
      "The provider's id of the object, as the writing node reported it. Needed for notion.create_page and shopify.refund_order; leave it empty for the shopify.publish types.",
    displayOptions: on("verify"),
  },
  {
    displayName: "Connector Account",
    name: "account",
    type: "string",
    default: "",
    description: "Empty: the org's single account for the provider",
    displayOptions: on("verify"),
  },
  {
    displayName: "Since",
    name: "since",
    type: "string",
    default: "",
    required: true,
    placeholder: "2026-12-24T10:00:00.000Z",
    description:
      "RFC 3339 UTC with milliseconds, taken BEFORE the writing node ran (the object must not be made or changed before it): set it in a node before the write, e.g. {{ $now.toUTC().minus({ minutes: 1 }).toISO() }}, and pass it here. Never compute it in this node: Retry On Fail would then make a new verification.",
    displayOptions: on("verify"),
  },
  {
    displayName: "Tier",
    name: "tier",
    type: "options",
    default: "lite",
    options: choices("lite", "full"),
    displayOptions: on("verify"),
  },
  {
    displayName: "Wait",
    name: "wait",
    type: "options",
    default: "sync",
    options: choices("sync", "async"),
    description:
      "sync waits up to 10 seconds for the verdict; async answers at once. Read it again with Get Verification.",
    displayOptions: on("verify"),
  },
  {
    displayName: "Verification ID",
    name: "verificationId",
    type: "string",
    default: "",
    required: true,
    displayOptions: on("getVerification"),
  },
  {
    displayName: "Idempotency Key",
    name: "idempotencyKey",
    type: "string",
    default: "",
    description:
      'Empty: a key derived from the execution, run, item and request, so "Retry On Fail" sends the same one. Re-running a failed execution is a new execution: set one from a stable ID. A fixed text is shared by every item.',
    displayOptions: on(...KEYED),
  },
];

export class Levyrail implements INodeType {
  description: INodeTypeDescription = {
    displayName: "Levyrail",
    name: "levyrail",
    icon: "file:levyrail.svg",
    group: ["transform"],
    version: 1,
    subtitle: '={{$parameter["operation"]}}',
    description:
      "Propose, read and report actions, and verify writes, through Levyrail's API. Does not approve.",
    defaults: { name: "Levyrail" },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    usableAsTool: true,
    credentials: [{ name: "levyrailApi", required: true, testedBy: "levyrailApiTest" }],
    properties,
  };

  methods = { credentialTest: { levyrailApiTest } };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const conn = connect(this.getNode(), await this.getCredentials("levyrailApi"));
    const out: INodeExecutionData[] = [];
    const items = this.getInputData();
    for (let i = 0; i < items.length; i++) out.push(await runItem(this, conn, i));
    return [out];
  }
}
