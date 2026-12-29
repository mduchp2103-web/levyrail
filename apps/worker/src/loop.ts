import {
  type AnomalyScan,
  type AuthHousekeepingCounts,
  type Db,
  authHousekeeping,
  claimJobs,
  scanAnomalies,
  workerHeartbeat,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import type { ChatSendReport } from "./chat-send.js";
import { VERIFY_STOP_WAIT_MS } from "./verify/verify-pass.js";
import type { WeeklyQueueReport } from "./weekly-report.js";
import type { KillSwitchEventsReport } from "./kill-switch-events.js";
import type { WebhookSendReport } from "./webhook-send.js";
import { errorFrames, errorLabel } from "./error-label.js";
import { SITE_READ_KINDS, noteSite } from "./site-note.js";
import { type WorkerDeps, assertJobBudget, enoughLeaseLeft, kindsFor, runJob } from "./run.js";
import { runConfirmationSignPass } from "./confirmation-sign-job.js";
import { runVerificationSignPass } from "./verification-sign-job.js";

/**
 * F14-26, F16-48, L1-1: an org whose site reads (dispatch, reconcile, verify) took longer than
 * this in one lease, summed, has its other site jobs left alone for the rest of the lease, and
 * stays suspect until one of its reads is fast again: until then it gets one probe a lease across
 * every suspect org, so a site that never answers costs every other org at most one slow read
 * per lease.
 */
export const SLOW_ORG_MS = 5_000;

/** A site read at most this long is a working site's answer: it never counts toward SLOW_ORG_MS. */
export const QUICK_READ_MS = 2_000;

/** runJob results of a job that stopped before reading the site. */
const NO_READ: ReadonlySet<string> = new Set(["skipped", "claim_lost", "paused", "refused"]);

/** The longest the loop waits for one heartbeat write before going on to its jobs. */
export const HEARTBEAT_WAIT_MS = 2_000;

/** Who this worker process is, for `/ready` (LEV-005 §1.6). */
export interface HeartbeatSettings {
  readonly workerId: string;
  readonly releaseSha: string;
  /** The write itself; replaced only in tests. `timeoutMs` is the bound the database enforces. */
  readonly write?: (
    db: Db,
    workerId: string,
    releaseSha: string,
    timeoutMs: number,
  ) => Promise<void>;
}

/** The sign-in tables are swept at start-up and then at most once per this interval. */
export const HOUSEKEEPING_EVERY_MS = 3_600_000;
/** The database ends one sweep after this long, which gives its connection back. */
export const HOUSEKEEPING_STATEMENT_MS = 30_000;

/** The sweep of the sign-in tables (LEV-006 housekeeping spec §4, migration 0049). */
export interface HousekeepingSettings {
  /** The sweep itself; replaced only in tests. `timeoutMs` is the bound the database enforces. */
  readonly run?: (db: Db, timeoutMs: number) => Promise<AuthHousekeepingCounts>;
}

/** One sweep in its own transaction, ended by the database after `timeoutMs`. */
export async function sweepAuth(db: Db, timeoutMs: number): Promise<AuthHousekeepingCounts> {
  const ms = String(Math.max(1, Math.floor(timeoutMs)));
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', ${ms}, true)`);
    return authHousekeeping(tx);
  });
}

/** The anomaly rules are evaluated at start-up and then at most once per this interval (LEV-019 §6). */
export const ANOMALY_SCAN_EVERY_MS = 60_000;
/** The database ends one scan after this long, which gives its connection back. */
export const ANOMALY_SCAN_STATEMENT_MS = 30_000;

/** The anomaly scan (docs/debut/f4-anomaly-kill-switch-spec.md §6, migration 0058). */
export interface AnomalyScanSettings {
  /** The scan itself; replaced only in tests. `timeoutMs` is the bound the database enforces. */
  readonly run?: (db: Db, timeoutMs: number) => Promise<AnomalyScan>;
}

/** One scan in its own transaction, ended by the database after `timeoutMs`. */
export function scanForAnomalies(db: Db, timeoutMs: number): Promise<AnomalyScan> {
  return scanAnomalies(db, undefined, timeoutMs);
}

/** Chat deliveries are sent at start-up and then at most once per this interval, single flight. */
export const CHAT_SEND_EVERY_MS = 2_000;
/** After an e-mail that the provider did not take: an outage then costs one e-mail a minute. */
export const CONFIRMATION_MAIL_PAUSE_MS = 60_000;
/** On stop, the loop waits this long for a pass that is in flight to write its verdicts. */
export const CHAT_SEND_STOP_WAIT_MS = 15_000;

/** The sender of chat deliveries (docs/debut/f2-chat-approval-spec.md §3 and §5). */
export interface ChatSendSettings {
  /** One pass over the due deliveries (`sendChatDeliveries` with the process's bot). */
  readonly run: (db: Db, stopped?: () => boolean) => Promise<ChatSendReport>;
  /** Replaced only in tests; default `CHAT_SEND_STOP_WAIT_MS`. */
  readonly stopWaitMs?: number;
}

