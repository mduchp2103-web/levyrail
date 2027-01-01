// Delegated mode, API layer (docs/api-spec-v1.md §4; ADR-006 to ADR-008; docs/lev-012/spec.md).
// A5a: `POST /v1/actions` with a generic body. The database work is `proposeGenericAction`; this
// file reads the credential, checks the shape and maps each refusal to its problem code.
import { type ProblemCode, parseAgentIdempotencyKey } from "@levyrail/contracts";
import type {
  ProposeGenericActionRequest,
  ProposeGenericActionResponse,
} from "@levyrail/contracts/api";
import {
  customAdapter,
  cmsPublishAdapter,
  cmsUnpublishAdapter,
  createRegistry,
  httpRequestAdapter,
} from "@levyrail/actions-core";
import {
  discordPostMessageAdapter,
  gmailSendMessageAdapter,
  mailchimpCreateCampaignAdapter,
  notionCreatePageAdapter,
  notionArchivePageAdapter,
  notionUpdatePageAdapter,
  searchConsoleSubmitSitemapAdapter,
  shopifyPublishArticleAdapter,
  shopifyPublishProductAdapter,
  webflowPublishItemAdapter,
  shopifyRefundAdapter,
  slackDeleteMessageAdapter,
  slackPostMessageAdapter,
  stripeRefundAdapter,
  teamsPostMessageAdapter,
  woocommerceCreateProductAdapter,
  woocommerceRefundOrderAdapter,
} from "@levyrail/connectors-verified";
import {
  ActionError,
  KillSwitchActive,
  WalletRefused,
  actions,
  proposeGenericAction,
  secondsToQuotaReset,
  withOrg,
} from "@levyrail/db";
import { buildApprovalMessage } from "@levyrail/notify";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { hasDuplicateKeys } from "../duplicate-keys.js";
import { problemResponse } from "../problems.js";
import { agentPrincipal } from "./agent-principal.js";
import { busyAnswer, databaseBusy } from "./database-busy.js";

/**
 * ADR-006 §2.1: the worker's built-in adapters, plus `x402.payment`, which is delegated only.
 * Exported for the undo route (ADR-020 §3.5), whose `proposeUndo` resolves a delegated reverse here.
 */
export const DEFAULT_REGISTRY = createRegistry([
  cmsPublishAdapter,
  // ADR-020 §3.1: the reverse of `cms.publish_post`, managed and `undo_only`: listed so that
  // `POST /v1/actions` names it `undo_only_type` (amendment A1) and never resolves it.
  cmsUnpublishAdapter,
  httpRequestAdapter,
  customAdapter,
  stripeRefundAdapter,
  shopifyRefundAdapter,
  notionUpdatePageAdapter,
  webflowPublishItemAdapter,
  searchConsoleSubmitSitemapAdapter,
  notionCreatePageAdapter,
  // ADR-020 §3.1: the reverse of `notion.create_page`, marked `undo_only`: `POST /v1/actions`
  // refuses it as `undo_only_type` (amendment A1). Listed for the undo route, which comes later.
  notionArchivePageAdapter,
  // docs/connectors/mailchimp.md: a campaign draft, delegated; the worker reads it back (#1672).
  mailchimpCreateCampaignAdapter,
  shopifyPublishProductAdapter,
  shopifyPublishArticleAdapter,
  slackPostMessageAdapter,
  // ADR-020 §3.1: the reverse of `slack.post_message`, `undo_only` (A1), as `notion.archive_page`.
  slackDeleteMessageAdapter,
  discordPostMessageAdapter,
  teamsPostMessageAdapter,
  woocommerceRefundOrderAdapter,
  woocommerceCreateProductAdapter,
  gmailSendMessageAdapter,
  // api-spec §4.14, ADR-009: the proposal takes the wallet hold in the database (`wallet_hold()`).
  x402PaymentAdapter,
]);
const MAX_OFFER_MS = 7 * 24 * 3_600_000;

/** A body without `workflow_id` that names an action `type`: the generic proposal (spec §4.1). */
export function isGenericProposal(json: unknown): boolean {
  return (
    typeof json === "object" &&
    json !== null &&
    !Array.isArray(json) &&
    !("workflow_id" in json) &&
    "type" in json
  );
}

/**
 * ADR-013 §2.1: may a chat prompt of this proposal carry the approve and reject buttons? The one
 * definition is `buildApprovalMessage(...).buttons` of `packages/notify`: a type of the table
 * whose decisive fields can all be shown in full. Only the type and the payload decide it; the
 * other inputs are placeholders, and a renderer that throws means no buttons.
 */
export function chatButtonsFor(body: ProposeGenericActionRequest): boolean {
  try {
    return buildApprovalMessage({
      promptId: "00000000-0000-4000-8000-000000000000",
      actionType: body.type,
      agentName: "",
      estimate: body.estimate,
      expiresAt: body.expires_at,
      summary: null,
      payload: body.payload,
      dashboardUrl: "https://dashboard.invalid/",
    }).buttons;
  } catch {
    return false;
  }
}

const fail = (c: Context<Env>, code: ProblemCode, detail?: string) =>
  problemResponse(c, code, detail === undefined ? {} : { detail });

/** `400` on the `vat` of a proposal, in the form of a shape error (spec §4.1, §4.13). */
export const vatRefused = (c: Context<Env>, message: string): Response =>
  problemResponse(c, "validation_failed", { errors: [{ path: "$.vat", message }] });

