import { z } from "zod";
import { PublicHost } from "./auth.js";
import { ReceiptSignatures, UnsignedReason, checkSigningFields } from "./signed-receipt.js";
import { ReceiptAnchors, checkAnchorFields } from "./receipt-anchor.js";
import { PublicUrlEvidence, REST_READBACK_ERRORS, RestReadbackEvidence } from "../action-api.js";
import { AsciiId, Hash, OutRfc3339, Uuid, freeText } from "./common.js";
import { CostV1 } from "./cost.js";
import { ReceiptVat } from "./vat.js";
import { ChainPaymentEvidence, ReceiptX402, chainAddressFits } from "./x402.js";
import {
  ActionTypeName,
  EVIDENCE_LEVELS,
  EXECUTION_MODES,
  EXECUTION_STATUS_VALUES,
  POLICY_DECISIONS,
} from "./delegated.js";
import {
  AUTHORIZATION_STATUS_VALUES,
  VERIFICATION_STATUS_VALUES,
  evidenceProblems,
} from "./status.js";

/**
 * The receipt of an action, `levyrail.receipt.v1` (docs/api-spec-v1.md §3.2, §4.9): four axes in
 * four objects (authorization, execution, verification, cost), and the append-only events behind
 * them. One shape for the managed WordPress demo and for a delegated action.
 *
 * What the schema holds the server to, beyond the shape of each part:
 * - the approver approved **this** snapshot (rule 4), and a policy `ALLOW` was decided without a
 *   person, a `DENY` is final, and a `REQUIRE_APPROVAL` is never `DENIED`;
 * - `VERIFIED` rests on stored evidence from an independent read (rule 6): every planned check
 *   passed, no other row of a planned check, no failing row at all (a row of a check that was not
 *   planned does not count); `NOT_CHECKED` has none; `FAILED` has a failing one;
 * - the evidence level follows the axes exactly as `ActionStatusV1` says, and `observed` is claimed
 *   only when the last execution event came from Levyrail itself (`dispatch`, `reconcile`);
 * - a delegated action has no dispatch attempts, a managed one has no token and no report;
 * - events are numbered 1, 2, 3 with none missing, and each axis goes from event to event from its
 *   first status to the one the receipt shows (the database accepts nothing else, migration 0028).
 *
 * `check` is an open set for a client (spec §1.9, a plain string in OpenAPI). This schema is the
 * server's check of its own answer and **fails closed**: the evidence of the three checks known
 * today is typed here, and a check this contract does not know yet is refused rather than shown
 * unverified, so a new check ships with its evidence type in the same release.
 */
const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
/** Origin and path only, as the verifier stores it: http(s), no userinfo, query or fragment. */
const EvidenceUrl = z
  .string()
  .max(2048)
  .regex(/^https?:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/);
const StatusCode = z.number().int().min(100).max(599);

/** An answer states its times in UTC (spec §1.5), the evidence's too. */
const RestReadback = RestReadbackEvidence.extend({ fetched_at: OutRfc3339 });
const PublicUrl = PublicUrlEvidence.extend({ fetched_at: OutRfc3339 });

/**
 * Evidence of `http_check` (docs/lev-013/spec.md §5): the read of one public URL. No body and no
 * expected text; `checks` is null per expectation that was not declared.
 */
export const HttpCheckEvidence = z
  .object({
    fetched_at: OutRfc3339,
    url: EvidenceUrl.nullable(),
    final_url: EvidenceUrl.nullable(),
    redirects: z
      .array(z.object({ status: StatusCode, location: EvidenceUrl.nullable() }).strict())
      .max(5),
    http_status: StatusCode.nullable(),
    address_class: z.enum(["public", "dev_allowed"]).nullable(),
    body_bytes: z.number().int().nonnegative().nullable(),
    body_sha256: Hex64.nullable(),
    expected: z
      .object({ status: StatusCode, body_contains: z.boolean(), body_sha256: z.boolean() })
      .strict(),
    checks: z
      .object({
        status: z.boolean().nullable(),
        body_contains: z.boolean().nullable(),
        body_sha256: z.boolean().nullable(),
      })
      .strict(),
    error: z
      .enum([
        "blocked_host",
        "blocked_address",
        "redirect_limit",
        "timeout",
        "too_large",
        "http_error",
        "transport",
        "invalid_url",
        // a stored value this contract does not know is shown as this, never copied (like the
        // other two checks): a new kind of error is then not a new enum value
        "unrecognised",
      ])
      .nullable(),
  })
  .strict();
export type HttpCheckEvidence = z.infer<typeof HttpCheckEvidence>;

const RESULT = z.enum(["pass", "fail", "unknown"]);
const resultOf = <C extends string, E extends z.ZodType>(check: C, evidence: E) =>
  z
    .object({
      result_id: Uuid,
      check: z.literal(check),
      result: RESULT,
      checked_at: OutRfc3339,
      evidence,
    })
    .strict();

/**
 * `http_check` (docs/lev-013/spec.md §5, ADR-001c §3). A pass is a read that finished without an
 * error, saw the status that was **expected** (the status check is always declared) and met every
 * body check that was declared, and only those: a check that was not declared is null. A fail is
 * only positive evidence: the expected status, and a declared body check that did not match.
 * Everything else is unknown. The status check says what the read saw: true exactly when the
 * status was the expected one.
 */
const httpCheckResult = resultOf("http_check", HttpCheckEvidence).superRefine((r, ctx) => {
  const e = r.evidence;
  const fail = (path: string[], message: string) => {
    ctx.addIssue({ code: "custom", message, path: ["evidence", ...path] });
  };
  if (
    e.http_status !== null &&
    e.checks.status !== null &&
    e.checks.status !== (e.http_status === e.expected.status)
  )
    fail(
      ["checks", "status"],
      "the status check is true exactly when the status was the expected one",
    );
  if (r.result === "pass") {
    if (e.error !== null) fail(["error"], "a pass has no error");
    if (e.checks.status !== true) fail(["checks", "status"], "a pass saw the expected status");
    if (e.http_status === null || e.final_url === null || e.address_class === null)
      fail(["http_status"], "a pass read a page: a status, a final URL and an address class");
    for (const check of ["body_contains", "body_sha256"] as const) {
      if (e.expected[check] ? e.checks[check] !== true : e.checks[check] !== null)
        fail(["checks", check], "a pass met every body check that was declared, and only those");
    }
  }
  if (
    r.result === "fail" &&
    (e.error !== null ||
      e.checks.status !== true ||
      (e.checks.body_contains !== false && e.checks.body_sha256 !== false))
  )
    ctx.addIssue({
      code: "custom",
      message:
        "a fail is positive evidence: the expected status and a body check that did not match",
      path: ["result"],
    });
});

/**
 * `rest_readback` (docs/lev-003/spec.md §3; the worker computes the checks from the read): a pass
 * has no error and every check true; a fail is positive evidence, a read with no error and a check
 * that is false. (That a pass read **this** post, published, with the approved content, is checked
 * against the target, in the receipt.)
 */
const restReadbackResult = resultOf("rest_readback", RestReadback).superRefine((r, ctx) => {
  const { checks, error } = r.evidence;
  const allTrue = checks !== null && checks.post_id && checks.published && checks.content;
  if (r.result === "pass" && (error !== null || !allTrue))
    ctx.addIssue({
      code: "custom",
      message: "a pass has no error and every check true",
      path: ["result"],
    });
  if (r.result === "fail" && (error !== null || checks === null || allTrue))
    ctx.addIssue({
      code: "custom",
      message: "a fail is positive evidence: a read with no error and a check that is false",
      path: ["result"],
    });
});

/**
 * `rest_readback` of an undo (`cms.unpublish_post`, ADR-020 §3.2): is the post a draft again,
 * changed after the undo's attempt started (`token_at`), with the original's content? It stores ids,
 * states and times only: no hash and no link. A variant of its own, so that the frozen results keep
 * their shapes (spec §1.9); the key `token_at` tells the two apart.
 */
