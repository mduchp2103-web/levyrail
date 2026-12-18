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
