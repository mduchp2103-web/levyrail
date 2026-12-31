import { boundedPostWebhook, type WebhookPostOptions } from "@levyrail/bounded-http";
import {
  type Db,
  type DeliveryOutcome,
  type Kek,
  type SendWebhook,
  claimDueDeliveries,
  deliver,
} from "@levyrail/db";
import { errorName } from "./error-label.js";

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
  /**
   * `LEVYRAIL_APP_ORIGIN` of this process, or `null` when it is not set (ADR-028 §2.3, AC-B2): the
   * body of each delivery is built from it, with `receipt_url`, and a type that needs it is not
   * sent while it is `null`. Left out (`undefined`, tests of the signing) the stored event goes
   * out as it is.
   */
  readonly appOrigin?: string | null;
  /**
   * Asks the database whether an endpoint has failed 50 deliveries in a row and switches it off
   * (`stopFailingEndpoint`, ADR-028 §2.5, AC-D6). Called once per endpoint that had a `failed` or
   * `unknown` closing that `deliver` wrote in the pass, after the pass's answers are written (a
   * `deliver` that closes `failed/endpoint_inactive` asks too, which does nothing: the endpoint is
   * off). The closings that `claim_due_deliveries` writes itself (`lease_lost`, `endpoint_inactive`)
   * do not ask: an endpoint whose 50th failure is a `lease_lost` stays on until its next closing
   * written by `deliver` (ADR-028 §2.5 note; a lease lost means the worker failed, not the
   * receiver). A rejection is logged by class and never stops the pass.
   */
  readonly stop?: (db: Db, endpointId: string) => Promise<boolean>;
  /** True once the worker is told to stop: a claimed delivery that was not sent yet ends `retry`. */
  readonly stopped?: (() => boolean) | undefined;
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

/** Deliveries claimed per pass. */
export const WEBHOOK_BATCH = 20;
/**
 * Deliveries in flight at once. Each needs the pool for its reads and its answer, and the pool is
 * shared with the job loop, so the burst is bounded; five at a time, each with the sender's
 * 10-second deadline, ends a batch of 20 in about 40 seconds.
 */
export const WEBHOOK_PARALLEL = 5;
/**
 * A request is not made once this much of the 120-second lease has passed since the claim (a
 * deadline of 10 seconds and the writes still have to fit): another worker may close the row
 * `lease_lost` and a person may then resend it, and two requests must not both leave. The
 * delivery ends `retry` (or `already_closed` if the lease was lost meanwhile).
 */
export const WEBHOOK_LEASE_GUARD_MS = 95_000;

/**
 * One pass. The deliveries of a batch are sent a few at a time, each with its own deadline: sent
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
  const stopped = () => deps.stopped?.() === true;
  if (stopped()) return report;
  const claims = await claimDueDeliveries(deps.db, limit);
  const claimedAt = now().getTime();
  // Past the guard, or once the worker is told to stop, nothing is sent: a known failure that left nothing (rule 5 allows a retry).
  const send: SendWebhook = (req) =>
    stopped() || now().getTime() - claimedAt > WEBHOOK_LEASE_GUARD_MS
      ? Promise.resolve({ kind: "error", error: "timeout", requestSent: false })
      : deps.send(req);
  const outcomes: PromiseSettledResult<DeliveryOutcome>[] = new Array<
    PromiseSettledResult<DeliveryOutcome>
  >(claims.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    for (let i = next++; i < claims.length; i = next++) {
      const c = claims[i];
      if (c === undefined) continue;
      outcomes[i] = await deliver(deps.db, deps.kek, c, send, now, deps.appOrigin).then(
        (value) => ({ status: "fulfilled", value }) as const,
        (reason: unknown) => ({ status: "rejected", reason }) as const,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(WEBHOOK_PARALLEL, claims.length) }, lane));
  if (deps.stop !== undefined) {
    const failing = new Set<string>();
    claims.forEach((c, i) => {
      const o = outcomes[i];
      if (o?.status === "fulfilled" && (o.value === "failed" || o.value === "unknown"))
        failing.add(c.endpointId);
    });
    for (const endpointId of failing) {
      try {
        await deps.stop(deps.db, endpointId);
      } catch (e) {
        // The class only (a message can carry a tenant's id): a check that fails every time, say a
        // lost grant, must not be silent. The next closing written by `deliver` asks again.
        console.error(
          `worker webhook send: the check that switches off a failing endpoint failed (${errorName(e)})`,
        );
      }
    }
  }
  for (const r of outcomes) {
    if (r.status === "rejected") report.unrecorded += 1;
    else if (r.value === "delivered") report.delivered += 1;
    else if (r.value === "retry") report.retry += 1;
    else if (r.value === "failed") report.failed += 1;
    else if (r.value === "unknown") report.unknown += 1;
    else report.alreadyClosed += 1;
  }
  return report;
}