const UndoReadback = z
  .object({
    ...RestReadback.pick({ fetched_at: true, post_id: true, status: true, modified_gmt: true })
      .shape,
    /** Null when nothing could be compared (`no_undo_target`); never on a pass. */
    token_at: OutRfc3339.nullable(),
    checks: z
      .object({
        post_id: z.boolean(),
        draft: z.boolean(),
        content: z.boolean(),
        after_token: z.boolean(),
      })
      .strict()
      .nullable(),
    /** Of a change stamped before the attempt; another failed check is said by `checks`. */
    failed: z.enum(["object_older_than_token", "unrecognised"]).nullable(),
    /**
     * `same_second_as_token`: the change is not shown to be after the attempt. `no_undo_target`: the
     * attempt or the original's hash is missing, so nothing was read.
     */
    error: z
      .enum([...REST_READBACK_ERRORS, "same_second_as_token", "no_undo_target", "unrecognised"])
      .nullable(),
  })
  .strict();
const undoReadbackResult = resultOf("rest_readback", UndoReadback).superRefine((r, ctx) => {
  const { checks, error } = r.evidence;
  const allTrue = checks !== null && Object.values(checks).every(Boolean);
  if (r.result === "pass" && (error !== null || !allTrue))
    ctx.addIssue({
      code: "custom",
      message: "a pass has no error and every check true",
      path: ["result"],
    });
  if (r.result === "fail" && (error !== null || checks === null || allTrue))
    ctx.addIssue({
      code: "custom",
      message: "a fail is positive evidence: a read with no error and a check that is false",
      path: ["result"],
    });
});

/**
 * `public_url`: a pass has no error, a 2xx page, both markers true and an address class. A fail is
 * positive evidence: a 2xx page with no error whose markers are those of another post
 * (`postid_class: "other"`); anything else the verifier could not decide is unknown.
 */
const publicUrlResult = resultOf("public_url", PublicUrl).superRefine((r, ctx) => {
  const e = r.evidence;
  if (
    r.result === "pass" &&
    (e.error !== null ||
      e.http_status === null ||
      e.http_status < 200 ||
      e.http_status > 299 ||
      e.markers === null ||
      e.markers.postid_class !== true ||
      !e.markers.title ||
      e.address_class === null)
  )
    ctx.addIssue({
      code: "custom",
      message: "a pass has no error, a 2xx page, both markers true and an address class",
      path: ["result"],
    });
  if (
    r.result === "fail" &&
    (e.error !== null ||
      e.http_status === null ||
      e.http_status < 200 ||
      e.http_status > 299 ||
      e.markers === null ||
      e.markers.postid_class !== "other")
  )
    ctx.addIssue({
      code: "custom",
      message: "a fail is positive evidence: a 2xx page, no error, the markers of another post",
      path: ["result"],
    });
});

/**
 * `connector_read` (docs/debut/f1-connectors-spec.md §4a, §6): the one read of a connector action
 * (Stripe, Shopify, Notion, Slack, Webflow), made with the customer's read-only key. What is stored is ids,
 * statuses, amounts and times, and the verdict of the judge: never a name, a property value, a
 * message text or a hash. One flat shape for every provider; a key that does not apply is null. A
 * stored value this contract does not know is shown as `unrecognised`, never copied.
 */
export const CONNECTOR_PROVIDERS = [
  "stripe",
  "shopify",
  "notion",
  "slack",
  "webflow",
  "search_console",
  // ADR-029 (docs/connectors/discord.md)
  "discord",
  // docs/connectors/bluesky.md (no new error or failed value: every code it uses exists)
  "bluesky",
  // ADR-030 (docs/connectors/teams-post-message.md)
  "teams",
  // docs/connectors/mailchimp.md §6 (no new error or failed value: every code it uses exists)
  "mailchimp",
  // ADR-011c (docs/connectors/woocommerce.md)
  "woocommerce",
] as const;
/** The action types that are read back, and the provider each is read from. */
export const CONNECTOR_TYPE_PROVIDER: Record<string, (typeof CONNECTOR_PROVIDERS)[number]> = {
  "stripe.refund": "stripe",
  "shopify.refund_order": "shopify",
  "notion.update_page": "notion",
  "slack.post_message": "slack",
  "discord.post_message": "discord",
  "bluesky.publish_post": "bluesky",
  "teams.post_message": "teams",
  "webflow.publish_item": "webflow",
  "search_console.submit_sitemap": "search_console",
  // F1c (docs/debut/f1c-notion-shopify-content-spec.md §6): the same one read, by the same provider.
  "notion.create_page": "notion",
  "shopify.publish_product": "shopify",
  "shopify.publish_article": "shopify",
  // docs/connectors/mailchimp.md §1, §6: the campaign is read back, never sent
  "mailchimp.create_campaign": "mailchimp",
  // ADR-011c: the store's own refund, read back with the order's refunds.
  "woocommerce.refund_order": "woocommerce",
  "woocommerce.create_product": "woocommerce",
  // ADR-020 §3.2: the reverse of notion.create_page, the same page read back, now in the trash.
  "notion.archive_page": "notion",
  // ADR-020 §3.2: the reverses of the F1c Shopify types, the same object read back by id.
  "shopify.unpublish_product": "shopify",
  "shopify.unpublish_article": "shopify",
  // ADR-020 §3.2: the reverse of slack.post_message, the channel read at exactly the message's ts.
  "slack.delete_message": "slack",
};
const ConnectorReadEvidence = z
  .object({
    /** When the read was made, as every check says. */
    fetched_at: OutRfc3339,
    provider: z.enum(CONNECTOR_PROVIDERS),
    verdict: z.enum(["pass", "mismatch", "unknown"]),
    /** The provider's id of the object the read matched (Notion: `<page>@<edit time>`). */
    object_id: z
      .string()
      .regex(/^[\x21-\x7e]{1,255}$/)
      .nullable(),
    object_status: z
      .string()
      .regex(/^[a-z0-9_-]{1,32}$/)
      .nullable(),
    /** Stripe and Shopify: the provider's minor unit, a whole number as text. */
    amount_minor: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,18})$/)
      .nullable(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable(),
    created_at: OutRfc3339.nullable(),
    /**
     * Notion: when the page was last edited (to the minute); Webflow: when the item was last
     * published; a Shopify unpublish (ADR-020 A2): the time of its latest `unpublished` event.
     */
    last_edited_time: OutRfc3339.nullable(),
    /** Slack: when the message was posted. */
    posted_at: OutRfc3339.nullable(),
    // Added with Search Console (F1b §3.2), after the shape above was published: optional, so a
    // receipt or a client written against the earlier shape still parses. The server writes them
    // for Search Console evidence only (null when Google gave none), and never for another
    // provider, whose evidence keeps its earlier shape.
    /** Search Console: when the sitemap was last submitted. */
    submitted_at: OutRfc3339.nullable().optional(),
    /** Search Console: when Google last downloaded the sitemap. */
    downloaded_at: OutRfc3339.nullable().optional(),
    /** Search Console: the errors and warnings Google found on that download, a count as text. */
    errors_count: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,18})$/)
      .nullable()
      .optional(),
    warnings_count: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,18})$/)
      .nullable()
      .optional(),
    /** Notion: how many properties were compared, a count and nothing of their names or values. */
    properties_checked: z
      .string()
      .regex(/^[0-9]{1,2}$/)
      .nullable(),
    /** A mismatch: the check that failed. */
    failed: z
      .enum([
        "wrong_parent",
        "status",
        "currency",
        "amount",
        "object_older_than_token",
        "object_reused",
        "text",
        "properties",
        // F1c: the title of a created page, product or article
        "title",
        // ADR-030 §2.5: the sender of a message is not the one the approval named
        "author",
        "unrecognised",
      ])
      .nullable(),
    /** How the object was found: the id the agent reported, or the one matching object. */
    matched_by: z.enum(["reported", "search"]).nullable(),
    /** An unknown: why no verdict could be reached. */
    error: z
      .enum([
        "no_credential",
        "provider_unavailable",
        "read_failed",
        "account_mismatch",
        "invalid_plan",
        "list_truncated",
        "read_truncated",
        "page_not_found",
        "pending",
        "ambiguous",
        "no_match",
        "reported_not_in_payment",
        "reported_not_in_channel",
        "same_second_as_token",
        "item_not_found",
        "not_published",
        "malformed",
        // F1c: the agent reported no id of the page it created
        "reported_missing",
        // F1c §5 (D-c1): the account lacks the scope the type needs
        "scope_missing",
        // ADR-011c: the store's clock and the time of the read are too far apart to trust the object's time (its `Date` is missing or off, or the object is from its future)
        "clock_skew",
        // ADR-020 amendment A2: the object is unpublished, but Shopify lists no unpublish of it, so
        // nothing proves this undo did it
        "no_unpublish_event",
        // ADR-029 §2.2: the verifier bot holds a write permission in the channel, so it is not read with
        "credential_can_write",
        "unrecognised",
      ])
      .nullable(),
  })
  .strict();
