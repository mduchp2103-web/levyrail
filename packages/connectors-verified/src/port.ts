// The read port the worker supplies as `ctx.ports.connector_read` (spec §4): GET only, no redirect,
// a response size cap and a timeout, with the customer's read-only credential resolved by org and
// account row. This package has no network code; it states what it needs from the port.
export const CONNECTOR_READ_PORT = "connector_read";
export const CONNECTOR_CHECK = "connector_read";

/** Why the port could not read: a closed list; none of them proves anything about the write. */
export const CONNECTOR_READ_ERRORS = [
  "no_credential",
  "provider_unavailable",
  "read_failed",
  "account_mismatch",
  // F1c §5 (D-c1): the account was not granted the scope this type needs (Shopify
  // `read_products` or `read_content`), so the port does not read; never a pass
  "scope_missing",
  // docs/connectors/discord.md §5: the shared verifier bot holds a write permission in the channel,
  // so the port does not read with it; never a pass
  "credential_can_write",
  // docs/connectors/woocommerce.md §3: the parent the read starts from does not exist (a refund's
  // order), so no refund can be looked up; unknown, never a pass. A reported id does not change
  // that, so the receipt says the same with or without one (issue #1697)
  "item_not_found",
] as const;
export type ConnectorReadError = (typeof CONNECTOR_READ_ERRORS)[number];

/** A refund as the port normalises it: no card, no customer, no body (spec §4). */
export interface StripeRefundObject {
  readonly id: string;
  readonly payment_intent: string | null;
  readonly charge: string | null;
  /** Provider's minor unit, an integer string. */
  readonly amount_minor: string;
  /** Upper-case ISO code. */
  readonly currency: string;
  readonly status: string;
  /** RFC 3339. */
  readonly created_at: string;
}

export interface StripeRefundReadParams {
  readonly provider: "stripe";
  readonly payment: { readonly kind: "payment_intent" | "charge"; readonly id: string };
  readonly amount_minor: string;
  readonly currency: string;
}

/**
 * A Shopify refund as the port normalises it: `amount_minor` is the sum of the refund's `refund`
 * transactions in the shop currency's minor unit, and `status` is `success` only when every one of
 * them succeeded (`pending`, `failure` or `error` otherwise). No customer, no address, no line items.
 */
export interface ShopifyRefundObject {
  readonly id: string;
  readonly order_id: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly status: string;
  /** RFC 3339. */
  readonly created_at: string;
}

export interface ShopifyRefundReadParams {
  readonly provider: "shopify";
  /**
   * The shop the payload names. The port reads **only** the host of the connected account and
   * answers `account_mismatch` (sending nothing) when this is another one (spec §5).
   */
  readonly shop: string;
  readonly order: { readonly id: string };
  readonly amount_minor: string;
  readonly currency: string;
}

/** One property as the port normalises it: a plain kind and a decimal string, never a float. */
export interface NotionPropertyValue {
  readonly kind: "string" | "number" | "boolean";
  /**
   * `string`: the plain text (a title, rich text, select, URL, e-mail, phone or date as its text);
   * `number`: the canonical decimal string; `boolean`: `"true"` or `"false"`.
   */
  readonly value: string;
}

/**
 * A Notion page as the port normalises it: **only the properties the plan named** (the rest of the
 * page is customer content and is never read into Levyrail), each as a kind and a string.
 */
export interface NotionPageObject {
  readonly id: string;
  /** RFC 3339; Notion rounds it to the minute. */
  readonly last_edited_time: string;
  readonly archived: boolean;
  readonly properties: { readonly [name: string]: NotionPropertyValue };
}

export interface NotionPageReadParams {
  readonly provider: "notion";
  readonly page: { readonly id: string };
  /** What the proposal says each named property must hold; the port returns only these names. */
  readonly properties: { readonly [name: string]: NotionPropertyValue };
}

/**
 * A page the agent created (F1c §4), as the port normalises it from `GET /v1/pages/{reported id}`:
 * its parent, its creation time, its trash state, its title (the text of the property whose type
 * is `title`, whatever its name) and **only the other properties the plan named**.
 */
