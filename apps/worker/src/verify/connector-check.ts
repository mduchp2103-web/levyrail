// The `connector_read` check of a verify or reconcile job (F1 spec §4a): the plan's params name
// the provider and what to read; the port reads; the provider's own judge decides. The stored
// evidence is the judge's closed set of keys plus the time of the read.
import {
  type ConnectorCheckRead,
  type ConnectorPort,
  type ConnectorRead,
  type ConnectorReadRequest,
  CONNECTOR_CHECK,
  judgeNotionPage,
  judgeSearchConsoleSitemap,
  judgeShopifyRefund,
  judgeSlackMessage,
  judgeStripeRefund,
  judgeWebflowItem,
} from "@levyrail/connectors-verified";
import type { CheckOutcome } from "@levyrail/db";

const OPERATION = {
  stripe: "refunds_for_payment",
  shopify: "refunds_for_order",
  notion: "page",
  slack: "channel_history",
  webflow: "live_item",
  search_console: "sitemap",
} as const;
type Provider = keyof typeof OPERATION;

const providerOf = (params: unknown): Provider | null => {
  const p = typeof params === "object" && params !== null ? (params as { provider?: unknown }) : {};
  return typeof p.provider === "string" && Object.hasOwn(OPERATION, p.provider)
    ? (p.provider as Provider)
    : null;
};

/** The request a plan's params ask for, or null when they name no provider this worker reads. */
export function connectorRequest(params: unknown, actionId: string): ConnectorReadRequest | null {
  const provider = providerOf(params);
  if (provider === null) return null;
  return {
    provider,
    operation: OPERATION[provider],
    params,
    action_id: actionId,
  } as ConnectorReadRequest;
}

/** The provider's judge on a read (the params are checked again by the judge itself). */
export function judgeConnectorRead(
  params: unknown,
  read: ConnectorRead<unknown>,
): ConnectorCheckRead {
  switch (providerOf(params)) {
    case "stripe":
      return judgeStripeRefund(params, read as Parameters<typeof judgeStripeRefund>[1]);
    case "shopify":
      return judgeShopifyRefund(params, read as Parameters<typeof judgeShopifyRefund>[1]);
    case "notion":
      return judgeNotionPage(params, read as Parameters<typeof judgeNotionPage>[1]);
    case "slack":
      return judgeSlackMessage(params, read as Parameters<typeof judgeSlackMessage>[1]);
    case "webflow":
      return judgeWebflowItem(params, read as Parameters<typeof judgeWebflowItem>[1]);
    case "search_console":
      return judgeSearchConsoleSitemap(
        params,
        read as Parameters<typeof judgeSearchConsoleSitemap>[1],
      );
    default:
      return { result: "unknown", evidence: { provider: null, verdict: "unknown", error: "invalid_plan" } }; // prettier-ignore
  }
}

export const connectorOutcome = (judged: ConnectorCheckRead, now: () => Date): CheckOutcome => ({
  check: CONNECTOR_CHECK,
  result: judged.result,
  evidence: { fetched_at: now().toISOString(), ...judged.evidence },
  checkedAt: now(),
});

/** One `connector_read` check: read through the port, judge, shape for storing. */
export async function checkConnector(
  params: unknown,
  actionId: string,
  port: ConnectorPort,
  now: () => Date,
): Promise<CheckOutcome> {
  const req = connectorRequest(params, actionId);
  if (req === null) return connectorOutcome(judgeConnectorRead(params, { result: "unavailable", code: "read_failed" }), now); // prettier-ignore
  const read = await (port as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(req);
  return connectorOutcome(judgeConnectorRead(params, read), now);
}