export type ConnectorReadEvidence = z.infer<typeof ConnectorReadEvidence>;

/**
 * A pass has an object and neither a failed check nor an error; a mismatch is positive evidence
 * (an object and the failed check, no error); an unknown names no failed check. The result is the
 * verdict.
 */
const connectorReadResult = resultOf("connector_read", ConnectorReadEvidence).superRefine(
  (r, ctx) => {
    const e = r.evidence;
    const fail = (path: string[], message: string) => {
      ctx.addIssue({ code: "custom", message, path: ["evidence", ...path] });
    };
    const verdict = { pass: "pass", mismatch: "fail", unknown: "unknown" }[e.verdict];
    if (r.result !== verdict)
      fail(["verdict"], "the verdict is the result: pass, mismatch, unknown");
    if (e.verdict !== "mismatch" && e.failed !== null)
      fail(["failed"], "only a mismatch names a failed check");
    if (e.verdict === "mismatch" && (e.failed === null || e.error !== null))
      fail(["failed"], "a mismatch is positive evidence: a failed check and no error");
    if (e.verdict !== "unknown" && (e.object_id === null || e.error !== null))
      fail(["object_id"], "a pass or a mismatch read an object, with no error");
  },
);

const X402_TYPE = "x402.payment";

/**
 * `chain_payment` (ADR-019 §2.2, ADR-019a §3a; spec §4.14a, `planned`). The evidence has the forms
 * of its network's family. A pass and a fail both rest on a final, bound reading that two sources
 * with distinct labels agree on (precedence, ADR-019a §3a.5), and have no reason. A pass holds
 * every field of one transfer of a positive amount and names nothing failed. With two or more bound
 * transfers none to the payee, a fail holds the first by position (ADR-019a §3a.2). A report with
 * no transaction ends unknown `not_found` with nothing read (ADR-019a §3a.9). A fail names what
 * failed, each once: `payee` and `amount` hold the transfer; `failed_transaction` stands alone and
 * never on Base, where a reverted transaction binds nothing. An unknown has a reason and names
 * nothing.
 */
export const ChainPaymentResult = resultOf("chain_payment", ChainPaymentEvidence).superRefine(
  (r, ctx) => {
    const e = r.evidence;
    const fail = (message: string, path: string) => {
      ctx.addIssue({ code: "custom", message, path: ["evidence", path] });
    };
    const evm = e.network.startsWith("eip155:");
    if (!evm && !e.network.startsWith("solana:")) fail("a network of a known family", "network");
    if (e.chain_specific !== null && e.chain_specific.family !== (evm ? "evm" : "solana"))
      fail("the chain-specific part of the network's family", "chain_specific");
    // a Base block has its hash; a Solana block is its slot alone (ADR-019a §3a.6)
    if (e.block !== null && (e.block.hash === null) === evm)
      fail("a block hash on Base only", "block");
    for (const k of ["payer", "payee", "asset"] as const) {
      const a = e[k];
      if (a !== null && !chainAddressFits(e.network, a)) fail("an address of the network", k);
    }
    const codes = e.chain_specific?.family === "evm" ? e.chain_specific.builder_codes : null;
    const unread = codes?.read === "unavailable";
    if (
      codes !== null &&
      ((codes.present === null) !== unread || (codes.levyrail_in_s === null) !== unread)
    )
      fail("a Builder Code read that was not made says nothing", "chain_specific");
    if (e.transaction === null) {
      // Nothing was read (ADR-019a §3a.9).
      if (r.result !== "unknown" || e.reason !== "not_found")
        fail("no transaction ends unknown not_found", "transaction");
      for (const k of ["block", "chain_specific", "payer", "payee", "asset", "amount"] as const)
        if (e[k] !== null) fail("no transaction, nothing read", k);
      if (e.nonce_matched !== null || e.final !== null || e.sources.length > 0)
        fail("no transaction, nothing read", "sources");
    }
    if (r.result === "unknown") {
      if (e.reason === null) fail("an unknown has a reason", "reason");
      if (e.failed.length > 0) fail("an unknown names nothing failed", "failed");
      return;
    }
    if (e.reason !== null) fail("a pass or a fail has no reason", "reason");
    if (e.nonce_matched !== true || e.final !== true)
      fail("a pass or a fail is a final reading of a bound transaction", "final");
    const labels = new Set(e.sources.map((s) => s.label));
    if (
      e.sources.length !== 2 ||
      labels.size !== 2 ||
      e.sources.some((s) => s.reading_sha256 === null || s.reading_version === null)
    )
      fail("two sources with distinct labels, each with its reading", "sources");
    const transfer = ["block", "chain_specific", "payer", "payee", "amount"] as const;
    if (r.result === "fail") {
      const named = new Set(e.failed);
      if (e.failed.length === 0 || named.size !== e.failed.length)
        fail("a fail names what failed, each once", "failed");
      if (named.has("failed_transaction")) {
        if (e.failed.length !== 1) fail("a failed transaction stands alone", "failed");
        if (evm) fail("a reverted Base transaction binds nothing", "failed");
      } else for (const k of transfer) if (e[k] === null) fail("a fail holds the transfer", k);
      return;
    }
    if (e.failed.length > 0) fail("a pass names nothing failed", "failed");
    for (const k of [...transfer, "asset"] as const)
      if (e[k] === null) fail("a pass holds every field of the transfer", k);
    if (e.amount === "0") fail("a pass moved a positive amount", "amount");
  },
);

const VerificationResult = z.discriminatedUnion("check", [
  restReadbackResult,
  publicUrlResult,
  httpCheckResult,
  connectorReadResult,
  ChainPaymentResult,
]);
/**
 * A result whose evidence was erased with the action's content (LEV-010, ADR-010 §2.5): the verdict
 * of any check stays, the evidence is `null`. It is a variant of its own, so that the frozen results
 * keep their shapes (spec §1.9: only a union with a fallback may gain a variant). A result is of this
 * kind exactly when `snapshot.erased_at` is set; the receipt's rules say so.
 */
const ErasedResult = z
  .object({
    result_id: Uuid,
    check: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    result: RESULT,
    checked_at: OutRfc3339,
    evidence: z.null(),
  })
  .strict();

/** An id as a CMS gives it: printable ASCII with no space, so nothing in it hides or reorders. */
const Printable = z.string().regex(/^[\x21-\x7e]{1,255}$/);
/** `cms_post` is the managed WordPress demo; `generic` names its host and URL when it has one. */
const Target = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("cms_post"),
      site_id: Uuid,
      post_id: Printable,
      // (the site's own version text, e.g. a modification time: a space is allowed)
      draft_version: z.string().regex(/^[\x20-\x7e]{1,255}$/),
      /**
       * The public host of the site (ADR-018a §2.5), by the one public-host rule, the same value
       * the signed payload and the public receipt carry as `target.host`. Absent when the site's
       * host is not public. Taken from the payload builder, never recomputed from the site's
       * `base_url`.
       */
      host: PublicHost.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("generic"),
      host: z
        .string()
        .max(260)
        .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/)
        .optional(),
      url: z
        .string()
        .max(2048)
        .regex(/^https:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/)
        .optional(),
    })
    .strict()
    .refine((t) => (t.host === undefined) === (t.url === undefined), {
      message: "host and url are named together or not at all",
      path: ["url"],
    }),
]);

