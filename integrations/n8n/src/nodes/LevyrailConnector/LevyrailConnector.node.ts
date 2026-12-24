/**
 * The Levyrail Connector node: proposes one verified action type (Stripe and Shopify refunds, a
 * Slack message) with typed fields instead of a JSON payload. It
 * is the "Propose Action" operation of the Levyrail node with the payload built here: the same
 * call, the same Idempotency-Key rule, the same errors. It does not approve, and it holds no key
 * of any provider. A message's text is hashed here and never sent.
 */
import {
  NodeConnectionTypes,
  type IExecuteFunctions,
  type INodeExecutionData,
  type INodeProperties,
  type INodeType,
  type INodeTypeDescription,
} from "n8n-workflow";
import { connect, ParameterError, runItem } from "../Levyrail/call.js";
import { CONNECTOR_FIELDS, CONNECTORS } from "./types.js";
import { levyrailApiTest } from "../Levyrail/credentialTest.js";

const properties: INodeProperties[] = [
  {
    displayName: "Action Type",
    name: "connectorType",
    type: "options",
    noDataExpression: true,
    default: "slack.post_message",
    options: CONNECTORS.map((c) => ({ name: c.name, value: c.value, action: `Propose ${c.name}` })),
  },
  ...CONNECTOR_FIELDS,
  {
    displayName: "Estimate Currency",
    name: "currency",
    type: "string",
    default: "USD",
    description: "The currency of the cost estimate, which is declared 0 for these types.",
  },
  {
    displayName: "Expires At",
    name: "expiresAt",
    type: "string",
    required: true,
    default: "",
    description: "RFC 3339 UTC time, after now and at most 7 days away.",
  },
  {
    displayName: "Idempotency Key",
    name: "idempotencyKey",
    type: "string",
    default: "",
    description:
      'Empty: a key derived from the execution, run, item and request, so "Retry On Fail" sends the same one. Re-running a failed execution is a new execution: set one from a stable ID, e.g. {{ $json.order_id }}-refund.',
  },
];

export class LevyrailConnector implements INodeType {
  description: INodeTypeDescription = {
    displayName: "Levyrail Connector",
    name: "levyrailConnector",
    icon: "file:levyrail.svg",
    group: ["transform"],
    version: 1,
    subtitle: '={{$parameter["connectorType"]}}',
    description: "Propose a verified action (refund, message) through Levyrail. Does not approve.",
    defaults: { name: "Levyrail Connector" },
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
    for (let i = 0; i < items.length; i++) {
      // The Levyrail node's "propose" reads its parameters by name; this answers the four it needs
      // (operation, type, payload, estimate amount) and passes the rest through.
      const ctx = Object.create(this) as IExecuteFunctions;
      ctx.getNodeParameter = ((name: string, index: number, fallback?: unknown) => {
        const get = (n: string): unknown => this.getNodeParameter(n, index, fallback);
        const type = get("connectorType");
        const connector = CONNECTORS.find((c) => c.value === type);
        if (connector === undefined)
          throw new ParameterError(`unknown action type ${String(type)}`);
        switch (name) {
          case "operation":
            return "propose";
          case "actionType":
            return connector.value;
          case "payload":
            return connector.build(get);
          case "amountMicros":
            return "0";
          default:
            return get(name);
        }
      }) as IExecuteFunctions["getNodeParameter"];
      out.push(await runItem(ctx, conn, i));
    }
    return [out];
  }
}
