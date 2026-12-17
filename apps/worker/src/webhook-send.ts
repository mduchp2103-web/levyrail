import { boundedPostWebhook, type WebhookPostOptions } from "@levyrail/bounded-http";
import { type Db, type Kek, type SendWebhook, claimDueDeliveries, deliver } from "@levyrail/db";

// The sender of outbound webhooks (ADR-028 §2.5, hard rule 5). One pass claims due deliveries (the
// `claimed` row is committed before any request, and is the record of the attempt), sends them
// through `boundedPostWebhook` and writes each answer. It never decides whether to resend: a
// delivery whose outcome is not known is closed `unknown` by `deliver` and nothing claims it again.

export interface WebhookSendReport {
  delivered: number;
  retry: number;
  failed: number;
  unknown: number;
  /** The lease ended and the claim function closed the row first (`lease_lost`). */
  alreadyClosed: number;
  /** A verdict that could not be written: the row stays `claimed` and ends `unknown`. */
  unrecorded: number;
}

export interface WebhookSendDeps {
  readonly db: Db;
  readonly kek: Kek;
  /** The one function that makes a request; `webhookPoster` in production. */
  readonly send: SendWebhook;
  readonly now?: () => Date;
}

/** The poster of this process: the bounded sender with the worker's development settings. */
export function webhookPoster(opts: WebhookPostOptions): SendWebhook {
  return (req) =>
    boundedPostWebhook(
      req.url,
      opts,
      {
        id: req.headers["webhook-id"] ?? "",
        timestamp: req.headers["webhook-timestamp"] ?? "",
        signature: req.headers["webhook-signature"] ?? "",
      },
      req.body,
    );
}

/** Deliveries claimed per pass; they are sent together so none waits out another's deadline. */
export const WEBHOOK_BATCH = 20;

/**
 * One pass. The deliveries of a batch are sent at the same time, each with its own deadline: sent
 * one after the other, 20 slow receivers would outlast the 120-second lease and be closed
 * `lease_lost`. A failure of one never stops the others. The report holds counts only.
 */
export async function sendWebhooks(
  deps: WebhookSendDeps,
  limit: number = WEBHOOK_BATCH,
): Promise<WebhookSendReport> {
  const report: WebhookSendReport = {
    delivered: 0,
    retry: 0,
    failed: 0,
    unknown: 0,
    alreadyClosed: 0,
    unrecorded: 0,
  };
  const now = deps.now ?? (() => new Date());
  const claims = await claimDueDeliveries(deps.db, limit);
  const results = await Promise.allSettled(
    claims.map((c) => deliver(deps.db, deps.kek, c, deps.send, now())),
  );
  for (const r of results) {
    if (r.status === "rejected") report.unrecorded += 1;
    else if (r.value === "delivered") report.delivered += 1;
    else if (r.value === "retry") report.retry += 1;
    else if (r.value === "failed") report.failed += 1;
    else if (r.value === "unknown") report.unknown += 1;
    else report.alreadyClosed += 1;
  }
  return report;
}