/** What the policy decided, once, at propose (ADR-008 §2.2). */
const Policy = z.union([
  z
    .object({
      version: z.null(),
      decision: z.literal("REQUIRE_APPROVAL"),
      matched_rules: z.tuple([]),
      document_hash: z.null(),
      reason: z.literal("no_policy"),
    })
    .strict(),
  z
    .object({
      version: z.number().int().min(1),
      decision: z.enum(POLICY_DECISIONS),
      // every matching rule, and a document has at most 100 rules (docs/lev-012/spec-policy-evaluator.md §2)
      matched_rules: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)).max(100),
      document_hash: Hash,
      /** A stored version that could not be read is a DENY, and says so (ADR-008 §2.3). */
      reason: z.literal("policy_unreadable").optional(),
    })
    .strict()
    .refine((p) => new Set(p.matched_rules).size === p.matched_rules.length, {
      message: "a rule matched once",
      path: ["matched_rules"],
    })
    .refine(
      (p) => p.reason === undefined || (p.decision === "DENY" && p.matched_rules.length === 0),
      {
        message: "only a DENY that read no rule says its document was unreadable",
        path: ["reason"],
      },
    )
    // the default of a policy is never ALLOW (ADR-008 §2.3), so an ALLOW is a rule's
    .refine((p) => p.decision !== "ALLOW" || p.matched_rules.length > 0, {
      message: "an ALLOW is decided by a rule, so a rule is named",
      path: ["matched_rules"],
    }),
]);

const Approval = z
  .object({
    decision: z.enum(["approve", "reject"]),
    snapshot_hash: Hash,
    // null: the stored name is not text a reader can be shown (blank, control characters); the
    // name is the person's own to set, and an unreadable one must not cost the action its receipt
    approver: z.object({ user_id: Uuid, display_name: freeText(200).nullable() }).strict(),
    decided_at: OutRfc3339,
    /**
     * Where the person decided (F2, D3): `dashboard`, `telegram` or `slack`. An open set, so that a
     * channel added later is no breaking change: a client shows an unknown value as it is. Absent on
     * a receipt that predates the field, and a client reads that as `dashboard`.
     */
    channel: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,31}$/)
      .optional(),
  })
  .strict();

/**
 * The snapshot content as stored: any JSON the propose route accepted (depth 16, 512 KiB: spec
 * §1.9, §4.1), here with its own bounds, so that a stored row that bypassed them is refused and
 * never makes `safeParse` throw (`z.json()` recurses and overflows the stack on deep nesting).
 */
const MAX_JSON_DEPTH = 32;
const MAX_JSON_NODES = 100_000;
const MAX_JSON_TEXT = 1_048_576;
type Json = z.core.util.JSONType;
function boundedJson(value: unknown): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  let nodes = 0;
  let text = 0;
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const [v, depth] = item;
    if (++nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) return false;
    if (v === null || typeof v === "boolean") continue;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) return false;
    } else if (typeof v === "string") {
      text += v.length;
      if (text > MAX_JSON_TEXT) return false;
    } else if (Array.isArray(v)) {
      for (const x of v as unknown[]) stack.push([x, depth + 1]);
    } else if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      for (const [k, x] of Object.entries(v)) {
        text += k.length;
        stack.push([x, depth + 1]);
      }
    } else return false;
  }
  return true;
}
const BoundedJson = z.custom<Json>(boundedJson, {
  message: `JSON of at most ${String(MAX_JSON_DEPTH)} levels, ${String(MAX_JSON_NODES)} values and 1 MiB of text`,
});

const Event = z
  .object({
    seq: z.number().int().min(1),
    axis: z.enum(["authorization", "execution", "verification"]),
    // a status of its axis (checked against the axis in the receipt's rules)
    from: z.string().min(1).max(32),
    to: z.string().min(1).max(32),
    actor: z.object({ kind: z.enum(["user", "agent", "system"]), id: Uuid.nullable() }).strict(),
    // a name the server gives (`dispatch`, `claim_jobs`, `token_expiry`), never text of a person
    source: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    reason: freeText(500).nullable(),
    occurred_at: OutRfc3339,
  })
  .strict()
  // a person has an id; the system and the key of an agent may have none to show
  .refine((e) => e.actor.kind !== "user" || e.actor.id !== null, {
    message: "an event of a person names the person",
    path: ["actor", "id"],
  });

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const own = (o: Record<string, unknown> | null, key: string): unknown =>
  o !== null && Object.hasOwn(o, key) ? o[key] : undefined;
/**
 * The `http_check` an approved snapshot declares: `payload.verification` of a
 * `levyrail.action.v1` snapshot whose payload is a `levyrail.http_request.v1` (ADR-006 §2.8,
 * docs/lev-013/spec.md §4). Null when the snapshot declares none, or not in that shape.
 */
function declaredHttpCheck(snapshot: { schema: string; content: unknown }): {
  url: string;
  status: number;
  body_contains: boolean;
  body_sha256: boolean;
  eligible: boolean;
} | null {
  const content = record(snapshot.content);
  if (
    snapshot.schema !== "levyrail.action.v1" ||
    own(content, "payload_schema") !== "levyrail.http_request.v1"
  )
    return null;
  const payload = record(own(content, "payload"));
  const v = record(own(payload, "verification"));
  const expect = record(own(v, "expect"));
  const url = own(v, "url");
  const status = own(expect, "status");
  if (own(v, "check") !== "http_check" || typeof url !== "string" || typeof status !== "number")
    return null;
  const body_contains = own(expect, "body_contains") !== undefined;
  const body_sha256 = own(expect, "body_sha256") !== undefined;
  const target = own(payload, "url");
  const name = typeof target === "string" ? hostName(target) : null;
  return {
    url,
    status,
    body_contains,
    body_sha256,
    eligible: name !== null && name === hostName(url) && (body_contains || body_sha256),
  };
}

/**
 * The host name a check is compared on (ADR-006 §7.2 item 1): the WHATWG host name without the port,
 * one trailing dot removed; null for an IP literal, `localhost` or a single label, which never match.
 */
function hostName(href: string): string | null {
  let name: string;
  try {
    name = new URL(href).hostname;
  } catch {
    return null;
  }
  if (name.endsWith(".")) name = name.slice(0, -1);
  if (!name.includes(".") || name.startsWith("[") || /^[0-9.]+$/.test(name)) return null;
  if (name === "localhost" || name.endsWith(".localhost")) return null;
  return name;
}

const ENDED = ["DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"];
/** Execution steps of the worker and the sweeps: always the system as the actor. */
const SYSTEM_SOURCES: readonly string[] = ["dispatch", "reconcile", "claim_jobs", "token_expiry"];
const OUTCOME = { SUCCEEDED: "succeeded", FAILED: "failed", UNKNOWN: "unknown" } as const;
type Outcome = (typeof OUTCOME)[keyof typeof OUTCOME];
interface Replayed {
  authorization: string;
  execution: string;
  verification: string;
  /** Execution entered DISPATCHING. */
  dispatched: boolean;
  /** What the dispatch of a managed action recorded for its attempt; null: nothing (yet). */
  attemptOutcome: Outcome | null;
  /** The outcome the event of a customer's report moved the execution to; null: no such event. */
  reported: Outcome | null;
}
/**
 * Replays the events in order, as the database accepted them, and reports each one it would have
 * refused. The three axes are replayed together, because a step depends on the other axes at
 * that moment (hard rule 4: nothing executes before it is authorized; rule 6: nothing is verified
 * before it succeeded; rule 5: an UNKNOWN outcome is left only by a read-back or a person).
 */
