import { z } from "zod";
import { OutRfc3339, Uuid } from "./common.js";

/**
 * Connector accounts: the person pastes a read-only key, Levyrail checks it and seals it
 * (docs/debut/f1-connectors-spec.md §5b; docs/api-spec-v1.md §6.6a). Session routes of the dashboard.
 * No schema here holds a secret on the way out, not even a part of it, and none names the
 * `credential_ref`. The secret exists only in the request body.
 */

/** The providers the debut connects (spec §5b: `slack` and `gmail` are refused, D5). */
export const ConnectorProviderRequest = z.enum(["stripe", "shopify", "notion"]);
export type ConnectorProviderRequest = z.infer<typeof ConnectorProviderRequest>;

const NoControl = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u;
/** `<shop>.myshopify.com`, lower case: the only host a request may name (spec §5b). The shop name is
 * at most 60 characters, as the adapter's `SHOP` (`packages/connectors-verified`) takes it, so an
 * account that can be connected can also be proposed against. */
const ShopifyHost = /^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$/;

export const CreateConnectorAccountRequest = z
  .object({
    provider: ConnectorProviderRequest,
    /** What the person calls it; 1 to 80 characters, no control character. */
    label: z.string().min(1).max(80).regex(NoControl),
    /** Shopify only; refused for the others. */
    host: z.string().regex(ShopifyHost).optional(),
    /** 1 to 4096 bytes of visible ASCII: no space, no CR or LF (it travels in a header). */
    secret: z.string().regex(/^[\x21-\x7E]{1,4096}$/),
    /**
     * The person's statement that the key cannot write. Required for every provider; a `false`
     * is accepted by the shape and answered `422 credential_can_write` (spec §5b point 4).
     */
    read_only_confirmed: z.boolean(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.provider === "shopify" && r.host === undefined)
      ctx.addIssue({ code: "custom", path: ["host"], message: "a Shopify account names its shop" });
    if (r.provider !== "shopify" && r.host !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["host"],
        message: "only a Shopify account has a host",
      });
  });
export type CreateConnectorAccountRequest = z.infer<typeof CreateConnectorAccountRequest>;

/** The longest `host` an account answer carries: the Search Console bound (CHECK of 0142), the largest. */
export const CONNECTOR_ACCOUNT_HOST_MAX = 2048;

/** An account as it is answered. `provider` is an open string: a client ignores one it does not know. */
export const ConnectorAccount = z
  .object({
    id: Uuid,
    provider: z.string().min(1).max(32),
    label: z.string().min(1).max(80),
    /**
     * The account's host or site, as its provider defines it (the Shopify shop host, the Search
     * Console property, the WooCommerce store host, …); null for a provider without one. Bounded
     * by the largest any provider stores (Search Console, 2048 bytes; the CHECK of 0142, in
     * `schema.ts`): an answer
     * never fails on a host the database accepted (issue #1688).
     */
    host: z.string().max(CONNECTOR_ACCOUNT_HOST_MAX).nullable(),
    created_at: OutRfc3339,
    /** Null while the account is live; a revoked account answers the same row again. */
    revoked_at: OutRfc3339.nullable(),
  })
  .strict();
export type ConnectorAccount = z.infer<typeof ConnectorAccount>;

/** Live and revoked, newest first, at most 100, no cursor: `more` says rows exist beyond the page. */
export const ConnectorAccountList = z
  .object({ data: z.array(ConnectorAccount).max(100), more: z.boolean() })
  .strict();
export type ConnectorAccountList = z.infer<typeof ConnectorAccountList>;

/*
 * ADR-037 §2: a later revoke does not end a public page, but revoking can withdraw, as well, the
 * public links that rest on the account (off by default, the number shown first). A link rests on
 * an account when the action is public now and its latest verification cites a passing
 * `connector_read` read with that account (spec §6.6a).
 */

/**
 * `DELETE /v1/connectors/accounts/{id}` query. `withdraw_public_links=true` withdraws those links in
 * the revoke's transaction (the revoke already needs `admin`); absent or `false` withdraws none.
 */
export const RevokeConnectorAccountQuery = z
  .object({ withdraw_public_links: z.enum(["true", "false"]).optional() })
  .strict();
export type RevokeConnectorAccountQuery = z.infer<typeof RevokeConnectorAccountQuery>;

