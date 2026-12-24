// The `connector_read` check of a verify or reconcile job (F1 spec §4a): the plan's params name
// the provider and what to read; the port reads; the provider's own judge decides. The stored
// evidence is the judge's closed set of keys plus the time of the read.
import { readAccountOf } from "./read-account.js";
import {
  type ConnectorCheckRead,
  type ConnectorPort,
  type ConnectorRead,
  type ConnectorReadRequest,
  type ReadSubject,
  CONNECTOR_CHECK,
  judgeDiscordMessage,
  judgeMailchimpCampaign,
  judgeNotionArchivedPage,
  judgeNotionCreatedPage,
  judgeNotionPage,
  judgeSearchConsoleSitemap,
  judgeShopifyContent,
  judgeShopifyRefund,
  judgeShopifyUnpublished,
  judgeSlackDeletedMessage,
  judgeSlackMessage,
  judgeStripeRefund,
  judgeTeamsMessage,
  judgeWebflowItem,
  judgeWooProduct,
  judgeWooRefund,
} from "@levyrail/connectors-verified";
import type { CheckOutcome } from "@levyrail/db";

const OPERATION = {
  stripe: "refunds_for_payment",
  shopify: "refunds_for_order",
  notion: "page",
  slack: "channel_history",
  discord: "channel_message",
  teams: "channel_message",
  mailchimp: "campaign",
  webflow: "live_item",
  search_console: "sitemap",
  woocommerce: "refunds_for_order",
} as const;
type Provider = keyof typeof OPERATION;

const providerOf = (params: unknown): Provider | null => {
  const p = typeof params === "object" && params !== null ? (params as { provider?: unknown }) : {};
  return typeof p.provider === "string" && Object.hasOwn(OPERATION, p.provider)
    ? (p.provider as Provider)
    : null;
};

/**
 * The F1c plans (a page the agent created; a product or article it published) share their
 * provider with an F1 plan and differ in shape: a Notion plan with a `parent`, a Shopify plan
 * with a `kind` (and a `handle`; an undo's plan has an `id` instead). A WooCommerce product plan has a `slug`, a refund plan an `order`
 * (docs/connectors/woocommerce.md §3). Plans are written by the adapters' `verification_plan`,
 * never by a payload.
 */
const f1c = (
  provider: Provider | null,
  params: unknown,
): "created_page" | "content" | "content_state" | "product_by_slug" | null => {
  const p = params as Record<string, unknown>;
  if (provider === "notion" && Object.hasOwn(p, "parent")) return "created_page";
  // An undo's read-back (ADR-020 §3.2, A2) names the object by `id`; a publish names a `handle`.
  // Each judge refuses the other's plan as `invalid_plan`.
  if (provider === "shopify" && Object.hasOwn(p, "kind"))
    return Object.hasOwn(p, "id") && !Object.hasOwn(p, "handle") ? "content_state" : "content";
  if (provider === "woocommerce" && Object.hasOwn(p, "slug")) return "product_by_slug";
  return null;
};

/** A Notion page plan with no parent and an empty `properties`: the read-back of an archive. */
const archivePlan = (params: unknown): boolean => {
  const p = params as Record<string, unknown>;
  const props = p.properties;
  return (
    !Object.hasOwn(p, "parent") &&
    typeof props === "object" &&
    props !== null &&
    !Array.isArray(props) &&
    Object.keys(props).length === 0
  );
};

/**
 * A Slack plan with a `ts` and no `text_sha256`: the read-back of `slack.delete_message` (ADR-020
 * §3.2), the message at that `ts`. `slack.post_message`'s plan has a text hash and no `ts`; each
 * judge refuses the other's plan as `invalid_plan`.
 */
const messageAtPlan = (params: unknown): boolean => {
  const p = params as Record<string, unknown>;
  return Object.hasOwn(p, "ts") && !Object.hasOwn(p, "text_sha256");
};