function replay(
  r: {
    execution_mode: "managed" | "delegated";
    target: { kind: string };
    policy: { decision: string };
    authorization: { approval: { decision: string; approver: { user_id: string } } | null };
    execution: { report: { late: boolean } | null };
    events: z.infer<typeof Event>[];
  },
  fail: (path: (string | number)[], message: string) => void,
): Replayed {
  const managed = r.execution_mode === "managed";
  const { decision } = r.policy;
  const s: Replayed = {
    authorization: "PENDING",
    execution: "NOT_STARTED",
    verification: "NOT_CHECKED",
    dispatched: false,
    attemptOutcome: null,
    reported: null,
  };
  let closed = false;
  let authorizationEvents = 0;
  const person = (e: z.infer<typeof Event>) => e.actor.kind === "user" && e.actor.id !== null;
  const system = (e: z.infer<typeof Event>) => e.actor.kind === "system";

  /** Why the database refuses this step now; null when it accepts it. */
  const refused = (e: z.infer<typeof Event>): string | null => {
    const { to, source } = e;
    if (e.axis === "verification") {
      if (source !== "verifier" || !system(e))
        return "a verification is the system's, written by the verifier";
      return ["VERIFIED", "FAILED", "UNKNOWN"].includes(to) && s.execution === "SUCCEEDED"
        ? null
        : "a verification is of an execution that SUCCEEDED";
    }
    if (closed) return "a closed action takes only verification events";
    if (e.axis === "authorization") {
      if (s.authorization === "PENDING") {
        if (to === "AUTHORIZED")
          return source === "policy"
            ? decision === "ALLOW" && system(e) && authorizationEvents === 0
              ? null
              : "the policy authorizes only its own ALLOW, as the system and as the first step"
            : decision === "REQUIRE_APPROVAL" &&
                person(e) &&
                r.authorization.approval?.decision === "approve" &&
                e.actor.id === r.authorization.approval.approver.user_id
              ? null
              : "the person of the approve row authorizes what the policy left to a person";
        if (to === "DENIED")
          return source === "policy" && system(e) && decision === "DENY"
            ? null
            : "only the policy denies, as the system, with its DENY";
        if (["REJECTED", "EXPIRED", "CANCELLED"].includes(to)) {
          if (decision !== "REQUIRE_APPROVAL")
            return "the first step of a decided action is the policy's decision";
          // an approve row is written with its AUTHORIZED event, a reject row by its person
          if (to === "REJECTED")
            return person(e) && e.actor.id === r.authorization.approval?.approver.user_id
              ? null
              : "the person of the reject row rejects";
          return r.authorization.approval === null
            ? null
            : "an approval is followed by AUTHORIZED or REJECTED, nothing else";
        }
        return "not a step out of PENDING";
      }
      if (s.authorization === "AUTHORIZED")
        return ["INVALIDATED", "CANCELLED", "EXPIRED"].includes(to) &&
          ["NOT_STARTED", "QUEUED"].includes(s.execution)
          ? null
          : "an authorization is withdrawn only before dispatch";
      return "a final authorization status";
    }
    // The worker's own steps are the system's: a person or a key never writes them (migration 0028
    // checks who may leave each status; the source says which step it is).
    if (SYSTEM_SOURCES.includes(source) && !system(e))
      return `the source ${source} is the system's`;
    const authorized = s.authorization === "AUTHORIZED";
    switch (s.execution) {
      case "NOT_STARTED":
        // (only a CMS post is queued for dispatch: 0028, and `check_publish_attempt` of 0024)
        if (to === "QUEUED" && managed && r.target.kind === "cms_post")
          return authorized ? null : "an action is queued only while AUTHORIZED";
        if (to === "DISPATCHING" && !managed)
          return authorized && source === "token"
            ? null
            : "a delegated action starts by its token, only while AUTHORIZED";
        return "not a step out of NOT_STARTED";
      case "QUEUED":
        if (to === "NOT_STARTED") return null;
        if (to === "DISPATCHING")
          return authorized && source === "dispatch"
            ? null
            : "an action is dispatched by the dispatch, only while AUTHORIZED";
        return "not a step out of QUEUED";
      case "DISPATCHING": {
        if (to !== "SUCCEEDED" && to !== "FAILED" && to !== "UNKNOWN")
          return "not a step out of DISPATCHING";
        // Who can say how a dispatch ended: the dispatch itself (managed) or the customer's
        // report (delegated). Without either, a lost worker (`claim_jobs`) or an expired or
        // revoked token (`token_expiry`) leaves the outcome UNKNOWN, never guessed.
        const by = managed ? "dispatch" : "report";
        const lost = managed ? "claim_jobs" : "token_expiry";
        // A report that came after the token expired or was revoked concludes nothing: it can
        // only leave the outcome UNKNOWN (ADR-007 §2.5, "goes to, or stays, UNKNOWN").
        if (source === "report" && !managed && r.execution.report?.late === true)
          return to === "UNKNOWN" ? null : "a late report never concludes an outcome";
        return source === by || (source === lost && to === "UNKNOWN")
          ? null
          : `a ${r.execution_mode} dispatch ends by ${by}, or UNKNOWN by ${lost}`;
      }
      case "UNKNOWN": {
        // ADR-001c §1, ADR-007 §2.4: never a second attempt, a timer or a late report.
        if (to === "SUCCEEDED" && source === "reconcile") return null;
        const decided =
          to === "FAILED"
            ? "confirmed_not_written"
            : to === "SUCCEEDED" && !managed
              ? "confirmed_executed"
              : null;
        return decided !== null && source === "operator" && person(e) && e.reason === decided
          ? null
          : "an UNKNOWN outcome is left only by a read-back that found the effect or by a person's recorded decision";
      }
      default:
        return "a final execution status";
    }
  };

  r.events.forEach((e, i) => {
    const known: readonly string[] = {
      authorization: AUTHORIZATION_STATUS_VALUES,
      execution: EXECUTION_STATUS_VALUES,
      verification: VERIFICATION_STATUS_VALUES,
    }[e.axis];
    // (`from` is the status the axis was in, so only `to` can be a status it has not)
    if (!known.includes(e.to)) fail(["events", i, "to"], `a status of the ${e.axis} axis`);
    if (e.from !== s[e.axis])
      fail(["events", i, "from"], `an event leaves the status its axis was in (${s[e.axis]})`);
    const why = refused(e);
    if (why !== null) fail(["events", i, "to"], why);
    if (e.axis === "authorization") authorizationEvents += 1;
    if (e.axis === "execution") {
      if (s.execution === "DISPATCHING" && Object.hasOwn(OUTCOME, e.to)) {
        const outcome = OUTCOME[e.to as keyof typeof OUTCOME];
        if (e.source === "dispatch") s.attemptOutcome = outcome;
        if (e.source === "report") s.reported = outcome;
      }
      if (e.to === "DISPATCHING") s.dispatched = true;
    }
    s[e.axis] = e.to;
    // Closed once (0028): execution concluded, or the action ended before it started.
    closed ||=
      s.execution === "SUCCEEDED" ||
      s.execution === "FAILED" ||
      (s.execution === "NOT_STARTED" && ENDED.includes(s.authorization));
  });
  return s;
}