export interface NotionCreatedPageObject {
  readonly id: string;
  readonly parent: { readonly kind: "page" | "database"; readonly id: string };
  /** RFC 3339; Notion rounds it to the minute. */
  readonly created_time: string;
  readonly archived: boolean;
  readonly in_trash: boolean;
  readonly title: string;
  readonly properties: { readonly [name: string]: NotionPropertyValue };
}

/** The plan of `notion.create_page`: the port reads the page id the agent reported, nothing else. */
export interface NotionCreatedPageReadParams {
  readonly provider: "notion";
  readonly parent: { readonly kind: "page" | "database"; readonly id: string };
  readonly title: string;
  readonly properties: { readonly [name: string]: NotionPropertyValue };
}

/**
 * A Shopify product or blog article (F1c §4), as the port normalises it from
 * `products.json?handle=` or `blogs/{blog_id}/articles.json?handle=`: ids as digit strings, no
 * body, no image, no vendor. A `published_at` later than the read (a scheduled publication) is
 * given as `null` by the port: it is not live yet.
 */
export interface ShopifyContentObject {
  readonly id: string;
  readonly handle: string;
  readonly title: string;
  /** Product: `active`, `draft`, `archived` or `unlisted`; article: `null` (an article has no status). */
  readonly status: string | null;
  /** Article: its blog's id; product: `null`. */
  readonly blog_id: string | null;
  /** RFC 3339, or `null` when not published. */
  readonly published_at: string | null;
}

export interface ShopifyContentReadParams {
  readonly provider: "shopify";
  /** As `ShopifyRefundReadParams.shop`: the port reads only the connected account's shop. */
  readonly shop: string;
  readonly kind: "product" | "article";
  /** Article only; `null` for a product. */
  readonly blog_id: string | null;
  readonly handle: string;
  readonly title: string;
}

/**
 * ADR-020 §3.2 and amendment A2: a Shopify product or article read **by id** for an undo, as the
 * port normalises it from `products/{id}.json` or `blogs/{blog_id}/articles/{id}.json`, with the
 * time of its latest `unpublished` event (the object's events with `verb=unpublished`, `limit=250`,
 * followed to the end of the `Link` header, with no lower time bound; a list not read to the end
 * is `truncated`, and a broken one `unavailable`, never "no event"). Its state and times only: no title, handle, body or
 * image. Unlike `ShopifyContentObject`, `published_at` is given as Shopify gives it, a future time
 * (a scheduled publication) included: scheduled is not unpublished. Every time is in UTC (`Z`), in
 * one canonical form, parsed once by the port.
 */
export interface ShopifyContentStateObject {
  /** Digits, as Shopify's id. */
  readonly id: string;
  /** Article: its blog's id; product: `null`. */
  readonly blog_id: string | null;
  /** Product: `active`, `draft`, `archived` or `unlisted`; article: `null`. */
  readonly status: string | null;
  /** RFC 3339, or `null` when not published. */
  readonly published_at: string | null;
  /**
   * RFC 3339: the time of the latest `unpublished` event of this object, or `null` when Shopify
   * lists none (A2). Not `updated_at`, which moves on any change.
   */
  readonly unpublished_at: string | null;
}

export interface ShopifyContentStateReadParams {
  readonly provider: "shopify";
  /** As `ShopifyContentReadParams.shop`: the port reads only the connected account's shop. */
  readonly shop: string;
  readonly kind: "product" | "article";
  /** Article only; `null` for a product. */
  readonly blog_id: string | null;
  /** The product's or article's id (digits), from the original's evidence. */
  readonly id: string;
}

/**
 * A Slack message as the port normalises it: the SHA-256 of its text, never the text, and no user,
 * no attachment, no thread. `id` is `<channel>:<ts>`, unique in the workspace.
 */
export interface SlackMessageObject {
  readonly id: string;
  readonly channel: string;
  /** 64 lower-case hex characters, computed by the port; the text is discarded there. */
  readonly text_sha256: string;
  /** RFC 3339 of Slack's `ts`. */
  readonly posted_at: string;
}

/**
 * ADR-020 §3.2: what `conversations.history` of the channel answers with `latest=<ts>`,
 * `inclusive=true` and `limit=1`: the newest message at or before that `ts`, as the port normalises
 * it. Its id, channel and `ts` only, and whether it is a `tombstone` (a deleted message that had
 * replies): never its text, user, files or thread. The `ts` is given exactly as Slack gives it.
 */