/** The request a plan's params ask for, or null when they name no provider this worker reads. */
export function connectorRequest(params: unknown, actionId: string): ConnectorReadRequest | null {
  return connectorRequestFor(params, { action_id: actionId });
}

/** The same request for any subject: an action, or a verify-only call (ADR-032 §3.4). */
export function connectorRequestFor(
  params: unknown,
  subject: ReadSubject,
): ConnectorReadRequest | null {
  const provider = providerOf(params);
  if (provider === null) return null;
  return {
    provider,
    operation:
      provider === "slack" && messageAtPlan(params)
        ? "message_at"
        : (f1c(provider, params) ?? OPERATION[provider]),
    params,
    ...subject,
  } as ConnectorReadRequest;
}

/** The provider's judge on a read (the params are checked again by the judge itself). */
export function judgeConnectorRead(
  params: unknown,
  read: ConnectorRead<unknown>,
): ConnectorCheckRead {
  const provider = providerOf(params);
  // `notion.archive_page` (ADR-020 §3.2): the same page read as `notion.update_page`, told apart by
  // its plan naming no property (`notion.update_page` names at least one); each judge refuses the
  // other's plan as `invalid_plan`.
  if (provider === "slack" && messageAtPlan(params))
    return judgeSlackDeletedMessage(params, read as Parameters<typeof judgeSlackDeletedMessage>[1]);
  if (provider === "notion" && archivePlan(params))
    return judgeNotionArchivedPage(params, read as Parameters<typeof judgeNotionArchivedPage>[1]);
  const content = f1c(provider, params);
  if (content === "created_page")
    return judgeNotionCreatedPage(params, read as Parameters<typeof judgeNotionCreatedPage>[1]);
  if (content === "content")
    return judgeShopifyContent(params, read as Parameters<typeof judgeShopifyContent>[1]);
  if (content === "content_state")
    return judgeShopifyUnpublished(params, read as Parameters<typeof judgeShopifyUnpublished>[1]);
  if (content === "product_by_slug")
    return judgeWooProduct(params, read as Parameters<typeof judgeWooProduct>[1]);
  switch (provider) {
    case "stripe":
      return judgeStripeRefund(params, read as Parameters<typeof judgeStripeRefund>[1]);
    case "shopify":
      return judgeShopifyRefund(params, read as Parameters<typeof judgeShopifyRefund>[1]);
    case "notion":
      return judgeNotionPage(params, read as Parameters<typeof judgeNotionPage>[1]);
    case "slack":
      return judgeSlackMessage(params, read as Parameters<typeof judgeSlackMessage>[1]);
    case "discord":
      return judgeDiscordMessage(params, read as Parameters<typeof judgeDiscordMessage>[1]);
    case "teams":
      return judgeTeamsMessage(params, read as Parameters<typeof judgeTeamsMessage>[1]);
    case "mailchimp":
      return judgeMailchimpCampaign(params, read as Parameters<typeof judgeMailchimpCampaign>[1]);
    case "webflow":
      return judgeWebflowItem(params, read as Parameters<typeof judgeWebflowItem>[1]);
    case "search_console":
      return judgeSearchConsoleSitemap(
        params,
        read as Parameters<typeof judgeSearchConsoleSitemap>[1],
      );
    case "woocommerce":
      return judgeWooRefund(params, read as Parameters<typeof judgeWooRefund>[1]);
    default:
      return { result: "unknown", evidence: { provider: null, verdict: "unknown", error: "invalid_plan" } }; // prettier-ignore
  }
}

export const connectorOutcome = (
  judged: ConnectorCheckRead,
  now: () => Date,
  accountId: string | null = null,
): CheckOutcome => ({
  check: CONNECTOR_CHECK,
  result: judged.result,
  evidence: { fetched_at: now().toISOString(), ...judged.evidence },
  checkedAt: now(),
  // ADR-037 §2: the account the read was made with, from the port's own records.
  ...(accountId === null ? {} : { connectorAccountId: accountId }),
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
  const accountId = readAccountOf(read);
  return connectorOutcome(judgeConnectorRead(params, read), now, accountId);
}