export const ActionReceiptV1 = z
  .object({
    schema: z.literal("levyrail.receipt.v1"),
    /** `rcpt_<action_id>`: one receipt per action. */
    receipt_id: z
      .string()
      .regex(/^rcpt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    action_id: Uuid,
    workflow_id: Uuid.nullable(),
    type: ActionTypeName,
    execution_mode: z.enum(EXECUTION_MODES),
    /** Proposed with a sandbox key (ADR-014 §2.6): always present, `false` for every other action. */
    sandbox: z.boolean(),
    evidence_level: z.enum(EVIDENCE_LEVELS).nullable(),
    target: Target,
    snapshot: z
      .object({
        schema: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/),
        hash: Hash,
        // null when the content was erased (`erased_at`, ADR-010 §2.5); the hash stays
        content: BoundedJson,
        /**
         * When the org's content was erased (spec §3.2); an absent key is read as null. Then `content`
         * is null and every result's `evidence` is null; the hash, the verdicts and the statuses stay.
         * Only this key says "erased": a JSON the customer sent that looks like a tombstone is content.
         */
        erased_at: OutRfc3339.nullable().optional(),
      })
      .strict(),
    policy: Policy,
    authorization: z
      .object({
        status: z.enum(AUTHORIZATION_STATUS_VALUES),
        expires_at: OutRfc3339,
        approval: Approval.nullable(),
      })
      .strict(),
    execution: z
      .object({
        status: z.enum(EXECUTION_STATUS_VALUES),
        closed_at: OutRfc3339.nullable(),
        reconciliation_pending: z.boolean(),
        manual_check_required: z.boolean(),
        attempts: z
          .array(
            z
              .object({
                attempt_no: z.number().int().min(1),
                started_at: OutRfc3339,
                outcome: z.enum(["succeeded", "failed", "unknown"]).nullable(),
              })
              .strict(),
          )
          .max(100),
        /** The customer's report of a delegated action; null before one. */
        report: z
          .object({
            outcome: z.enum(["succeeded", "failed", "unknown"]),
            late: z.boolean(),
            external_action_id: AsciiId.nullable(),
            reported_at: OutRfc3339,
          })
          .strict()
          .nullable(),
        /** The one execution token of a delegated action; null before one. */
        token: z
          .object({
            issued_at: OutRfc3339,
            expires_at: OutRfc3339,
            state: z.enum(["live", "redeemed", "expired", "revoked"]),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    verification: z
      .object({
        status: z.enum(VERIFICATION_STATUS_VALUES),
        /**
         * The checks that were planned for what was approved (migration 0015, docs/lev-013/spec.md
         * §5a): the two WordPress checks for a managed action, those of the adapter's plan for a
         * delegated one. Empty: this action cannot be verified. `VERIFIED` is every one of them
         * passing.
         */
        planned_checks: z
          .array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/))
          .max(8)
          .refine((c) => new Set(c).size === c.length, { message: "a check is planned once" }),
        /** The rows the latest verification cites, by check then result id; empty before one. */
        results: z.array(z.union([VerificationResult, undoReadbackResult, ErasedResult])).max(50),
        /**
         * "Reported done, but the read-back does not see it" (LEV-021, f8 spec §5): who claimed the
         * success (`report`: the customer's result report; `dispatch`: Levyrail's own executor) and
         * when the mismatch was first recorded. Set only while the latest verification is `FAILED`
         * on an execution that `SUCCEEDED`; a later run that is not `FAILED` makes it null again
         * (the stored row stays as history). Additive: absent on an older receipt, read as null.
         */
        mismatch: z
          .object({ claimed_by: z.enum(["report", "dispatch"]), recorded_at: OutRfc3339 })
          .strict()
          .nullable()
          .optional(),
      })
      .strict(),
    cost: CostV1,
    /**
     * VAT information (ADR-012): the block, `{ status: "pending" }` between settlement and the first
     * block, or null (no facts, or the action never executed). Additive: a receipt from before the
     * route that fills it has no `vat`, and a client reads an absent one as null.
     */
    vat: ReceiptVat.nullable().optional(),
    /**
     * Of an `x402.payment` action: the payment, the limit that applied and what was reported (ADR-009
     * §2.7). `null` for every other type; absent on a receipt that predates it (read as `null`).
     */
    x402: ReceiptX402.nullable().optional(),
    events: z.array(Event).max(1000),
    /**
     * The signatures of this action's receipt versions and, when there is none, why (ADR-018 §4,
     * §7; spec §6.6d). `planned`: absent until the worker signs on production, then both present.
     */
    signatures: ReceiptSignatures.optional(),
    unsigned_reason: UnsignedReason.nullable().optional(),
    /**
     * Where each signature sits in a day's Merkle tree and that tree's record on chain (ADR-023
     * §4.1; spec §6.6e). `planned`: absent until production anchors on mainnet; only with
     * `signatures`.
     */
    anchors: ReceiptAnchors.optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const fail = (path: (string | number)[], message: string) => {
      ctx.addIssue({ code: "custom", message, path });
    };
    checkSigningFields(r, fail);
    checkAnchorFields(r, fail);
    // A test-network payment is never signed, and only it says so (spec §4.14a).
    if (r.unsigned_reason === "test_network" && r.x402?.testnet !== true)
      fail(["unsigned_reason"], "test_network is the reason of a test-network x402 payment only");
    if (r.x402?.testnet === true && (r.signatures?.length ?? 0) > 0)
      fail(["signatures"], "a test-network x402 payment is never signed");
    if (r.receipt_id !== `rcpt_${r.action_id}`) fail(["receipt_id"], "rcpt_ and the action id");

    // The shape of the action follows its mode (ADR-006 §2.7, ADR-007 §2.2).
    if (r.target.kind === "cms_post" && r.execution_mode !== "managed")
      fail(["execution_mode"], "an action with a CMS target is managed");
    const unpublish = r.type === "cms.unpublish_post";
    if ((r.target.kind === "cms_post") !== (r.type === "cms.publish_post" || unpublish))
      fail(
        ["type"],
        "a CMS target is the target of cms.publish_post and its undo, and of no other action",
      );
    if (r.execution_mode === "delegated") {
      if (r.workflow_id !== null) fail(["workflow_id"], "a delegated action has no workflow");
      if (r.execution.attempts.length > 0)
        fail(["execution", "attempts"], "a delegated action has no dispatch attempts");
    }
    if (r.execution_mode === "managed") {
      if (r.execution.report !== null)
        fail(["execution", "report"], "a managed action has no customer report");
      if (r.execution.token !== null)
        fail(["execution", "token"], "a managed action has no execution token");
    }

    // The decision of the policy and what followed (ADR-008 §2.2).
    const { decision } = r.policy;
    if ((decision === "DENY") !== (r.authorization.status === "DENIED"))
      fail(["authorization", "status"], "an action is DENIED exactly when the policy decided DENY");
    if (decision !== "REQUIRE_APPROVAL" && r.authorization.approval !== null)
      fail(["authorization", "approval"], "a decision of the policy needs no person");
    // An approval is bound to the snapshot it was given for (hard rule 4).
    if (
      r.authorization.approval !== null &&
      r.authorization.approval.snapshot_hash !== r.snapshot.hash
    )
      fail(["authorization", "approval", "snapshot_hash"], "the approval is of this snapshot");

    // What authorizes an action, and what an authorization lets happen (ADR-008 §2.2, 0028):
    // AUTHORIZED rests on an approve row of this snapshot or on a recorded ALLOW, never on neither.
    const { status: authz, approval } = r.authorization;
    const exec = r.execution.status;
    // (an approval exists only for a REQUIRE_APPROVAL, and it is an `approve` unless REJECTED)
    if (
      (authz === "AUTHORIZED" || authz === "INVALIDATED") &&
      decision !== "ALLOW" &&
      approval === null
    )
      fail(
        ["authorization", "status"],
        "AUTHORIZED rests on an approve row of this snapshot, or on a policy ALLOW and no person",
      );
    if ((authz === "REJECTED") !== (approval?.decision === "reject"))
      fail(["authorization", "status"], "an action is REJECTED exactly when a person rejected it");
    if (authz === "PENDING" && (decision !== "REQUIRE_APPROVAL" || approval !== null))
      fail(["authorization", "status"], "PENDING waits for a person who has not answered");
    if (exec !== "NOT_STARTED" && exec !== "QUEUED" && authz !== "AUTHORIZED")
      fail(["execution", "status"], "an action executes only while it is AUTHORIZED");
    // Closed once: when execution concluded (SUCCEEDED, FAILED) or the action ended before it
    // started (migration 0028, `closed_at`); never while an outcome is UNKNOWN or still open.
    const ended = ["DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"].includes(authz);
    const closed = exec === "SUCCEEDED" || exec === "FAILED" || (exec === "NOT_STARTED" && ended);
    if ((r.execution.closed_at !== null) !== closed)
      fail(
        ["execution", "closed_at"],
        "closed exactly when execution concluded or the action ended before it started",
      );
    // An unknown outcome is open and needs a person or a read-back: exactly one of the two flags
    // says which (ADR-001c); no other action has either (hard rule 5).
    const { reconciliation_pending: pending, manual_check_required: manual } = r.execution;
    if (exec === "UNKNOWN" ? pending === manual : pending || manual)
      fail(
        ["execution", "manual_check_required"],
        "an UNKNOWN outcome is either being reconciled or waits for a person; no other action is",
      );
    // Only an authorized action of a managed demo can be queued, and a queued action can still be
    // withdrawn (0028).
    if (exec === "QUEUED") {
      if (r.execution_mode !== "managed")
        fail(["execution", "status"], "only a managed action is queued");
      if (!["AUTHORIZED", "INVALIDATED", "CANCELLED", "EXPIRED"].includes(authz))
        fail(["execution", "status"], "an action is queued while authorized, or withdrawn after");
    }
    // Nothing is held for an action that was refused or withdrawn before it ran (hard rule 7), on
    // any line but one: the workflow's generation (ADR-004b §5) is held or not on its own account,
    // whatever this action did. Every other kind, a kind added later too, stays under the rule
    // (the action's own line is `action` or, for a managed CMS post, `publish`; ADR-007 §2.6).
    if (
      ["DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"].includes(authz) &&
      (exec === "NOT_STARTED" || exec === "QUEUED")
    )
      r.cost.lines.forEach((line, i) => {
        if (
          line.kind !== "generation" &&
          (line.cost_status === "RESERVED" || line.cost_status === "PENDING")
        )
          fail(
            ["cost", "lines", i, "cost_status"],
            "nothing is held for an action that did not run",
          );
      });

    // The customer's report and the token of a delegated action (ADR-007 §2.3, §2.5, §4.7).
    const { report, token } = r.execution;
    if (r.execution_mode === "delegated") {
      if (exec !== "NOT_STARTED" && exec !== "QUEUED" && token === null)
        fail(["execution", "token"], "an action that started was given its token");
      if (token !== null && exec === "NOT_STARTED")
        fail(["execution", "token"], "the token is issued as the action starts");
      if (report !== null && token === null)
        fail(["execution", "report"], "a report is made with the token");
    }
    if (report !== null) {
      // A report moves the token out of `live` (ADR-007 §2.5). It is the customer's word: the
      // action has an evidence level, `self_reported` at least (which also means that it is not
      // DISPATCHING: an action that has not concluded has none).
      if (token?.state === "live")
        fail(["execution", "token", "state"], "a report redeems the token");
      if (r.evidence_level === null)
        fail(["evidence_level"], "a report is the customer's word: at least self_reported");
      const settled = {
        succeeded: ["SUCCEEDED"],
        failed: ["FAILED"],
        unknown: ["UNKNOWN", "SUCCEEDED", "FAILED"],
      }[report.outcome];
      if (!report.late && !settled.includes(exec))
        fail(["execution", "status"], "the status is the outcome the customer reported");
    }
    // An outcome left UNKNOWN by the expiry of the token means the token is no longer usable.
    if (token?.state === "live" && r.events.some((e) => e.source === "token_expiry"))
      fail(["execution", "token", "state"], "the expiry of a token leaves it expired or revoked");
    if (token !== null && Date.parse(token.issued_at) >= Date.parse(token.expires_at))
      fail(["execution", "token", "expires_at"], "a token expires after it was issued");

    // Who saw the outcome (ADR-007 §2.8; `action_evidence_level` of migration 0024, first rule
    // that applies): `verified`; `observed` when the outcome is Levyrail's own sight (the last
    // execution event is a `dispatch` or a `reconcile`); `self_reported` when it is the customer's
    // report or a person's decision, or a (late) report exists beside it; otherwise none.
    const lastExecution = r.events.findLast((e) => e.axis === "execution");
    const concluded = exec === "SUCCEEDED" || exec === "FAILED";
    const expectedLevel =
      r.verification.status === "VERIFIED" && exec === "SUCCEEDED"
        ? "verified"
        : concluded && ["dispatch", "reconcile"].includes(lastExecution?.source ?? "")
          ? "observed"
          : (concluded || exec === "UNKNOWN") &&
              (["report", "operator"].includes(lastExecution?.source ?? "") || report !== null)
            ? "self_reported"
            : null;
    if (r.evidence_level !== expectedLevel)
      fail(
        ["evidence_level"],
        "verified; else observed when the last execution event is Levyrail's own (dispatch, reconcile); else self_reported beside a report or a person's decision; else none",
      );

    // The axes and the evidence level (rule 6, ADR-007 §2.8).
    for (const p of evidenceProblems(
      { execution: r.execution.status, verification: r.verification.status },
      r.evidence_level,
      ["verification", "status"],
    ))
      fail(p.path, p.message);
    const { status, results, planned_checks } = r.verification;
    if (status === "NOT_CHECKED" && results.length > 0)
      fail(["verification", "results"], "nothing was checked, so there is nothing to show");
    // A verification event cites at least one stored row (migration 0015): without one there is
    // no verification to show.
    if (status !== "NOT_CHECKED" && results.length === 0)
      fail(
        ["verification", "results"],
        "a verification rests on the rows it cites, and there is none",
      );
    // An action with nothing planned takes no verification event at all (migration 0034): it stays
    // NOT_CHECKED, so a receipt never says "checked", "failed" or "undecided" for nothing.
    if (status !== "NOT_CHECKED" && planned_checks.length === 0)
      fail(["verification", "planned_checks"], "nothing was planned, so nothing is checked");
    // How the database reads the rows a verification cites (migrations 0015 and 0034,
    // docs/lev-013/spec.md §5a): a check is passed by a `pass` and by no other row of that check,
    // and VERIFIED is every planned check passed with no `fail` anywhere. A row of a check that was
    // not planned does not count towards VERIFIED, but its `fail` still refuses it.
    const failing = results.some((x) => x.result === "fail");
    const passed = new Set<string>(results.filter((x) => x.result === "pass").map((x) => x.check));
    const held = new Set<string>(results.filter((x) => x.result !== "pass").map((x) => x.check));
    const everyPlannedCheckPassed = planned_checks.every((c) => passed.has(c) && !held.has(c));
    if (status === "VERIFIED") {
      if (failing) fail(["verification", "results"], "a failing result stops VERIFIED");
      if (!everyPlannedCheckPassed)
        fail(["verification", "planned_checks"], "VERIFIED is every planned check passing");
    }
    if (status === "UNKNOWN" && everyPlannedCheckPassed)
      fail(["verification", "status"], "every planned check passed: that is VERIFIED, not UNKNOWN");
    if (new Set(results.map((x) => x.result_id)).size !== results.length)
      fail(["verification", "results"], "a result is shown once");
    if (status === "FAILED" && !results.some((x) => x.result === "fail"))
      fail(["verification", "results"], "FAILED rests on a failing result");
    if (status === "UNKNOWN" && results.some((x) => x.result === "fail"))
      fail(["verification", "results"], "a failing result makes it FAILED, not UNKNOWN");

    // The mismatch of LEV-021 (f8 §5): only on a FAILED read of a SUCCEEDED execution, and it
    // names the claim this receipt shows: a report of success, or Levyrail's own dispatch.
    const mismatch = r.verification.mismatch ?? null;
    if (mismatch !== null) {
      if (status !== "FAILED" || exec !== "SUCCEEDED")
        fail(
          ["verification", "mismatch"],
          "a mismatch is shown only while the latest verification is FAILED on an execution that SUCCEEDED",
        );
      const claimed =
        mismatch.claimed_by === "report"
          ? report?.outcome === "succeeded"
          : r.events.some(
              (e) => e.axis === "execution" && e.to === "SUCCEEDED" && e.source === "dispatch",
            );
      if (!claimed)
        fail(
          ["verification", "mismatch", "claimed_by"],
          "the claim is a report of success, or a dispatch that succeeded",
        );
    }

    // Erased content (ADR-010 §2.5): no content and no evidence, together, and nothing in between.
    const erased = r.snapshot.erased_at != null;
    if (erased && r.snapshot.content !== null)
      fail(["snapshot", "content"], "an erased action shows no content");
    results.forEach((x, i) => {
      if (erased !== (x.evidence === null))
        fail(
          ["verification", "results", i, "evidence"],
          erased
            ? "the content was erased: a result keeps its verdict and no evidence"
            : "evidence is null only when the content was erased",
        );
    });

    // What was planned is what the action is (hard rule 6, docs/lev-013/spec.md §5a): a managed
    // WordPress action is verified by the two WordPress reads, both, and by nothing else, so a
    // receipt cannot be VERIFIED on a plan that never read the post back. Its undo is verified by
    // the read-back alone (ADR-020 §3.2).
    if (unpublish && !(planned_checks.length === 1 && planned_checks[0] === "rest_readback"))
      fail(
        ["verification", "planned_checks"],
        "the undo of a WordPress post plans one check: rest_readback",
      );
    if (
      r.target.kind === "cms_post" &&
      !unpublish &&
      !(
        planned_checks.length === 2 &&
        planned_checks.includes("rest_readback") &&
        planned_checks.includes("public_url")
      )
    )
      fail(
        ["verification", "planned_checks"],
        "a managed WordPress action plans its two checks: rest_readback and public_url",
      );
    // The plan of an action with a generic target is what its approved snapshot declares
    // (docs/lev-013/spec.md §4, §5): the one `http_check`, or nothing, and then it never reaches
    // VERIFIED. The WordPress reads are evidence of a CMS post only.
    const declared = declaredHttpCheck(r.snapshot);
    // (an own key only: a type is never looked up through the prototype)
    const provider = Object.hasOwn(CONNECTOR_TYPE_PROVIDER, r.type)
      ? CONNECTOR_TYPE_PROVIDER[r.type]
      : undefined;
    if (r.type === X402_TYPE) {
      // An x402 payment is read on chain, never by a URL (ADR-019 §2.1): its plan is its one
      // `chain_payment`, or nothing where the check does not run (spec §4.14a).
      if (!(
        planned_checks.length === 0 ||
        (planned_checks.length === 1 && planned_checks[0] === "chain_payment")
      ))
        fail(
          ["verification", "planned_checks"],
          "an x402 payment plans its one chain_payment, or nothing",
        );
    } else if (r.target.kind === "generic" && provider !== undefined) {
      // A connector action is read once, by its provider, with the customer's read-only key
      // (F1 §4): its plan is that one `connector_read`, never a URL the agent declared.
      if (!(planned_checks.length === 1 && planned_checks[0] === "connector_read"))
        fail(
          ["verification", "planned_checks"],
          "a connector action plans its one connector_read, and nothing else",
        );
    } else if (
      r.target.kind === "generic" &&
      !(erased
        ? // the declared check was in the content that is gone: the plan is still at most that one check
          planned_checks.length === 0 ||
          (planned_checks.length === 1 && planned_checks[0] === "http_check")
        : declared === null
          ? planned_checks.length === 0
          : // ADR-006 §7.2 item 2: an eligible check is planned; an ineligible one is not, unless the
            // action was proposed before amendment A1 (its stored plan is never rewritten, item 6)
            (planned_checks.length === 1 && planned_checks[0] === "http_check") ||
            (!declared.eligible && planned_checks.length === 0))
    )
      fail(
        ["verification", "planned_checks"],
        "a generic action plans the http_check its approved snapshot declares (none when it cannot verify), and nothing else",
      );
    // A connector read is evidence of the provider the action's type is read from, and only of a
    // connector action (Gmail has no read: it is never verified, F1 §4b).
    results.forEach((x, i) => {
      if (x.check !== "connector_read" || x.evidence === null) return;
      if (provider === undefined || x.evidence.provider !== provider)
        fail(
          ["verification", "results", i, "evidence", "provider"],
          "a connector read is of the provider of the action's type",
        );
    });
    // A chain read is evidence only of an x402 payment, on its network; a pass is a transfer of
    // the approved wallet, payee, asset and amount (ADR-019 §2.1: against the snapshot, never the
    // report).
    results.forEach((x, i) => {
      if (x.check !== "chain_payment" || x.evidence === null) return;
      const e = x.evidence;
      const at = (k: string) => ["verification", "results", i, "evidence", k];
      const pay = r.x402;
      if (r.type !== X402_TYPE || pay == null) {
        fail(at("network"), "a chain read is evidence of an x402 payment only");
        return;
      }
      if (e.network !== pay.network) fail(at("network"), "a chain read is on the approved network");
      if ((e.transaction === null) !== (pay.reported === null))
        fail(at("transaction"), "the transaction is the reported one, or none without a report");
      if (x.result === "fail" && !e.failed.includes("failed_transaction")) {
        // A fail is a bound transfer of the approved wallet whose own evidence shows the
        // difference it names, and only that (ADR-019a §3a.2, §3a.4).
        if (e.payer !== pay.wallet)
          fail(at("payer"), "a fail is a transfer of the approved wallet");
        if (e.failed.includes("amount") !== (e.amount !== pay.amount))
          fail(at("amount"), "amount is named exactly when it differs from the approval");
        if (e.failed.includes("payee") !== (e.payee !== pay.pay_to))
          fail(at("payee"), "payee is named exactly when it differs from the approval");
      }
      if (x.result !== "pass") return;
      for (const [k, approved] of [
        ["payer", pay.wallet],
        ["payee", pay.pay_to],
        ["asset", pay.asset],
        ["amount", pay.amount],
      ] as const)
        if (e[k] !== approved) fail(at(k), "a pass is a transfer of what was approved");
    });
    // An `http_check` is evidence only of the check that was approved: the URL and the
    // expectations the snapshot declared, not those of another read.
    results.forEach((x, i) => {
      if (x.check !== "http_check" || x.result === "unknown" || x.evidence === null) return;
      const e = x.evidence;
      if (declared === null || e.url !== declared.url)
        fail(
          ["verification", "results", i, "evidence", "url"],
          "a pass or a fail read the URL the approved snapshot declared for the check",
        );
      else if (
        e.expected.status !== declared.status ||
        e.expected.body_contains !== declared.body_contains ||
        e.expected.body_sha256 !== declared.body_sha256
      )
        fail(
          ["verification", "results", i, "evidence", "expected"],
          "a pass or a fail checked the expectations the approved snapshot declared",
        );
    });

    // The WordPress read-back passes only for this post, published, with the approved content (the
    // worker computes the three checks from exactly these values); an undo's only for this post, a
    // draft, changed in a later second than its attempt started.
    results.forEach((x, i) => {
      if (x.check !== "rest_readback" || x.evidence === null) return;
      const e = x.evidence;
      if ("token_at" in e !== unpublish)
        fail(
          ["verification", "results", i, "evidence"],
          "a read-back is of its action: an undo's has token_at, a publish's has not",
        );
      if (x.result !== "pass") return;
      if ("token_at" in e) {
        const token = e.token_at === null ? NaN : Date.parse(e.token_at);
        const began = Date.parse(r.execution.attempts.at(-1)?.started_at ?? "");
        if (
          r.target.kind !== "cms_post" ||
          e.post_id !== r.target.post_id ||
          e.status !== "draft" ||
          e.modified_gmt === null ||
          token !== Math.floor(began / 1000) * 1000 ||
          Date.parse(`${e.modified_gmt}Z`) <= token
        )
          fail(
            ["verification", "results", i, "result"],
            "a pass read this post back, a draft, changed after the undo's attempt started",
          );
        return;
      }
      if (
        r.target.kind !== "cms_post" ||
        e.post_id !== r.target.post_id ||
        e.status !== "publish" ||
        e.content_hash === null ||
        e.content_hash !== e.expected_content_hash
      )
        fail(
          ["verification", "results", i, "result"],
          "a pass read this post back, published, with the content that was approved",
        );
    });

    // The events are the history behind the statuses, and the schema replays them as the
    // database accepted them (`apply_action_event` of 0028, `check_action_event_evidence` of 0031,
    // ADR-007 §2.3 to §2.5 for a delegated action): numbered 1, 2, 3 with none missing, each one a
    // step the database allows in the state the three axes were in at that moment.
    r.events.forEach((e, i) => {
      if (e.seq !== i + 1)
        fail(["events", i, "seq"], "events are numbered 1, 2, 3, with none missing");
    });
    const end = replay(r, fail);
    const shown = { authorization: authz, execution: exec, verification: status };
    for (const axis of ["authorization", "execution", "verification"] as const)
      if (end[axis] !== shown[axis])
        fail(
          ["events"],
          `the events of the ${axis} axis end at ${shown[axis]}, not at ${end[axis]}`,
        );

    // The attempt of a managed action is recorded as it enters DISPATCHING, in the same
    // transaction (hard rule 5: the attempt before the call), and execution never enters
    // DISPATCHING twice: there is never a second attempt, so a receipt cannot show a resend.
    if (r.execution_mode === "managed") {
      const { attempts } = r.execution;
      if (attempts.length !== (end.dispatched ? 1 : 0))
        fail(
          ["execution", "attempts"],
          "one attempt exactly when the action was dispatched, and never a second one",
        );
      attempts.forEach((a, i) => {
        if (a.attempt_no !== i + 1)
          fail(["execution", "attempts", i, "attempt_no"], "attempts are numbered 1, 2, 3");
        if (a.outcome !== end.attemptOutcome)
          fail(
            ["execution", "attempts", i, "outcome"],
            "the outcome of the attempt is the one its dispatch recorded, or none",
          );
      });
    }
    // A report that was on time is the event that left DISPATCHING, and says the same outcome.
    if (r.execution_mode === "delegated") {
      // (a late report may be the event that left DISPATCHING too, but only for UNKNOWN: replay)
      if (report === null ? end.reported !== null : !report.late && end.reported === null)
        fail(["execution", "report"], "a report on time is the event that left DISPATCHING");
      if (report !== null && !report.late && end.reported !== report.outcome)
        fail(["execution", "report", "outcome"], "the event of the report says its outcome");
    }
  });
export type ActionReceiptV1 = z.infer<typeof ActionReceiptV1>;
