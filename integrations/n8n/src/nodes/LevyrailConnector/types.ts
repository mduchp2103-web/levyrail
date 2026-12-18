/**
 * The verified action types this node proposes, with the fields of each payload. A payload is built
 * here and nowhere else: a message type carries the SHA-256 of its text, never the text (the
 * adapters of packages/connectors-verified refuse a text). The test runs every payload built here
 * through the adapter of its type, so a field list that drifts from the contract turns red.
 */
import { createHash } from "node:crypto";
import type { INodeProperties } from "n8n-workflow";
import { ParameterError } from "../Levyrail/call.js";

export type Params = (name: string) => unknown;

/** SHA-256 of the UTF-8 bytes of the text, no normalisation (docs/connectors/*: the rule of every message type). */
export const sha256 = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

const str = (get: Params, name: string): string => {
  const v = get(name);
  if (typeof v !== "string") throw new ParameterError(`${name} must be text, not a ${typeof v}`);
  return v;
};
const required = (get: Params, name: string): string => {
  const v = str(get, name);
  if (v.trim() === "") throw new ParameterError(`${name} is required`);
  return v;
};
/** The text that is posted: never empty (an empty text has no verification), and never sent. */
const textHash = (get: Params): string => sha256(required(get, "text"));
const withAccount = (get: Params, out: Record<string, unknown>): Record<string, unknown> => {
  const a = str(get, "account");
  return a === "" ? out : { ...out, account: a };
};
const amount = (get: Params) => ({
  amount_micros: required(get, "refundAmountMicros"),
  currency: required(get, "refundCurrency"),
});

interface Connector {
  readonly value: string;
  readonly name: string;
  readonly build: (get: Params) => Record<string, unknown>;
}

export const CONNECTORS: readonly Connector[] = [
  {
    value: "stripe.refund",
    name: "Stripe: Refund",
    build: (g) => {
      const kind = required(g, "paymentKind");
      if (kind !== "payment_intent" && kind !== "charge")
        throw new ParameterError("paymentKind must be payment_intent or charge");
      return withAccount(g, {
        [kind]: required(g, "paymentId"),
        amount: amount(g),
        reason: required(g, "stripeReason"),
      });
    },
  },
  {
    value: "shopify.refund_order",
    name: "Shopify: Refund Order",
    build: (g) =>
      withAccount(g, {
        shop: required(g, "shop"),
        order_id: required(g, "orderId"),
        amount: amount(g),
        reason: required(g, "reason"),
      }),
  },
  {
    value: "slack.post_message",
    name: "Slack: Post Message",
    build: (g) =>
      withAccount(g, {
        channel: required(g, "channel"),
        text_sha256: textHash(g),
        summary: required(g, "summary"),
      }),
  },
  {
    value: "discord.post_message",
    name: "Discord: Post Message",
    build: (g) =>
      withAccount(g, {
        guild_id: required(g, "guildId"),
        channel_id: required(g, "channelId"),
        text_sha256: textHash(g),
        summary: required(g, "summary"),
      }),
  },
  {
    value: "teams.post_message",
    name: "Teams: Post Channel Message",
    build: (g) => {
      const bodyType = required(g, "bodyType");
      if (bodyType !== "text" && bodyType !== "html")
        throw new ParameterError("bodyType must be text or html");
      return withAccount(g, {
        team_id: required(g, "teamId"),
        channel_id: required(g, "channelId"),
        body_type: bodyType,
        text_sha256: textHash(g),
        sender_id: required(g, "senderId"),
        summary: required(g, "summary"),
      });
    },
  },
];

const only = (...types: string[]) => ({ show: { connectorType: types } });
const MESSAGES = ["slack.post_message", "discord.post_message", "teams.post_message"];
const field = (
  displayName: string,
  name: string,
  displayOptions: NonNullable<INodeProperties["displayOptions"]>,
  description = "",
  extra: Partial<INodeProperties> = {},
): INodeProperties => ({
  displayName,
  name,
  type: "string",
  default: "",
  description,
  displayOptions,
  ...extra,
});