/**
 * `POST /v1/actions`, delegated body. Agent key with `actions:write` (checked by the caller's
 * route); the tenant and the agent come from the key, never the body.
 */
export async function proposeDelegated(
  c: Context<Env>,
  deps: ApiDeps,
  body: ProposeGenericActionRequest,
  rawText: string,
  opts: {
    readonly now: Date;
    readonly dailyActionLimit: number;
    readonly sandboxBudgetLimitMicros?: bigint | undefined;
  },
): Promise<Response> {
  const key = c.get("auth");
  const idem = parseAgentIdempotencyKey(c.req.header("Idempotency-Key"));
  if (!idem.ok) return fail(c, idem.problem.code, idem.problem.detail);
  // Order (spec §4.1): a body that is not valid JSON or fails the shape is 400 before this check;
  // a valid body with a repeated key is then 422 invalid_payload.
  // `JSON.parse` keeps the last of two equal keys: only the raw text still shows the first.
  if (hasDuplicateKeys(rawText)) return fail(c, "invalid_payload", "duplicate key in the body");
  const agentId = key.agentId;
  if (agentId === undefined) return fail(c, "wrong_principal_kind", "needs an agent key");
  try {
    const out = await withOrg(deps.db, key.orgId, async (tx) => {
      const p = await proposeGenericAction(
        tx,
        agentPrincipal(key, agentId),
        {
          idempotencyKey: idem.key,
          type: body.type,
          ...(body.execution_mode === undefined ? {} : { executionMode: body.execution_mode }),
          payload: body.payload,
          estimate: body.estimate,
          // ADR-012 §2.1 and §6: off by default, and then refused, never dropped in silence.
          ...(body.vat === undefined ? {} : { vat: body.vat, refuseVat: deps.vatInfo !== true }),
          expiresAt: new Date(body.expires_at),
          maxExpiresAt: new Date(opts.now.getTime() + MAX_OFFER_MS),
          registry: deps.registry ?? DEFAULT_REGISTRY,
          // ADR-008 §2.5: a switch on the org, the key or the system refuses a new proposal.
          refuseUnderKillSwitch: true,
          dailyActionLimit: opts.dailyActionLimit,
          apiKeyId: key.keyId,
          chatButtons: chatButtonsFor(body),
          // The server's limit of the org's sandbox budget (ADR-014 §2.2), read for a sandbox key only.
          ...(opts.sandboxBudgetLimitMicros === undefined
            ? {}
            : { sandboxBudgetLimitMicros: opts.sandboxBudgetLimitMicros }),
        },
        opts.now,
      );
      const [a] = await tx
        .select()
        .from(actions)
        .where(and(eq(actions.orgId, key.orgId), eq(actions.id, p.actionId)));
      if (a === undefined) throw new Error("proposed action not found");
      const res: ProposeGenericActionResponse = {
        action_id: a.id,
        type: a.type,
        execution_mode: a.executionMode as "managed" | "delegated",
        snapshot_schema: a.snapshotSchema,
        snapshot_hash: a.snapshotHash,
        expires_at: a.expiresAt.toISOString(),
        policy: { version: a.policyVersion, decision: p.decision },
      };
      return { res, created: p.created };
    });
    return c.json(out.res, out.created ? 201 : 200);
  } catch (e) {
    if (e instanceof KillSwitchActive)
      return problemResponse(c, "kill_switch_active", { scope: e.scope });
    // ADR-009 §2.4: `wallet_hold()` refused; nothing was written. `held` only for a day or month.
    if (e instanceof WalletRefused)
      return problemResponse(c, e.code as ProblemCode, {
        ...(e.limit === null ? {} : { limit: e.limit }),
        ...(e.held === null ? {} : { held: e.held.toString() }),
      });
    if (databaseBusy(e)) return busyAnswer(c);
    if (!(e instanceof ActionError)) throw e;
    switch (e.code) {
      case "idempotency_conflict":
        return fail(c, "idempotency_key_mismatch");
      case "expired":
        return fail(c, "invalid_expiry");
      case "invalid_payload":
        if (e.message === "vat_not_available")
          return vatRefused(c, "VAT information is not available");
        // The refusals whose reason is not in the payload itself are named: F1 §5, and a reverse
        // type, which only the undo path proposes (ADR-020 amendment A1).
        return e.message === "account_mismatch" || e.message === "undo_only_type"
          ? fail(c, e.code, e.message)
          : fail(c, e.code);
      case "unknown_action_type":
      case "execution_mode_not_allowed":
      case "budget_unavailable":
      case "budget_exceeded":
      case "budget_blocked":
      case "policy_changed":
      case "sandbox_type_unsupported":
        return fail(c, e.code);
      case "quota_exceeded": {
        // Retry-After is asked from the database, whose clock decides the quota's day.
        let seconds: number;
        try {
          seconds = await secondsToQuotaReset(deps.db);
        } catch (cause) {
          deps.logger?.error("quota reset time unreadable", cause);
          return problemResponse(c, "service_unavailable", { detail: "try again later" });
        }
        return problemResponse(
          c,
          "quota_exceeded",
          { detail: "The daily action quota of this organization is used up." },
          { "Retry-After": String(seconds) },
        );
      }
      default:
        throw e;
    }
  }
}