export interface SlackMessageStateObject {
  /** `<channel>:<ts>`, as `SlackMessageObject.id`. */
  readonly id: string;
  readonly channel: string;
  /** Slack's `ts`: ten digits, a dot, six digits. */
  readonly ts: string;
  /** The message's `subtype` is `tombstone`. */
  readonly tombstone: boolean;
}

export interface SlackMessageStateReadParams {
  readonly provider: "slack";
  readonly channel: string;
  /** The `ts` of the message the undo deletes, from the original's evidence. */
  readonly ts: string;
}

export interface SlackReadParams {
  readonly provider: "slack";
  readonly channel: string;
  /** The hash of the text the proposal says was posted. */
  readonly text_sha256: string;
}

/**
 * A Discord message as the port normalises it from `GET /channels/{channel}/messages/{id}` and
 * `GET /channels/{channel}` (docs/connectors/discord.md §4): ids, the SHA-256 of its content and
 * whether it was edited. The text is hashed in the port and discarded there. The time is not given:
 * the judge reads it from the snowflake `id`, which Discord makes, never from a `timestamp` string.
 */
export interface DiscordMessageObject {
  /** The message's snowflake, a decimal string. */
  readonly id: string;
  readonly channel_id: string;
  /** The guild of the channel, from the channel read (not from the message). */
  readonly guild_id: string;
  /** The channel's `type` (0 text, 5 announcement): a thread or a voice channel is not read. */
  readonly channel_type: number;
  /** 64 lower-case hex characters of the UTF-8 content, as Discord returns it. */
  readonly content_sha256: string;
  /** `edited_timestamp` is not null. */
  readonly edited: boolean;
}

/**
 * A Bluesky post as the port normalises it from two public reads (docs/connectors/bluesky.md §1, §4):
 * the record from the author's PDS (`com.atproto.repo.getRecord`) and the AppView's view of the same
 * post (`app.bsky.feed.getPosts`). No text leaves the port: only the SHA-256 of `record.text`.
 * `appview_cid` and `indexed_at` are null when the AppView has not indexed the post.
 */
export interface BlueskyPostObject {
  /** `at://{did}/app.bsky.feed.post/{rkey}`. */
  readonly uri: string;
  /** The `cid` the PDS returned for the record. */
  readonly pds_cid: string;
  /** The `cid` the AppView returned for the same `uri`, or null when it does not know the post. */
  readonly appview_cid: string | null;
  /** 64 lower-case hex characters of the UTF-8 `record.text`, as the PDS returns it. */
  readonly text_sha256: string;
  /** The AppView's `indexedAt` (RFC 3339), the time Bluesky first recorded the post; else null. */
  readonly indexed_at: string | null;
}

export interface BlueskyReadParams {
  readonly provider: "bluesky";
  /** The connected account's DID. */
  readonly did: string;
  /** The hash of the text the proposal says was posted. */
  readonly text_sha256: string;
}

/**
 * Who a read is for (ADR-032 §3.4): an action (`action_id`), or a verify-only call
 * (`verification_id`); exactly one. The worker takes the read's context from that record: an
 * action's execution token and reported id, or the verification's `since`, `object_id` and account.
 */
export type ReadSubject =
  | { readonly action_id: string; readonly verification_id?: never }
  | { readonly verification_id: string; readonly action_id?: never };
/** A read request of one provider and operation, for one subject. */
export type ReadFor<R> = R & ReadSubject;

/** Public `GET`s only; no credential exists for this provider (spec §5). */
export type BlueskyReadRequest = ReadFor<{
  readonly provider: "bluesky";
  readonly operation: "post";
  readonly params: BlueskyReadParams;
}>;

/**
 * A Teams channel message as the port normalises it from
 * `GET /teams/{team}/channels/{channel}/messages/{id}` (docs/connectors/teams-post-message.md §4).
 * No text leaves the port: only the SHA-256 of `body.content`. `from_id` is `from.user.id` or
 * `from.application.id` (lower-case), else null.
 */