/** The typed fields; each shows only for the types that use it. */
export const CONNECTOR_FIELDS: INodeProperties[] = [
  {
    displayName: "Payment",
    name: "paymentKind",
    type: "options",
    default: "payment_intent",
    options: [
      { name: "Payment Intent", value: "payment_intent" },
      { name: "Charge", value: "charge" },
    ],
    displayOptions: only("stripe.refund"),
  },
  field(
    "Payment ID",
    "paymentId",
    only("stripe.refund"),
    "pi_… for a payment intent; ch_… or py_… for a charge",
  ),
  {
    displayName: "Reason",
    name: "stripeReason",
    type: "options",
    default: "requested_by_customer",
    options: ["duplicate", "fraudulent", "requested_by_customer"].map((v) => ({
      name: v,
      value: v,
    })),
    displayOptions: only("stripe.refund"),
  },
  field("Shop", "shop", only("shopify.refund_order"), "<shop>.myshopify.com, lower case"),
  field("Order ID", "orderId", only("shopify.refund_order")),
  field("Reason", "reason", only("shopify.refund_order"), "1 to 200 characters"),
  field(
    "Refund Amount (Micro-Units)",
    "refundAmountMicros",
    only("stripe.refund", "shopify.refund_order"),
    'The money to refund, whole micro-units as text: "250000" is 0.25. Never a number. It is not the cost estimate.',
  ),
  field(
    "Refund Currency",
    "refundCurrency",
    only("stripe.refund", "shopify.refund_order"),
    "ISO 4217, e.g. EUR",
  ),
  field("Channel", "channel", only("slack.post_message"), "The channel ID, e.g. C0123456789"),
  field(
    "Guild ID",
    "guildId",
    only("discord.post_message"),
    "The server's ID: 17 to 20 digits, never its name",
  ),
  field(
    "Channel ID",
    "channelId",
    only("discord.post_message", "teams.post_message"),
    "Discord: the channel's ID (17 to 20 digits). Teams: the channel's ID as Graph names it, 19:…@thread.tacv2",
  ),
  field("Team ID", "teamId", only("teams.post_message"), "The team's ID, a GUID"),
  {
    displayName: "Body Type",
    name: "bodyType",
    type: "options",
    default: "text",
    options: [
      { name: "Text", value: "text" },
      { name: "HTML", value: "html" },
    ],
    description:
      "How your own node posts the body. It is part of what is verified: Teams returns the body in the form it stored, so post exactly that form.",
    displayOptions: only("teams.post_message"),
  },
  field(
    "Sender ID",
    "senderId",
    only("teams.post_message"),
    "The ID (a GUID) of the user or app that posts: the message is only verified if it was sent by this one",
  ),
  field(
    "Text",
    "text",
    only(...MESSAGES),
    'The exact text your own node will post. Only its SHA-256 is sent to Levyrail, never the text. Use the same expression in the node that posts, so what is verified is what was approved. Slack stores some text rewritten (& as &amp;, < as &lt;, > as &gt;), and the read hashes it as Slack returns it: write the text in that stored form and post exactly that, or the action ends self_reported (text mismatch). A short or guessable text such as "ok" can be recovered from its hash. Discord and Teams are read the same way: the hash is of the message as the provider returns it. Empty text is refused; a lone surrogate hashes as U+FFFD.',
    { typeOptions: { rows: 3 } },
  ),
  field(
    "Summary",
    "summary",
    only(...MESSAGES),
    "What the approver sees, 1 to 200 characters (it is not the text)",
  ),
  field(
    "Account",
    "account",
    { show: { connectorType: CONNECTORS.map((c) => c.value) } },
    "Only when the org has several connected accounts of this provider: the account's UUID.",
  ),
];