/** The revoke's answer: the account, and the number of links it withdrew (`0` without the query). */
export const RevokedConnectorAccount = ConnectorAccount.extend({
  /** The API always sends it; optional only so an answer of an API older than ADR-037 parses. */
  withdrawn_public_links: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();
export type RevokedConnectorAccount = z.infer<typeof RevokedConnectorAccount>;

/** `GET /v1/connectors/accounts/{id}/public-links`: how many of the org's links rest on it now. */
export const ConnectorAccountPublicLinks = z
  .object({ account_id: Uuid, count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) })
  .strict();
export type ConnectorAccountPublicLinks = z.infer<typeof ConnectorAccountPublicLinks>;

/*
 * WooCommerce connect (docs/connectors/woocommerce.md §5; ADR-011c §2; spec §6.6f). The store hands
 * Levyrail a read key through its application authentication endpoint: the dashboard starts the
 * flow, the store's server POSTs the key to the callback, and the person's browser comes back to the
 * return route, which checks the key and stores the account. A pasted key is refused (ADR-011c §2
 * item 1), so no other route takes one.
 */

/**
 * `POST /v1/connectors/woocommerce/start`: the store as the person typed it, a URL or a host. The
 * route normalises it to the host of the spec §1 (at most 200 characters, https, no IP literal);
 * this bound is only the size the route will read.
 */
export const WoocommerceConnectStartRequest = z
  .object({ store: z.string().min(1).max(2048) })
  .strict();
export type WoocommerceConnectStartRequest = z.infer<typeof WoocommerceConnectStartRequest>;

/** The store's authorize page (`https://<store>/wc-auth/v1/authorize?…`), for the dashboard to open. */
export const WoocommerceConnectStartResponse = z
  .object({ authorize_url: z.string().regex(/^https:\/\/[^\s]{1,2040}$/) })
  .strict();
export type WoocommerceConnectStartResponse = z.infer<typeof WoocommerceConnectStartResponse>;

/**
 * `POST /v1/connectors/woocommerce/callback`, sent by the store's server, never by a client. Closed:
 * exactly these five members (ADR-011c §2 item 2). `user_id` is the flow's single-use state, which
 * Levyrail put in the authorize URL (32 random bytes, base64url). No tenant is read from the body:
 * the org, user and host come from the flow the state names (hard rule 2). `consumer_key` and
 * `consumer_secret` are write-only: they never appear in an answer, a log, an event or evidence.
 * `key_permissions` is a claim of an unauthenticated caller: only `read` is accepted, and it proves
 * nothing (the return route's probe does, ADR-011c §2 item 5).
 */
export const WoocommerceConnectCallback = z
  .object({
    key_id: z.union([z.number().int().min(0), z.string().regex(/^[0-9]{1,20}$/)]),
    user_id: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    consumer_key: z.string().regex(/^ck_[0-9a-f]{40}$/),
    consumer_secret: z.string().regex(/^cs_[0-9a-f]{40}$/),
    key_permissions: z.string().min(1).max(32),
  })
  .strict();
export type WoocommerceConnectCallback = z.infer<typeof WoocommerceConnectCallback>;

/** The callback's only success answer: an empty object. Every refusal is the same `400`. */
export const WoocommerceConnectCallbackResponse = z.object({}).strict();
export type WoocommerceConnectCallbackResponse = z.infer<typeof WoocommerceConnectCallbackResponse>;

/**
 * `GET /v1/connectors/woocommerce/return`: where the store sends the person's browser. Only
 * `success` (`1` or `0`) and `user_id` (the state) are read; any other parameter the store appends
 * passes through untrusted. Every case is the same `303` to the connectors page.
 */
export const WoocommerceConnectReturnQuery = z
  .object({
    success: z.string().min(1).max(8).optional(),
    user_id: z.string().min(1).max(512).optional(),
  })
  .loose();
export type WoocommerceConnectReturnQuery = z.infer<typeof WoocommerceConnectReturnQuery>;

/**
 * The `error` of a connect that ends on the connectors page (`/connectors?error=<code>`): the list
 * of ADR-011 §2.1 as amended by F1b §5, `insufficient_role` of spec §6.3b (ADR-017), and for
 * WooCommerce the three of ADR-011c §2 (a key that can write, a key check that failed, a store
 * without the REST API). Closed: the dashboard has a sentence for each and a generic one otherwise.
 */
export const ConnectorConnectError = z.enum([
  "oauth_denied",
  "oauth_failed",
  "provider_unavailable",
  "scope_refused",
  "connector_exists",
  "credential_refused",
  "insufficient_role",
  "key_can_write",
  "key_check_failed",
  "rest_unavailable",
]);
export type ConnectorConnectError = z.infer<typeof ConnectorConnectError>;

/*
 * Mailchimp connect (docs/connectors/mailchimp.md §1, §5, D-m1 to D-m4; spec §6.6g). Mailchimp issues
 * no read-only key, so this is not the read-only paste of `POST /v1/connectors/accounts` (whose body
 * stays closed): the person pastes the key, acknowledges that it can write, and names the audiences
 * an agent may draft for. The route takes the data center from the key's suffix only, makes the one
 * account read on `<data center>.api.mailchimp.com`, seals the key and stores the account.
 */

/**
 * A Mailchimp API key: 32 hexadecimal characters, a hyphen and the data center (`us` and one or two
 * digits). The data center is read from this suffix and nowhere else, so no part of a request can
 * name another host (docs/connectors/mailchimp.md §5 guard 1). Write-only: no answer, log line,
 * event or problem holds it or a part of it.
 */
export const MAILCHIMP_API_KEY = /^[0-9a-f]{32}-us[0-9]{1,2}$/;

/** An audience id, as the account row stores it (the CHECK of 0138) and a payload names it. */
export const MAILCHIMP_AUDIENCE_ID = /^[0-9a-z]{1,20}$/;

/** At most 20 audiences per account (D-m4; the CHECK of 0138). */
export const MAILCHIMP_AUDIENCES_MAX = 20;

/**
 * `POST /v1/connectors/mailchimp/connect`. Closed (an unknown member is `400 validation_failed`),
 * at most 8 KiB. No tenant is read from it: the org is the session's (hard rule 2).
 */
export const MailchimpConnectRequest = z
  .object({
    /** What the person calls it; 1 to 80 characters, no control character. */
    label: z.string().min(1).max(80).regex(NoControl),
    secret: z.string().regex(MAILCHIMP_API_KEY),
    /** 1 to 20 distinct audience ids; the only audiences a `mailchimp.create_campaign` may name. */
    audience_ids: z
      .array(z.string().regex(MAILCHIMP_AUDIENCE_ID))
      .min(1)
      .max(MAILCHIMP_AUDIENCES_MAX)
      .refine((ids) => new Set(ids).size === ids.length, { message: "an audience id is repeated" })
      .meta({ uniqueItems: true }),
    /**
     * The person's statement that they read the sentence of docs/connectors/mailchimp.md §5 guard 5:
     * the key can write, including sending email. Only `true` is accepted.
     */
    writes_acknowledged: z.literal(true),
  })
  .strict();
export type MailchimpConnectRequest = z.infer<typeof MailchimpConnectRequest>;
