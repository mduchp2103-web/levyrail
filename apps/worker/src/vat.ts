// The `vat.info` job (ADR-012 §2.4, docs/debut/f7-vat-spec.md §6): VAT information for a settled
// action. The facts and the settlement time are read, VIES is asked when rows 4 to 7 need it (a
// read, so it may be asked again), the pure package decides, and the check, the block version and
// the end (or retry) of the job are stored in one transaction. Nothing here decides a treatment,
// and nothing here writes a VAT number or a VIES reply to the log.
import { VatInfo } from "@levyrail/contracts/api";
import {
  type ClaimedJob,
  type StoreVatInfoInput,
  finishJob,
  readVatJob,
  storeVatInfo,
  withOrg,
} from "@levyrail/db";
import { boundedPostJson } from "@levyrail/bounded-http";
import { VIES_CHECK_URL, type ViesClient, httpViesClient, lookupVatNumber } from "@levyrail/taxid";
import {
  type RatesSnapshot,
  type VatBlock,
  type ViesInput,
  ratesAreFresh,
  vatInfo,
  viesNeeded,
} from "@levyrail/vat-info";
import type { WorkerDeps } from "./run.js";

/** What the `vat.info` job needs; a worker without it does not claim the job. */
export interface VatDeps {
  readonly vies: ViesClient;
  /** The rates table the blocks are computed from (the package's `RATES` in production). */
  readonly rates: RatesSnapshot;
  /** Operator log; one line per event, fixed codes only. Default: `console.log`. */
  readonly log?: (line: string) => void;
}

/** The deadline of one VIES question: well inside the default job budget (25 s). */
export const VIES_TIMEOUT_MS = 10_000;
/** The most of a VIES reply that is read; a longer one is `unavailable`. */
export const VIES_MAX_BYTES = 64 * 1024;

const MINUTE = 60_000;
/** Retries end 48 hours after the settlement (ADR-012 §2.4). */
const RETRY_WINDOW_MS = 48 * 60 * MINUTE;

/** Back-off of the retry after `unavailable`: 15 min × 2^attempts, at most 6 hours. */
export function viesRetryDelayMs(attempts: number): number {
  return Math.min(15 * MINUTE * 2 ** Math.min(attempts, 10), 6 * 60 * MINUTE);
}

/**
 * Legacy, kept only for its merged tests until their removal is agreed (#1274): the entry point
 * uses `boundedViesClient`. The first bounded reader of the VIES call: no redirect is followed, and a reply longer
 * than `maxBytes` throws, which `lookupVatNumber` reads as `unavailable`. The host is fixed in
 * `@levyrail/taxid`, never configured.
 */
export function cappedFetch(maxBytes = VIES_MAX_BYTES, base: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const res = await base(input, { ...init, redirect: "error" });
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader !== undefined) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error("vies reply too large");
        }
        chunks.push(value);
      }
    }
    return new Response(Buffer.concat(chunks), { status: res.status, headers: res.headers });
  };
}

/**
 * The VIES client of the entry point (ADR-012 §2.4, #1274): the worker's bounded reader with a
 * JSON body. Only the host of `url` (VIES's, fixed in `@levyrail/taxid`) is allowed, its address
 * is checked and pinned, no redirect is followed, the reply is capped and one deadline covers the
 * lookup, the request and the body. Any failure throws, which `lookupVatNumber` reads as
 * `unavailable`; the request is never sent again here. `url` and the other options are test seams
 * only: never take them from configuration (the URL alone decides the one allowed host).
 */
export function boundedViesClient(
  o: Partial<Omit<Parameters<typeof boundedPostJson>[1], "allowedHosts">> & { url?: string } = {},
): ViesClient {
  const url = o.url ?? VIES_CHECK_URL;
  // Picked one by one: no other option (headers, redirects) can ride along at run time.
  const opts: Parameters<typeof boundedPostJson>[1] = {
    allowedHosts: new Set([new URL(url).hostname.toLowerCase()]),
    devPrivateHosts: o.devPrivateHosts ?? new Set<string>(),
    timeoutMs: o.timeoutMs ?? VIES_TIMEOUT_MS,
    maxBytes: o.maxBytes ?? VIES_MAX_BYTES,
    ...(o.env === undefined ? {} : { env: o.env }),
    ...(o.lookup === undefined ? {} : { lookup: o.lookup }),
    ...(o.ca === undefined ? {} : { ca: o.ca }),
  };
  return {
    async check(r) {
      const json = JSON.stringify({
        countryCode: r.countryCode,
        vatNumber: r.vatNumber,
        ...(r.requesterCountryCode === undefined
          ? {}
          : {
              requesterMemberStateCode: r.requesterCountryCode,
              requesterNumber: r.requesterVatNumber,
            }),
      });
      const read = await boundedPostJson(url, opts, json);
      if (read.kind !== "response") throw new Error(`vies ${read.error}`);
      const text = read.body.toString("utf8");
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON (an HTML error page): kept as text and read as unavailable.
      }
      return { httpStatus: read.status, body };
    },
  };
}