export interface TeamsMessageObject {
  readonly id: string;
  readonly team_id: string;
  readonly channel_id: string;
  readonly message_type: string;
  readonly reply_to_id: string | null;
  /** `createdDateTime` (RFC 3339). */
  readonly created_at: string;
  /** `lastEditedDateTime`, null until the message is edited. */
  readonly last_edited_at: string | null;
  /** `deletedDateTime`, null when not deleted. */
  readonly deleted_at: string | null;
  readonly from_id: string | null;
  /** `body.contentType`: `text` or `html`. */
  readonly body_type: string;
  /** 64 lower-case hex characters of the UTF-8 `body.content`, as Graph returns it. */
  readonly content_sha256: string;
}

export interface TeamsReadParams {
  readonly provider: "teams";
  readonly team_id: string;
  readonly channel_id: string;
  readonly body_type: "text" | "html";
  /** The hash of the content the proposal says was posted. */
  readonly text_sha256: string;
  /** The Entra object id or app id of the approved sender. */
  readonly sender_id: string;
}

export type TeamsReadRequest = ReadFor<{
  readonly provider: "teams";
  readonly operation: "channel_message";
  readonly params: TeamsReadParams;
}>;

export interface DiscordReadParams {
  readonly provider: "discord";
  readonly guild_id: string;
  readonly channel_id: string;
  /** The hash of the content the proposal says was posted. */
  readonly text_sha256: string;
}

/**
 * A Webflow CMS item as the port normalises it from the **live** read of the payload's collection
 * and item (F1b §3.1): only the fields the plan named, as plain kinds and strings, never another
 * field of the item. `last_published` is null when the item was never published.
 */
export interface WebflowItemObject {
  readonly id: string;
  /** RFC 3339 with milliseconds, as Webflow stamps it (to check); null when never published. */
  readonly last_published: string | null;
  readonly is_draft: boolean;
  readonly is_archived: boolean;
  readonly fields: { readonly [name: string]: NotionPropertyValue };
}

export interface WebflowItemReadParams {
  readonly provider: "webflow";
  readonly collection: { readonly id: string };
  readonly item: { readonly id: string };
  /** What the proposal says each named field must hold; the port returns only these names. */
  readonly fields: { readonly [name: string]: NotionPropertyValue };
}

/**
 * A Mailchimp campaign as the port normalises it (docs/connectors/mailchimp.md §4): only the five
 * fields the checks use. `data_center` is the one of the ACCOUNT ROW the port read from (never a
 * value of the answer), so it names where the campaign was found. `subject_line` and `list_id` are
 * null when Mailchimp gives none (a campaign with no recipients yet has no `list_id`).
 */
export interface MailchimpCampaignObject {
  readonly id: string;
  readonly data_center: string;
  /** Mailchimp's status, lower case (`save` is a draft; to check). */
  readonly status: string;
  /** RFC 3339 with an offset, to the second. */
  readonly create_time: string;
  readonly subject_line: string | null;
  readonly list_id: string | null;
}

export interface MailchimpCampaignReadParams {
  readonly provider: "mailchimp";
  /** The audience the proposal names (it is on the account's stored list, checked by prepare and the port). */
  readonly list_id: string;
  readonly subject_line: string;
}

/**
 * A Search Console sitemap as the port normalises it from
 * `GET /webmasters/v3/sites/{site_url}/sitemaps/{feedpath}` (F1b §3.2). The times are RFC 3339 as
 * Google writes them, or null when Google gives none. `errors` and `warnings` are Google's int64
 * counts, still as the text Google sent: the judge parses them strictly.
 */
export interface SearchConsoleSitemapObject {
  readonly path: string;
  readonly last_submitted: string | null;
  readonly last_downloaded: string | null;
  readonly is_pending: boolean;
  readonly errors: string;
  readonly warnings: string;
}

export interface SearchConsoleSitemapReadParams {
  readonly provider: "search_console";
  /** The canonical `site_url` (ADR-011b §2.1a): the port resolves the account by it. */
  readonly site: { readonly url: string };
  /** The sitemap's URL, canonical (WHATWG `href`), under the site. */
  readonly feedpath: string;
}