/** The e-mails of a client's confirmation link (ADR-034 §3.2): the chat sender's interval and stop. */
export interface ConfirmationMailSettings {
  /** One pass over the due e-mails (`sendConfirmationMails` with the process's e-mail sender). */
  readonly run: (db: Db, stopped: () => boolean) => Promise<ChatSendReport>;
  /** Replaced only in tests; default `CHAT_SEND_STOP_WAIT_MS`. */
  readonly stopWaitMs?: number;
}

/** After a pass that found nothing, the next over the evidence packs waits this long; single flight. */
export const EVIDENCE_PACK_EVERY_MS = 5_000;
/** How long the loop waits at its stop for the pack in hand; the jobs after it go back at once. */
export const EVIDENCE_PACK_STOP_WAIT_MS = 10_000;

/** The builder and signer of the evidence packs (ADR-034 §4.2): a pack is drawn, so the loop never waits. */
export interface EvidencePackSettings {
  /** One pass (`runEvidencePackSignPass`): how many jobs it claimed. */
  readonly run: (deps: WorkerDeps, onError: (e: unknown) => void, stopped: () => boolean) => Promise<number>; // prettier-ignore
  /** Replaced only in tests; default `EVIDENCE_PACK_STOP_WAIT_MS`. */
  readonly stopWaitMs?: number;
}

/** The weekly report is queued at start-up and then at most once per this interval, single flight. */
export const WEEKLY_QUEUE_EVERY_MS = 600_000;

/** The queueing of the weekly report e-mails (ADR-027 §2.3): idempotent, one transaction per org. */
export interface WeeklyQueueSettings {
  /** One pass over the orgs (`queueWeeklyReports`). */
  readonly run: (db: Db) => Promise<WeeklyQueueReport>;
}

/** Webhook deliveries are sent at start-up and then at most once per this interval, single flight. */
export const WEBHOOK_SEND_EVERY_MS = 2_000;
/** On stop, the loop waits this long for a pass in flight (a request has a 10-second deadline). */
export const WEBHOOK_SEND_STOP_WAIT_MS = 15_000;

/** The sender of outbound webhooks (ADR-028 §2.5). */
export interface WebhookSendSettings {
  /** One pass over the due deliveries (`sendWebhooks` with the process's key and poster). */
  readonly run: (db: Db, stopped?: () => boolean) => Promise<WebhookSendReport>;
  /** Replaced only in tests; default `WEBHOOK_SEND_STOP_WAIT_MS`. */
  readonly stopWaitMs?: number;
}

/** On stop, the loop waits this long for a pass that writes kill switch events (database calls only). */
export const KILL_SWITCH_EVENTS_STOP_WAIT_MS = 5_000;

/** The writer of the `kill_switch.changed` events (ADR-028 §2.2, amended 18/12). */
export interface KillSwitchEventsSettings {
  /** One pass (`storeKillSwitchEvents`): calls the database function until it has no work. */
  /** `stopped()` turns true once the loop is told to stop: the pass then makes no further call. */
  readonly run: (db: Db, stopped: () => boolean) => Promise<KillSwitchEventsReport>;
  /** Replaced only in tests; default `KILL_SWITCH_EVENTS_STOP_WAIT_MS`. */
  readonly stopWaitMs?: number;
}

/** The verify-only queue (ADR-032 §3.4): one pass claims and reads due verification jobs. */
export interface VerifyLoopSettings {
  /** `stopped()` turns true once the loop is told to stop: the pass then starts no further job. */
  readonly run: (db: Db, stopped: () => boolean) => Promise<number>;
  /** Replaced only in tests; default `VERIFY_STOP_WAIT_MS` of verify-pass.ts. */
  readonly stopWaitMs?: number;
}

/** On stop, the loop waits this long for an anchor pass in flight (ADR-023 §5.3). */
export const ANCHOR_STOP_WAIT_MS = 15_000;

/** The anchoring queue (ADR-023): one pass claims and runs due anchor jobs. */
export interface AnchorLoopSettings {
  /** `stopped()` turns true once the loop is told to stop: the pass then starts no further job. */
  readonly run: (db: Db, stopped: () => boolean) => Promise<number>;
  /** Default `ANCHOR_PASS_EVERY_MS` of anchor-pass.ts; replaced only in tests. */
  readonly everyMs: number;
  /** Replaced only in tests; default `ANCHOR_STOP_WAIT_MS`. */
  readonly stopWaitMs?: number;
}

