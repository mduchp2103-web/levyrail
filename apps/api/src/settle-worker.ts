import type { QuoteServiceDeps } from "@levyrail/quote-service";
import { type SettleResult, settlePayment } from "./settle.js";

export interface SettleWorker {
  /** Queues a stored payment; returns at once (never blocks the webhook response). */
  notify(orgId: string, transactionId: string): void;
  /** Processes the queue until it is empty. */
  drain(): Promise<SettleResult[]>;
  /** Resolves when everything queued so far has been processed. */
  idle(): Promise<void>;
}

/**
 * The loop of brief 16 PR C: one payment at a time, in the order they arrived. A payment whose
 * processing fails is logged and left without a final determination, so a later run (or a
 * sweep of payments without one) picks it up again; `settlePayment` is safe to repeat.
 */
export function createSettleWorker(
  deps: QuoteServiceDeps,
  logger: { error(message: string, error?: unknown): void } = { error: () => undefined },
): SettleWorker {
  const queue: { orgId: string; transactionId: string }[] = [];
  let running: Promise<SettleResult[]> | null = null;

  const run = async (): Promise<SettleResult[]> => {
    const out: SettleResult[] = [];
    for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
      try {
        out.push(await settlePayment(deps, job.orgId, job.transactionId));
      } catch (e) {
        logger.error(`settle ${job.transactionId} failed`, e);
      }
    }
    return out;
  };
  const start = (): Promise<SettleResult[]> => {
    running ??= run().finally(() => {
      running = null;
      if (queue.length > 0) void start();
    });
    return running;
  };
  return {
    notify(orgId, transactionId) {
      queue.push({ orgId, transactionId });
      void start();
    },
    drain: () => (queue.length > 0 || running !== null ? start() : Promise.resolve([])),
    async idle() {
      while (running !== null || queue.length > 0) await start();
    },
  };
}