/**
 * A WooCommerce refund as the port normalises it from `GET /wp-json/wc/v3/orders/{id}` (its
 * `currency`) and `…/orders/{id}/refunds` (docs/connectors/woocommerce.md §3, §4), read with `dp=6`
 * and `_fields`: no reason, no line items, no customer. `amount` and `created_gmt` are the strings
 * the store sent, for the judge to parse strictly; `store_date` is the store's `Date` header as sent
 * (null when missing). `sent_at` and `fetched_at` are Levyrail's own times (RFC 3339) when the
 * request that returned the refund was sent and when its answer arrived. A self-hosted store's clock
 * is not trusted, so the judge corrects the object's time by the store's offset, `Date − sent_at`:
 * the store writes `Date` after the request was sent and before the answer arrived, so reading the
 * offset from the arrival would credit the store with the read's own latency (spec §4). An order
 * the store does not have is an `unavailable` read with code `item_not_found`, whether or not an id
 * was reported; a reported refund that is not this order's (a `404` of the refund's own path) is an
 * `ok` read with no objects, which the judge says is `reported_not_in_payment`. The order's currency
 * is carried by each refund.
 */
export interface WooRefundObject {
  readonly id: string;
  /** The order whose refunds the port read (the path's), not a field the store was asked for. */
  readonly order_id: string;
  readonly order_currency: string;
  /** Decimal string at `dp=6`, positive (the order's `refunds[].total` is negative; never read). */
  readonly amount: string;
  /** WooCommerce's read-only flag: the payment gateway was asked to refund. */
  readonly refunded_payment: boolean;
  /** `date_created_gmt`, `YYYY-MM-DDTHH:MM:SS` with no offset; the local `date_created` is never read. */
  readonly created_gmt: string;
  readonly store_date: string | null;
  readonly sent_at: string;
  readonly fetched_at: string;
}

export interface WooRefundReadParams {
  readonly provider: "woocommerce";
  /**
   * The store the payload names. The port reads **only** the host of the connected account and
   * answers `account_mismatch` (sending nothing) when this is another one (spec §1, §5).
   */
  readonly store: string;
  readonly order: { readonly id: string };
  /** The approved amount, whole micro-units (an integer string); the read pins `dp=6`. */
  readonly amount_micros: string;
  readonly currency: string;
}

/**
 * A WooCommerce product as the port normalises it from
 * `GET /wp-json/wc/v3/products?slug=…&status=any&_fields=id,slug,name,status,type,date_created_gmt`
 * (docs/connectors/woocommerce.md §1, §4): no description, price, image or category. `store_date`,
 * `sent_at` and `fetched_at` are as `WooRefundObject`'s.
 */
export interface WooProductObject {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  /** `publish`, `draft`, `pending`, `private`, `future` or `trash`, as the store sent it. */
  readonly status: string;
  /** `simple`, `variable`, `variation`…: a `variation` is not a product this read returns. */
  readonly type: string;
  /** `date_created_gmt`, `YYYY-MM-DDTHH:MM:SS` with no offset; the local `date_created` is never read. */
  readonly created_gmt: string;
  readonly store_date: string | null;
  readonly sent_at: string;
  readonly fetched_at: string;
}

export interface WooProductReadParams {
  readonly provider: "woocommerce";
  /** As `WooRefundReadParams.store`: the port reads only the connected account's store. */
  readonly store: string;
  /** The approved slug: the one key of the read. A reported id is not used. */
  readonly slug: string;
  readonly name: string;
  /** `publish` or `draft`. */
  readonly status: string;
}

export type StripeReadRequest = ReadFor<{
  readonly provider: "stripe";
  readonly operation: "refunds_for_payment";
  readonly params: StripeRefundReadParams;
}>;
export type ShopifyReadRequest = ReadFor<{
  readonly provider: "shopify";
  readonly operation: "refunds_for_order";
  readonly params: ShopifyRefundReadParams;
}>;
/** `GET /v1/pages/{id}` of `api.notion.com`; the answer is one page, or none when it is not found. */
export type NotionReadRequest = ReadFor<{
  readonly provider: "notion";
  readonly operation: "page";
  readonly params: NotionPageReadParams;
}>;
/** F1c §4: `GET /v1/pages/{id}` of the page the agent reported; none reported, no call. */
export type NotionCreatedPageReadRequest = ReadFor<{
  readonly provider: "notion";
  readonly operation: "created_page";
  readonly params: NotionCreatedPageReadParams;
}>;
/** F1c §4: one product or article of the account's shop, by its handle. */
export type ShopifyContentReadRequest = ReadFor<{
  readonly provider: "shopify";
  readonly operation: "content";
  readonly params: ShopifyContentReadParams;
}>;
/**
 * ADR-020 §3.2: `GET …/products/{id}.json` or `GET …/blogs/{blog_id}/articles/{id}.json` of the
 * account's shop: one object, or none on a `404`. The port sends `id` and `blog_id` only if they are
 * 1 to 20 digits without a leading zero; the judge refuses any other form too.
 */