export interface LoopSettings {
  readonly leaseSeconds: number;
  readonly pollMs: number;
  readonly batch: number;
  /**
   * L2-3: how many orgs' jobs of a claimed batch run at once (default 1: one job at a time, in
   * claim order). One org's jobs never run side by side.
   */
  readonly concurrency?: number;
  /**
   * Called at every step of the loop: a poll and each job. The watchdog of the process
   * (`watchdog.ts`) ends it when the steps stop. Not the passes beside the loop: they gate nothing.
   */
  readonly progress?: () => void;
  /**
   * When set, the loop records a heartbeat before a claim, at most once per `pollMs`: an idle
   * worker beats on every poll, a busy one about once per interval.
   */
  readonly heartbeat?: HeartbeatSettings;
  /**
   * When set, the loop sweeps the sign-in tables before its first claim and then at most once
   * per `HOUSEKEEPING_EVERY_MS`: one attempt per interval, whether it worked or not.
   */
  readonly housekeeping?: HousekeepingSettings;
  /**
   * When set, the loop evaluates the anomaly rules before its first claim and then at most once
   * per `ANOMALY_SCAN_EVERY_MS`: one attempt per interval, whether it worked or not.
   */
  readonly anomaly?: AnomalyScanSettings;
  /**
   * When set, the loop starts a pass of the chat sender before a claim, at most once per
   * `CHAT_SEND_EVERY_MS` and never while one is running. The loop does not wait for it.
   */
  readonly chat?: ChatSendSettings;
  /** When set, the loop starts a pass of the confirmation e-mails, as for the chat sender. */
  readonly confirmationMail?: ConfirmationMailSettings;
  /** When set, and only while the signing gate is on, the loop starts a pass over the evidence packs. */
  readonly evidencePacks?: EvidencePackSettings;
  /**
   * When set, the loop starts a queueing pass of the weekly report before a claim, at most once per
   * `WEEKLY_QUEUE_EVERY_MS` and never while one is running. The loop does not wait for it.
   */
  readonly weekly?: WeeklyQueueSettings;
  /**
   * When set, the loop starts an anchor pass before a claim, at most once per `everyMs` and never
   * while one is running. The loop does not wait for it.
   */
  readonly anchor?: AnchorLoopSettings;
  /**
   * When set, the loop starts a pass of the webhook sender before a claim, at most once per
   * `WEBHOOK_SEND_EVERY_MS` and never while one is running. The loop does not wait for it.
   */
  readonly webhooks?: WebhookSendSettings;
  /**
   * When set, the loop starts a pass that writes the kill switch events before a claim, at most
   * once per `pollMs` and never while one is running (ADR-028: storing starts within one poll
   * interval of the change). The loop does not wait for it.
   */
  readonly killSwitchEvents?: KillSwitchEventsSettings;
  /**
   * When set, the loop starts a verify-only pass at the top of a poll and between the jobs of a
   * claimed batch, at most once per `pollMs` and never while one is running. The loop does not
   * wait for it: a `sync` caller of the API gets its answer within a poll or two.
   */
  readonly verify?: VerifyLoopSettings;
  /** When set, the checks of public pages (ADR-038 §2.7), a lane of their own, started the same way. */
  readonly publicChecks?: VerifyLoopSettings;
}

/** Resolves after `ms`, or at once when `signal` aborts. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** What went wrong, by class only: an error's message can carry a URL or a tenant's text. */
function report(
  what:
    | "claim"
    | "job"
    | "housekeeping"
    | "anomaly scan"
    | "chat send"
    | "confirmation mail"
    | "evidence packs"
    | "webhook send"
    | "kill switch events"
    | "weekly queue"
    | "signing"
    | "anchor"
    | "verify-only"
    | "public check"
    | "note",
  e: unknown,
  kind?: string,
): void {
  // The frames locate a programming error (a TypeError that repeats once per lease) without
  // printing any message.
  const frames = errorFrames(e);
  // The kind is one of the job kinds of the schema (never text a tenant wrote).
  const of = kind === undefined ? "" : ` (${kind})`;
  console.error(
    `worker ${what} failed${of}: ${errorLabel(e)}${frames === "" ? "" : `\n${frames}`}`,
  );
}

/**
 * The worker loop (LEV-003 spec §1). Polls `claim_jobs` for the kinds it runs; each job runs
 * phase by phase with no transaction open during a CMS call.
 *
 * Stopping (SIGTERM → `signal` aborts): a job already running finishes, so a recorded attempt
 * always gets its T2 and is never abandoned mid-way; jobs claimed in the same batch but not yet
 * started are left alone, and their leases expire (ADR-001a §3: no attempt → the same dispatch
 * is handed out again). No new claim is made after the signal.
 */
/**
 * L2-3: runs `jobs` with at most `limit` orgs at once. Each org's jobs run one at a time, in the
 * order given; `run` answers false to stop (no later job of any org is started). With a limit of 1
 * the jobs run in the order given, one at a time.
 */