/** The earlier VIES client over `fetch`; the entry point uses `boundedViesClient` (#1274). */
export const viesClient = (fetchImpl?: typeof fetch): ViesClient =>
  httpViesClient({ timeoutMs: VIES_TIMEOUT_MS, fetchImpl: cappedFetch(VIES_MAX_BYTES, fetchImpl) });

type ViesRecord = { result: string; checked_at: string; consultation_number: string | null };

const viesOf = (block: Record<string, unknown>): ViesRecord | null =>
  (block["vies"] as ViesRecord | null | undefined) ?? null;

/**
 * Runs one claimed `vat.info` job. `stored`: a new version; `unchanged`: the answer changed
 * nothing; `requeued` is added when VIES was unavailable and the job was queued again; `gone`: the
 * action has no VAT facts for this org any more; `rates_changed`: the table this worker carries is
 * not the one of version 1, so it cannot make a later version (the job ends, the block stays);
 * `window_over`: a retry that runs more than 48 hours after `as_of` (ends, asks nothing);
 * `invalid`: the block cannot be made or is not the contract's (ends, stores nothing).
 */
export async function runVatInfo(
  deps: WorkerDeps & { readonly vat: VatDeps },
  job: ClaimedJob,
): Promise<string> {
  const { vies, rates } = deps.vat;
  const log = deps.vat.log ?? console.log;
  const actionId = job.actionId;
  const loaded = await withOrg(deps.db, job.orgId, async (tx) => {
    const j = await readVatJob(tx, actionId);
    if (j === null) await finishJob(tx, job, "cancelled");
    return j;
  });
  if (loaded === null) return "gone";
  if (loaded.latest !== null && loaded.latest.ratesSnapshotId !== rates.id) {
    log("worker vat.info: vat_rates_changed");
    await withOrg(deps.db, job.orgId, (tx) => finishJob(tx, job, "cancelled"));
    return "rates_changed";
  }
  // A retry runs only inside the window it was queued in (spec §6: "for up to 48 hours").
  if (loaded.latest !== null && deps.now().getTime() > loaded.asOf.getTime() + RETRY_WINDOW_MS) {
    log("worker vat.info: vat_retry_window_over");
    await withOrg(deps.db, job.orgId, (tx) => finishJob(tx, job, "cancelled"));
    return "window_over";
  }
  if (!ratesAreFresh(rates, loaded.asOf)) log("worker vat.info: vat_rates_stale");

  // Outside any transaction: VIES may take seconds, and a read may be asked again.
  const need = viesNeeded(loaded.facts, rates, loaded.asOf);
  let input: ViesInput = { state: "not_asked" };
  let check: StoreVatInfoInput["check"] = null;
  if (need !== null) {
    const answer = await lookupVatNumber(vies, `${need.prefix}${need.number}`);
    const checkedAt = deps.now();
    check = { result: answer.result, checkedAt, consultationNumber: answer.consultationNumber };
    // ADR-012 §2.4: "an answer that changes nothing stores no version". The same answer as the
    // latest version keeps that version's time, so the block is equal and no version is stored;
    // every try keeps its own time in `vat_checks`.
    const before = loaded.latest === null ? null : viesOf(loaded.latest.block);
    const beforeAt = before === null ? Number.NaN : Date.parse(before.checked_at);
    const same =
      before !== null &&
      !Number.isNaN(beforeAt) &&
      before.result === answer.result &&
      before.consultation_number === answer.consultationNumber;
    input = {
      state: "answered",
      result: answer.result,
      checkedAt: same ? new Date(beforeAt) : checkedAt,
      consultationNumber: answer.consultationNumber,
    };
  }
  let block: VatBlock;
  try {
    block = vatInfo(loaded.facts, rates, input, loaded.asOf);
    // The contract's block once the row adds `version` and `as_of`; never stored otherwise.
    VatInfo.parse({ ...block, version: 1, as_of: loaded.asOf.toISOString() });
  } catch {
    // The same facts and table fail the same way on every run: end the job instead of asking
    // VIES again each lease. The receipt keeps its latest version (or `pending`).
    log("worker vat.info: vat_block_invalid");
    await withOrg(deps.db, job.orgId, (tx) => finishJob(tx, job, "cancelled"));
    return "invalid";
  }
  const unavailable = check?.result === "unavailable";
  const r = await withOrg(deps.db, job.orgId, (tx) =>
    storeVatInfo(tx, {
      jobId: job.jobId,
      claimToken: job.claimToken,
      actionId,
      check,
      block: block as unknown as Record<string, unknown>,
      ratesSnapshotId: rates.id,
      retryAfter: unavailable
        ? new Date(deps.now().getTime() + viesRetryDelayMs(loaded.attempts))
        : null,
    }),
  );
  const out = r.version === null ? "unchanged" : "stored";
  return r.requeued ? `${out}_requeued` : out;
}