export type ShopifyContentStateReadRequest = ReadFor<{
  readonly provider: "shopify";
  readonly operation: "content_state";
  readonly params: ShopifyContentStateReadParams;
}>;
/**
 * ADR-020 §3.2: `conversations.history` of the channel with `latest=<ts>`, `inclusive=true` and
 * `limit=1`: at most one message, the newest at or before that `ts`. The port sends `channel` and
 * `ts` only if they have the forms the judge checks. The judge passes on an empty list, so the port
 * must make sure an empty list really means no message:
 * - only an answer with `ok: true` and a `messages` array is a list; anything else, including a
 *   read error (not in the channel, a missing scope), is `unavailable`;
 * - an answer that says the history is limited (`is_limited` true, as on Slack's free plan, where
 *   an old message is hidden rather than deleted) is `unavailable`, never an empty list (to check
 *   on the live port);
 * - `truncated` is always `false` for this read. `has_more` with `limit=1` only says an older
 *   message exists, which is not a truncation.
 * The object's `tombstone` is `subtype === "tombstone"` exactly: any other subtype at that `ts`
 * (hidden, edited, a broadcast thread reply) is `false`, so the message counts as still there.
 * The worker tells this plan from `slack.post_message`'s by its fields: a `ts` and no
 * `text_sha256`, as `archivePlan` tells `notion.archive_page` from `notion.update_page`.
 */
export type SlackMessageStateReadRequest = ReadFor<{
  readonly provider: "slack";
  readonly operation: "message_at";
  readonly params: SlackMessageStateReadParams;
}>;
/** The recent history of the channel after the token was issued (a mock until a Slack app exists). */
export type SlackReadRequest = ReadFor<{
  readonly provider: "slack";
  readonly operation: "channel_history";
  readonly params: SlackReadParams;
}>;
/**
 * `GET /channels/{channel}/messages/{reported id}` of `discord.com` (API v10) after the permission
 * guard of docs/connectors/discord.md §5: one message, or none on a `404`. No reported id, no call.
 */
export type DiscordReadRequest = ReadFor<{
  readonly provider: "discord";
  readonly operation: "channel_message";
  readonly params: DiscordReadParams;
}>;
/**
 * `GET /3.0/campaigns/{reported id}?fields=…` of `<data center>.api.mailchimp.com`
 * (docs/connectors/mailchimp.md §4, §5): one campaign, or none on a `404`. The host is built by the
 * port from the data center stored on the account row, never from the plan or an answer; no reported
 * id, no call.
 */
export type MailchimpReadRequest = ReadFor<{
  readonly provider: "mailchimp";
  readonly operation: "campaign";
  readonly params: MailchimpCampaignReadParams;
}>;
/**
 * `GET /v2/collections/{collection}/items/{item}/live` of `api.webflow.com` (F1b §2): one item, or
 * none when Webflow answers `404` (the item is not live in that collection).
 */
export type WebflowReadRequest = ReadFor<{
  readonly provider: "webflow";
  readonly operation: "live_item";
  readonly params: WebflowItemReadParams;
}>;
/**
 * `GET /webmasters/v3/sites/{site_url}/sitemaps/{feedpath}` of `searchconsole.googleapis.com`
 * (F1b §2), after the port's one token exchange (ADR-011b §2.2): one sitemap, or none on a `404`.
 * The port canonicalises `site.url` again and refuses the plan, with no call, if that changes it
 * (ADR-011b §2.1a).
 */
export type SearchConsoleReadRequest = ReadFor<{
  readonly provider: "search_console";
  readonly operation: "sitemap";
  readonly params: SearchConsoleSitemapReadParams;
}>;
/**
 * `GET …/orders/{id}` then `GET …/orders/{id}/refunds/{reported id}` (or the list, `per_page=100`)
 * of the account's store, `dp=6` (docs/connectors/woocommerce.md §3). `X-WP-TotalPages` above 1 or
 * missing sets `truncated`. The reported refund id comes from the agent and is a path segment of the
 * read: a port MUST send it only if it is 1 to 20 digits without a leading zero (`WOO_REFUND_ID`),
 * and otherwise send nothing and answer `malformed`; the judge refuses the same form, so a port that
 * skipped the check still ends `unknown` / `malformed`, but would already have sent the read.
 */