export async function runByOrg<J extends { readonly orgId: string }>(
  jobs: readonly J[],
  limit: number,
  run: (job: J) => Promise<boolean>,
): Promise<void> {
  if (limit <= 1) {
    for (const job of jobs) if (!(await run(job))) return;
    return;
  }
  const groups = new Map<string, J[]>();
  for (const job of jobs) {
    const g = groups.get(job.orgId);
    if (g === undefined) groups.set(job.orgId, [job]);
    else g.push(job);
  }
  const queue = [...groups.values()];
  // Shared by the lanes: once one stops, none starts another job.
  const stop = { halted: false };
  const lane = async () => {
    for (let g = queue.shift(); g !== undefined; g = queue.shift()) {
      for (const job of g) {
        if (stop.halted) return;
        if (!(await run(job))) {
          stop.halted = true;
          return;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, lane));
}

export async function runLoop(
  deps: WorkerDeps,
  settings: LoopSettings,
  signal: AbortSignal,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = pause,
): Promise<{ readonly jobs: number }> {
  assertJobBudget(deps, settings.leaseSeconds);
  let jobs = 0;
  // F14-26, F16-48, L1-1: org → the time (ms, deps.now) until which its site-reading jobs
  // (dispatch, reconcile, verify) are left untouched. They stay claimed and are handed out again
  // when their lease ends; nothing was attempted. The entry stays after that time, until one of
  // the org's site reads is fast: until then each read of it is a probe, one a lease across every
  // slow org (lastProbe), so healthy orgs wait at most one probe whatever the number of slow ones.
  const slowUntil = new Map<string, number>();
  let lastProbe = Number.NEGATIVE_INFINITY;
  // org → the note owed to the database (true: slow; false: fast again). A note names a job the
  // worker holds, and a job that has run holds no claim any more, so it is made with the org's
  // next site job this worker holds: before that job runs, or as it is left untouched.
  const owed = new Map<string, { readonly slow: boolean; readonly at: number }>();
  const note = async (job: Awaited<ReturnType<typeof claimJobs>>[number]) => {
    const o = owed.get(job.orgId);
    if (o === undefined) return;
    // A note owed for longer than a lease is stale: the org may have recovered since, and a late
    // "slow" would hold back its new work. It is dropped.
    if (deps.now().getTime() - o.at > settings.leaseSeconds * 1000) {
      owed.delete(job.orgId);
      return;
    }
    const r = await noteSite(deps.db, job, o.slow, deps.now(), settings.leaseSeconds);
    // "held": the job holds no claim any more (it has ended); the note waits for the org's next
    // held job. An error: only the order of later claims depends on the note, and this worker's
    // own skip stands, so it is reported and dropped.
    if (r === "held") return;
    owed.delete(job.orgId);
    if ("error" in r) report("note", r.error, job.kind);
    else if (r.until !== null)
      slowUntil.set(job.orgId, Math.max(slowUntil.get(job.orgId) ?? 0, r.until.getTime()));
  };
  // A function, so the check reads the signal now (it can abort while a job runs).
  const stopped = () => signal.aborted;
  let lastBeat: number | undefined;
  // True while a heartbeat write has not settled. Single flight: no second write is started
  // meanwhile, so a stalled write costs one connection, never one per poll.
  let beating = false;
  let lastSweep: number | undefined;
  // True while a sweep has not settled: single flight, as for the heartbeat.
  let sweeping = false;
  let lastScan: number | undefined;
  // True while an anomaly scan has not settled: single flight, as for the heartbeat.
  let scanning = false;
  let lastSend: number | undefined;
  // The pass in flight, if any: single flight, so a slow provider costs one pass, never one per
  // poll, and two passes never hold claims of the same queue at once.
  let sending: Promise<void> | undefined;
  // The same for the confirmation e-mails.
  let mailing: Promise<void> | undefined;
  let lastMail: number | undefined;
  let mailWait = CHAT_SEND_EVERY_MS;
  let packing: Promise<void> | undefined;
  let lastPacked: number | undefined;
  let lastQueued: number | undefined;
  // The queueing pass in flight, if any: single flight, as for the chat sender.
  let queueing: Promise<void> | undefined;
  // The same for the webhook pass: a slow receiver costs one pass, never one per poll, and two
  // passes never hold the claims of the same deliveries at once.
  let sendingHooks: Promise<void> | undefined;
  let lastHooks: number | undefined;
  // The pass that writes the kill switch events: single flight, never a gate for the jobs. It is
  // started at the top of every poll and again between the jobs of a claimed batch, so a slow batch
  // does not push the start past one poll interval (ADR-028 §2.2).
  let storingSwitch: Promise<void> | undefined;
  let lastSwitch: number | undefined;
  const startSwitchPass = (): void => {
    const ks = settings.killSwitchEvents;
    if (ks === undefined || storingSwitch !== undefined || stopped()) return;
    const at = deps.now().getTime();
    if (lastSwitch !== undefined && at - lastSwitch < settings.pollMs && at >= lastSwitch) return;
    lastSwitch = at;
    // Counts only: never an org, a switch or a URL. A failure is said once, by class, and the
    // next poll goes on from the cursor the database holds.
    storingSwitch = ks
      .run(deps.db, stopped)
      .then((r) => {
        if (r.calls > 0) console.log(`worker kill switch events: calls=${String(r.calls)}`);
      })
      .catch((e: unknown) => {
        report("kill switch events", e);
      })
      .finally(() => {
        storingSwitch = undefined;
      });
  };
  // The verify-only pass and the lane of the public checks: each single flight, never a gate for the
  // jobs or for the other, started like the kill switch pass. Reads only (rule 5): a stop that cuts
  // a pass off leaves a verify-only job to be read again, and ends a public check unread.
  const readPass = (what: "verify-only" | "public check", vo: VerifyLoopSettings | undefined) => {
    const pass: { running?: Promise<void> | undefined; last?: number; start: () => void } = {
      start: () => {
        if (vo === undefined || pass.running !== undefined || stopped()) return;
        const at = deps.now().getTime();
        if (pass.last !== undefined && at - pass.last < settings.pollMs && at >= pass.last) return;
        pass.last = at;
        pass.running = vo
          .run(deps.db, stopped)
          .then((n) => {
            if (n > 0) console.log(`worker ${what}: jobs=${String(n)}`);
          })
          .catch((e: unknown) => {
            report(what, e);
          })
          .finally(() => {
            pass.running = undefined;
          });
      },
    };
    return pass;
  };
  const verify = readPass("verify-only", settings.verify);
  const publicChecks = readPass("public check", settings.publicChecks);
  const startReadPasses = (): void => {
    verify.start();
    publicChecks.start();
  };
  let lastAnchor: number | undefined;
  // The anchor pass in flight, if any: single flight, so two passes never hold anchor claims at once.
  let anchoring: Promise<void> | undefined;
  while (!stopped()) {
    settings.progress?.();
    const anc = settings.anchor;
    if (anc !== undefined && anchoring === undefined) {
      const at = deps.now().getTime();
      if (lastAnchor === undefined || at - lastAnchor >= anc.everyMs || at < lastAnchor) {
        lastAnchor = at;
        // Never a gate for the other jobs; a failure is said once, by class.
        anchoring = anc
          .run(deps.db, stopped)
          .then(() => undefined)
          .catch((e: unknown) => {
            report("anchor", e);
          })
          .finally(() => {
            anchoring = undefined;
          });
      }
    }
    startSwitchPass();
    startReadPasses();
    const wh = settings.webhooks;
    if (wh !== undefined && sendingHooks === undefined) {
      const at = deps.now().getTime();
      if (lastHooks === undefined || at - lastHooks >= WEBHOOK_SEND_EVERY_MS || at < lastHooks) {
        lastHooks = at;
        // Counts only: never a URL, a secret or an event's content.
        sendingHooks = wh
          .run(deps.db, stopped)
          .then((r) => {
            if (r.delivered + r.retry + r.failed + r.unknown + r.alreadyClosed + r.unrecorded > 0)
              console.log(
                `worker webhook send: delivered=${String(r.delivered)} retry=${String(r.retry)} failed=${String(r.failed)} unknown=${String(r.unknown)} already_closed=${String(r.alreadyClosed)} unrecorded=${String(r.unrecorded)}`,
              );
          })
          .catch((e: unknown) => {
            report("webhook send", e);
          })
          .finally(() => {
            sendingHooks = undefined;
          });
      }
    }
    const ch = settings.chat;
    if (ch !== undefined && sending === undefined) {
      const at = deps.now().getTime();
      if (lastSend === undefined || at - lastSend >= CHAT_SEND_EVERY_MS || at < lastSend) {
        lastSend = at;
        // Never a gate for the jobs: a provider call can take seconds, so the loop does not wait.
        // The line holds counts only (never a chat id, a token or a tenant's text) and is
        // written only when a delivery was handled. A failure is said once, by class.
        sending = ch
          .run(deps.db, stopped)
          .then((r) => {
            if (r.sent + r.retry + r.unknown + r.failed + r.unrecorded > 0)
              console.log(
                `worker chat send: sent=${String(r.sent)} retry=${String(r.retry)} unknown=${String(r.unknown)} failed=${String(r.failed)} unrecorded=${String(r.unrecorded)}`,
              );
          })
          .catch((e: unknown) => {
            report("chat send", e);
          })
          .finally(() => {
            sending = undefined;
          });
      }
    }
    const cm = settings.confirmationMail;
    if (cm !== undefined && mailing === undefined) {
      const at = deps.now().getTime();
      if (lastMail === undefined || at - lastMail >= mailWait || at < lastMail) {
        lastMail = at;
        // Never a gate for the jobs, as the chat sender. Counts only: never an address or a token.
        mailing = cm
          .run(deps.db, stopped)
          .then((r) => {
            mailWait =
              r.unknown + r.retry + r.unrecorded > 0
                ? CONFIRMATION_MAIL_PAUSE_MS
                : CHAT_SEND_EVERY_MS;
            if (r.sent + r.retry + r.unknown + r.failed + r.unrecorded > 0)
              console.log(
                `worker confirmation mail: sent=${String(r.sent)} retry=${String(r.retry)} unknown=${String(r.unknown)} failed=${String(r.failed)} unrecorded=${String(r.unrecorded)}`,
              );
          })
          .catch((e: unknown) => {
            // Its claim may have been committed: that e-mail is never sent again, so no quick retry.
            mailWait = CONFIRMATION_MAIL_PAUSE_MS;
            report("confirmation mail", e);
          })
          .finally(() => {
            mailing = undefined;
          });
      }
    }
    const ep = settings.evidencePacks;
    if (ep !== undefined && packing === undefined && deps.signing?.gate.on === true) {
      const at = deps.now().getTime();
      if (
        lastPacked === undefined ||
        at - lastPacked >= EVIDENCE_PACK_EVERY_MS ||
        at < lastPacked
      ) {
        lastPacked = at;
        // Never a gate for the jobs, as the chat sender.
        packing = ep
          .run(
            deps,
            (e) => {
              report("evidence packs", e);
            },
            stopped,
          )
          .then((claimed) => {
            if (claimed === 0) return;
            console.log(`worker evidence packs: claimed=${String(claimed)}`);
            // There may be more: one receipt queues up to three lists, and the queue is every org's.
            lastPacked = undefined;
          })
          .catch((e: unknown) => {
            report("evidence packs", e);
          })
          .finally(() => {
            packing = undefined;
          });
      }
    }
    const wk = settings.weekly;
    if (wk !== undefined && queueing === undefined) {
      const at = deps.now().getTime();
      // One attempt per interval; a clock that stepped backwards queues again at once.
      if (lastQueued === undefined || at - lastQueued >= WEEKLY_QUEUE_EVERY_MS || at < lastQueued) {
        lastQueued = at;
        // Never a gate for the jobs. The line holds counts only (never an address or an org) and
        // is written only when a row was queued or an org failed; a failure is said once, by class,
        // and the next interval tries again (queueing a week twice inserts nothing).
        queueing = wk
          .run(deps.db)
          .then((r) => {
            if (r.queued > 0 || r.failedOrgs > 0)
              console.log(
                `worker weekly report queue: orgs=${String(r.orgs)} queued=${String(r.queued)} failed_orgs=${String(r.failedOrgs)}`,
              );
          })
          .catch((e: unknown) => {
            report("weekly queue", e);
          })
          .finally(() => {
            queueing = undefined;
          });
      }
    }
    const an = settings.anomaly;
    if (an !== undefined && !scanning) {
      const at = deps.now().getTime();
      // One attempt per interval; a clock that stepped backwards scans again at once.
      if (lastScan === undefined || at - lastScan >= ANOMALY_SCAN_EVERY_MS || at < lastScan) {
        lastScan = at;
        // Never a gate for the jobs, as the sweep below: the loop waits at most the heartbeat's
        // bound and goes on; the database ends the scan after ANOMALY_SCAN_STATEMENT_MS. A
        // failure is said once, by class, and the next interval tries again. The line holds
        // counts and org ids only: never a key, an amount or a tenant's text.
        const settled = new AbortController();
        scanning = true;
        const scan = (an.run ?? scanForAnomalies)(deps.db, ANOMALY_SCAN_STATEMENT_MS)
          .then((r) => {
            if (r.alerts > 0 || r.failedOrgs.length > 0)
              console.log(
                `worker anomaly scan: alerts=${String(r.alerts)} failed_orgs=${String(r.failedOrgs.length)}${r.failedOrgs.length === 0 ? "" : ` (${r.failedOrgs.join(",")})`}`,
              );
          })
          .catch((e: unknown) => {
            report("anomaly scan", e);
          })
          .finally(() => {
            scanning = false;
            settled.abort();
          });
        await Promise.race([
          scan,
          pause(
            Math.min(settings.pollMs, HEARTBEAT_WAIT_MS),
            AbortSignal.any([signal, settled.signal]),
          ),
        ]);
        if (stopped()) break;
      }
    }
    const hk = settings.housekeeping;
    if (hk !== undefined && !sweeping) {
      const at = deps.now().getTime();
      // One attempt per interval; a clock that stepped backwards sweeps again at once.
      if (lastSweep === undefined || at - lastSweep >= HOUSEKEEPING_EVERY_MS || at < lastSweep) {
        lastSweep = at;
        // Never a gate for the jobs: the loop waits for the sweep at most the heartbeat's bound
        // and goes on; the sweep finishes by itself (the database ends it after
        // HOUSEKEEPING_STATEMENT_MS). A failure is said once, by class, and the next interval
        // tries again.
        const settled = new AbortController();
        sweeping = true;
        const sweep = (hk.run ?? sweepAuth)(deps.db, HOUSEKEEPING_STATEMENT_MS)
          .then((n) => {
            console.log(
              `worker housekeeping: magic_link_tokens=${n.magicLinkTokens} rate_limit_buckets=${n.rateLimitBuckets} sessions=${n.sessions} auth_events=${n.authEvents} oauth_flows=${n.oauthFlows} chat_link_codes=${n.chatLinkCodes} email_checks=${n.emailChecks}`,
            );
          })
          .catch((e: unknown) => {
            report("housekeeping", e);
          })
          .finally(() => {
            sweeping = false;
            settled.abort();
          });
        await Promise.race([
          sweep,
          pause(
            Math.min(settings.pollMs, HEARTBEAT_WAIT_MS),
            AbortSignal.any([signal, settled.signal]),
          ),
        ]);
        if (stopped()) break;
      }
    }
    const hb = settings.heartbeat;
    if (hb !== undefined && !beating) {
      const at = deps.now().getTime();
      // At most once per pollMs; a clock that stepped backwards beats again at once.
      if (lastBeat === undefined || at - lastBeat >= settings.pollMs || at < lastBeat) {
        lastBeat = at;
        // The heartbeat is information for /ready, never a gate: a failed write must not keep
        // the worker from its jobs, and neither must one that never returns. The loop waits
        // for it at most `bound`, and at once stops waiting on the stop signal; the database
        // ends the statement itself after the same bound (statement and lock timeouts), which
        // frees its connection. The next poll after it settled tries again.
        const bound = Math.min(settings.pollMs, HEARTBEAT_WAIT_MS);
        const settled = new AbortController();
        beating = true;
        const write = (hb.write ?? workerHeartbeat)(deps.db, hb.workerId, hb.releaseSha, bound)
          .catch(() => undefined)
          .finally(() => {
            beating = false;
            settled.abort();
          });
        await Promise.race([write, pause(bound, AbortSignal.any([signal, settled.signal]))]);
        // The signal may have arrived during the write: no claim after it.
        if (stopped()) break;
      }
    }
    // ADR-018a §2.2: the signing key's row is read at start and at most every 10 minutes while
    // signing is off; kindsFor claims signing jobs only while it is on.
    if (deps.signing !== undefined) {
      try {
        await deps.signing.gate.refresh(deps.db, deps.now());
      } catch (e) {
        report("signing", e);
      }
    }
    // Taken after the heartbeat, so the lease of this claim starts now.
    const claimedAt = deps.now();
    let claimed: Awaited<ReturnType<typeof claimJobs>>;
    try {
      claimed = await claimJobs(
        deps.db,
        claimedAt,
        settings.leaseSeconds,
        settings.batch,
        kindsFor(deps),
      );
    } catch (e) {
      // The database is away (restart, failover, pool timeout): nothing was claimed, so nothing
      // is owed. Say so, wait one poll and ask again; the process stays up (issue #237).
      report("claim", e);
      await wait(settings.pollMs, signal);
      continue;
    }
    // Per lease: each org's time in site reads.
    const siteMs = new Map<string, number>();
    const runClaimed = async (job: Awaited<ReturnType<typeof claimJobs>>[number]) => {
      settings.progress?.();
      startSwitchPass();
      startReadPasses();
      // Not enough lease left for this job: leave it untouched; it is handed out again when the
      // lease ends (no attempt was made).
      if (!enoughLeaseLeft(deps, claimedAt, settings.leaseSeconds)) return;
      // F14-26, F16-48, L1-1: an org whose site reads took more than SLOW_ORG_MS in this lease
      // (its site hangs) has its other site jobs left alone for the rest of the lease, and while
      // it stays slow only one site job of all slow orgs is read per lease, oldest first (claim
      // order). Every other kind of its jobs (expiry, signing) still runs: they read no site.
      const site = SITE_READ_KINDS.has(job.kind);
      if (site) await note(job);
      const started = deps.now().getTime();
      const dispatch = job.kind === "dispatch";
      const until = site ? slowUntil.get(job.orgId) : undefined;
      const slow = until !== undefined;
      const probeBefore = lastProbe;
      if (slow) {
        // Still slow, slow in this lease already, or this lease's probe made: left untouched.
        const leaseMs = settings.leaseSeconds * 1000;
        if (until > started || (siteMs.get(job.orgId) ?? 0) > SLOW_ORG_MS) return;
        if (started - lastProbe < leaseMs) return;
        lastProbe = started;
      }
      // Only a dispatch that wrote nothing counts: its draft read failed (its claim left in
      // place, or the offer stopped as expired after it), it stopped, or it threw part-way. A
      // slow write that ended published, failed or UNKNOWN has moved on, and is not a hang.
      let wroteNothing = true;
      // Whether the job read the site at all: a job that stopped before the read (nothing to do,
      // its claim lost, paused, refused, or it threw) says nothing about the site's speed.
      let readSite = false;
      try {
        const r = await runJob(deps, job);
        wroteNothing = !["published", "failed", "unknown", "paused"].includes(r);
        readSite = !NO_READ.has(r);
        jobs++;
      } catch (e) {
        // The job stopped part-way (its transaction lost the connection, say). It is NOT run
        // again here: its claim stands until the lease ends, then the same job is handed out
        // again and a recorded attempt sends it to read-only reconciliation, never to a second
        // call (hard rule 5, ADR-001a §3) — the path a crashed worker takes, kept by claim_jobs
        // in the database. The rest of the batch still runs: a job that fails every time must
        // not starve the jobs ordered after it; if the database is away, each of them fails in
        // its first transaction, before any attempt.
        report("job", e, job.kind);
      }
      if (!site) return;
      // A dispatch that wrote something has moved on (published, failed, UNKNOWN): its time is
      // not a hang. A reconcile or a check is a read: its time counts, but only when it took
      // longer than a working site needs (QUICK_READ_MS), so many quick reads never add up to a
      // slow org (C14's gate finding on #2606).
      const took = deps.now().getTime() - started;
      const spent = (dispatch && !wroteNothing) || took <= QUICK_READ_MS ? 0 : took;
      const total = (siteMs.get(job.orgId) ?? 0) + spent;
      siteMs.set(job.orgId, total);
      if (total > SLOW_ORG_MS) {
        const leaseEnd = claimedAt.getTime() + settings.leaseSeconds * 1000;
        slowUntil.set(job.orgId, Math.max(slowUntil.get(job.orgId) ?? 0, leaseEnd));
        owed.set(job.orgId, { slow: true, at: deps.now().getTime() });
        // A read that hung keeps its claim: the note is made with this job at once.
        await note(job);
      } else if (slow && readSite && deps.now().getTime() - started <= SLOW_ORG_MS) {
        // The probe read the site in time: the org is not slow any more.
        slowUntil.delete(job.orgId);
        owed.set(job.orgId, { slow: false, at: deps.now().getTime() });
        // Its slot goes back, so the next suspect org is probed in this lease too (C14's nit).
        lastProbe = probeBefore;
      } else if (slow && !readSite) {
        // The probe read nothing: its slot goes to the next suspect job.
        lastProbe = probeBefore;
      }
    };
    // L2-3: up to `concurrency` orgs at once; each org's own jobs one at a time, in claim order,
    // so its slow-org accounting above stays per org. At 1 (the default) the batch runs in claim
    // order, one job at a time, as before. Every job records its own attempt before any call
    // (runJob), so running orgs side by side sends nothing twice (hard rule 5).
    const concurrency = settings.concurrency ?? 1;
    if (concurrency <= 1) {
      for (const job of claimed) {
        if (stopped()) break;
        await runClaimed(job);
      }
    } else {
      await runByOrg(claimed, concurrency, async (job) => {
        if (stopped()) return false;
        await runClaimed(job);
        return true;
      });
    }
    // ADR-032 §3.6, ADR-034 §3.3: the signing queues, only while the signing gate is on.
    let signed = 0;
    const signPasses =
      deps.signing?.gate.on === true ? [runVerificationSignPass, runConfirmationSignPass] : [];
    for (const signPass of signPasses) {
      if (stopped()) break;
      try {
        signed += await signPass(
          deps,
          settings.leaseSeconds,
          settings.batch,
          (e) => {
            report("signing", e);
          },
          stopped,
        );
      } catch (e) {
        report("signing", e);
      }
    }
    if (claimed.length === 0 && signed === 0) await wait(settings.pollMs, signal);
  }
  // An anchor pass in flight may be between recording an attempt and sending it; the chat pass
  // and the webhook pass have claimed rows (recorded as `unknown`, hard rule 5) and may be between
  // a provider's answer and its verdict. Each gets its own bounded time, all at once: one after
  // the other they could outlast the platform's shutdown delay. A send cut off after its record
  // stays unknown and is never sent again; what a pass does not write stays `unknown`,
  // and what it had not tried yet it hands back (F16-54).
  const over = new AbortController();
  const bounded = (p: Promise<void> | undefined, ms: number) =>
    p === undefined ? Promise.resolve() : Promise.race([p, pause(ms, over.signal)]);
  await Promise.all([
    bounded(anchoring, settings.anchor?.stopWaitMs ?? ANCHOR_STOP_WAIT_MS),
    bounded(verify.running, settings.verify?.stopWaitMs ?? VERIFY_STOP_WAIT_MS),
    bounded(publicChecks.running, settings.publicChecks?.stopWaitMs ?? VERIFY_STOP_WAIT_MS),
    bounded(sending, settings.chat?.stopWaitMs ?? CHAT_SEND_STOP_WAIT_MS),
    bounded(mailing, settings.confirmationMail?.stopWaitMs ?? CHAT_SEND_STOP_WAIT_MS),
    bounded(packing, settings.evidencePacks?.stopWaitMs ?? EVIDENCE_PACK_STOP_WAIT_MS),
    bounded(sendingHooks, settings.webhooks?.stopWaitMs ?? WEBHOOK_SEND_STOP_WAIT_MS),
    bounded(
      storingSwitch,
      settings.killSwitchEvents?.stopWaitMs ?? KILL_SWITCH_EVENTS_STOP_WAIT_MS,
    ),
  ]);
  // Aborted once all are over, so no timer keeps the process alive.
  over.abort();
  return { jobs };
}