export type WooRefundReadRequest = ReadFor<{
  readonly provider: "woocommerce";
  readonly operation: "refunds_for_order";
  readonly params: WooRefundReadParams;
}>;
/**
 * `GET …/products?slug=…&status=any` of the account's store, `_fields` named (docs/connectors/
 * woocommerce.md §1): the products with that slug, drafts included (WordPress does not keep slugs
 * unique among drafts, so there can be two).
 */
export type WooProductReadRequest = ReadFor<{
  readonly provider: "woocommerce";
  readonly operation: "product_by_slug";
  readonly params: WooProductReadParams;
}>;
// `BlueskyReadRequest` joins this union in the PR that gives the worker its read: until then the
// worker's exhaustive switch has no case for it.
export type ConnectorReadRequest =
  | StripeReadRequest
  | ShopifyReadRequest
  | ShopifyContentReadRequest
  | ShopifyContentStateReadRequest
  | NotionReadRequest
  | NotionCreatedPageReadRequest
  | SlackReadRequest
  | SlackMessageStateReadRequest
  | DiscordReadRequest
  | TeamsReadRequest
  | WebflowReadRequest
  | MailchimpReadRequest
  | SearchConsoleReadRequest
  | WooRefundReadRequest
  | WooProductReadRequest;

export type ConnectorRead<O = StripeRefundObject> =
  | {
      readonly result: "ok";
      /** From Levyrail's own records of this action or verification, not from the provider. */
      readonly context: {
        /** When the execution token was issued (RFC 3339); a verification's `since`. */
        readonly token_issued_at: string;
        /**
         * The object id the agent reported at `/result`, if it did. A Stripe port also reads that
         * refund by id and returns it in `objects` even when it belongs to another payment, so the
         * judge can say `wrong_parent` (spec §4a).
         */
        readonly reported_object_id: string | null;
      };
      readonly objects: readonly O[];
      /** The provider had more than the page the port read. */
      readonly truncated: boolean;
    }
  | { readonly result: "unavailable"; readonly code: ConnectorReadError };

/** The worker's port: one function, answering each provider's request with that provider's objects. */
export interface ConnectorPort {
  (req: StripeReadRequest): Promise<ConnectorRead>;
  (req: ShopifyReadRequest): Promise<ConnectorRead<ShopifyRefundObject>>;
  (req: NotionReadRequest): Promise<ConnectorRead<NotionPageObject>>;
  (req: NotionCreatedPageReadRequest): Promise<ConnectorRead<NotionCreatedPageObject>>;
  (req: ShopifyContentReadRequest): Promise<ConnectorRead<ShopifyContentObject>>;
  (req: ShopifyContentStateReadRequest): Promise<ConnectorRead<ShopifyContentStateObject>>;
  (req: SlackReadRequest): Promise<ConnectorRead<SlackMessageObject>>;
  (req: SlackMessageStateReadRequest): Promise<ConnectorRead<SlackMessageStateObject>>;
  (req: DiscordReadRequest): Promise<ConnectorRead<DiscordMessageObject>>;
  (req: BlueskyReadRequest): Promise<ConnectorRead<BlueskyPostObject>>;
  (req: TeamsReadRequest): Promise<ConnectorRead<TeamsMessageObject>>;
  (req: WebflowReadRequest): Promise<ConnectorRead<WebflowItemObject>>;
  (req: MailchimpReadRequest): Promise<ConnectorRead<MailchimpCampaignObject>>;
  (req: SearchConsoleReadRequest): Promise<ConnectorRead<SearchConsoleSitemapObject>>;
  (req: WooRefundReadRequest): Promise<ConnectorRead<WooRefundObject>>;
  (req: WooProductReadRequest): Promise<ConnectorRead<WooProductObject>>;
}

/** What a check stores and returns, in the shape of `http_check` (the verifier treats both alike). */
export interface ConnectorCheckRead {
  readonly result: "pass" | "fail" | "unknown";
  readonly evidence: { readonly [key: string]: string | null };
}
