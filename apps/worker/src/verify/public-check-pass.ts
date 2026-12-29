/**
 * The lane of the checks of a public page (ADR-038 §2.4, §2.7): apart from every customer's reads,
 * at most two at a time over all workers (the database counts). Each check is claimed and read once:
 * one whose answer cannot be stored ends `read_interrupted` at once, one that is cut off at a later
 * claim, and neither is read again. With the switch off nothing is read, and what waits is ended.
 */
import {
  type PublicPageOptions,
  type PublicPageRead,
  readPublicPage,
} from "@levyrail/bounded-http";
import {
  type Db,
  type PublicCheckJob,
  type PublicCheckRecord,
  VerificationDbError,
  claimPublicCheck,
  expirePublicChecks,
  recordPublicCheck,
} from "@levyrail/db";
import { errorLabel } from "../error-label.js";
import { publicPageVerdict } from "./public-page.js";

/** The one value of `LEVYRAIL_PUBLIC_CHECK` that turns the checks on. */
export const publicCheckOn = (env: Readonly<Record<string, string | undefined>>): boolean =>
  env["LEVYRAIL_PUBLIC_CHECK"] === "on";

export const PUBLIC_CHECK_LANES = 2;
/** ADR-038 §2.4: 10 seconds and 2 MB in all. The lease leaves room to compare and to store. */
export const PUBLIC_CHECK_LIMITS = { timeoutMs: 10_000, maxBytes: 2_000_000 } as const;
export const PUBLIC_CHECK_LEASE_SECONDS = 30;
/** While one lane reads, the free one looks for work this often. */
const LOOK_AGAIN_MS = 500;
/** With the switch off, what waits is ended this often; addresses past their time go this often. */
export const PUBLIC_CHECK_SWEEP_MS = 60_000;
export const PUBLIC_CHECK_EXPIRE_MS = 3_600_000;

export interface PublicCheckPassDeps {
  readonly on: boolean;
  readonly now?: () => number;
  /** Replaced only in tests. */
  readonly read?: (address: string) => Promise<PublicPageRead>;
  /** By class and code only: an error's message can carry an address or a text. */
  readonly log?: (line: string) => void;
}

const LIMITS: PublicPageOptions = {
  ...PUBLIC_CHECK_LIMITS,
  devPrivateHosts: new Set(),
  // The database keeps the refused hosts and asks them at the claim; a redirect stays on the site.
  refusedHosts: new Set(),
};

/** What is stored of one read: its verdict in the words of §2.4 and facts that name no page. */
export function publicCheckRecord(
  read: PublicPageRead,
  asked: { readonly address: string; readonly expected: string },
  readAt: Date,
): PublicCheckRecord {
  const { verdict, code } = publicPageVerdict(read, asked);
  const codes = { VERIFIED: null, MISMATCH: "text", NOT_FOUND: "page_not_found" } as const;
  return {
    verdict,
    code:
      verdict !== "UNVERIFIABLE"
        ? codes[verdict]
        : // Of the reader, `blocked_host` is a redirect the rules refuse (§2.4 step 2). A host whose
          // owner refused us is the database's to say, before any read.
          code === "blocked_host" || code?.startsWith("address_") === true
          ? "address_refused"
          : code,
    evidence: {
      fetched_at: readAt.toISOString(),
      redirects: read.redirects,
      ...(read.addressClass === null ? {} : { address_class: read.addressClass }),
      ...(read.status === null ? {} : { status: read.status }),
      ...(read.kind === "page" ? { type: read.type, bytes: read.bytes } : {}),
    },
    checkedAt: readAt,
  };
}

/** A pass for the loop; it keeps the times of its sweeps, so make one per process. */
export function publicCheckPass(deps: PublicCheckPassDeps) {
  const now = deps.now ?? Date.now;
  const read = deps.read ?? ((address: string) => readPublicPage(address, LIMITS));
  let sweptAt = -Infinity;
  let expiredAt = -Infinity;
  const due = (last: number, every: number) => now() - last >= every || now() < last;

  /** Whether the verdict of the one read is stored. */
  const one = async (db: Db, job: PublicCheckJob): Promise<boolean> => {
    const asked = { address: job.url, expected: job.contains };
    let answer = "none";
    const store = async (record: PublicCheckRecord) => {
      try {
        await recordPublicCheck(db, job, record);
      } catch (e) {
        // The claim is over, or the answer has a form the database does not take: no second try helps.
        if (e instanceof VerificationDbError && /^(?:55P03|2)/.test(e.code ?? "")) throw e;
        await recordPublicCheck(db, job, record);
        deps.log?.(
          `public check: stored at the second try answer=${answer} class=${errorLabel(e)}`,
        );
      }
    };
    try {
      const page = await read(job.url);
      answer = page.kind === "unread" ? page.code : page.kind;
      await store(publicCheckRecord(page, asked, new Date(now())));
      return true;
    } catch (e) {
      // The lane is freed and the text goes now, not when the lease is over. If this is not stored
      // either (the claim is no longer this one's, or the database is away), a later claim ends it.
      const ended = await recordPublicCheck(db, job, {
        verdict: "UNVERIFIABLE",
        code: "read_interrupted",
        evidence: {},
        checkedAt: new Date(now()),
      }).then(
        () => "read_interrupted",
        () => "not stored",
      );
      deps.log?.(`public check: ${ended} answer=${answer} class=${errorLabel(e)}`);
      return false;
    }
  };

  /** The number of checks read and stored. */
  return async (db: Db, stopped: () => boolean): Promise<number> => {
    if (due(expiredAt, PUBLIC_CHECK_EXPIRE_MS)) {
      expiredAt = now();
      await expirePublicChecks(db);
    }
    if (!deps.on) {
      if (due(sweptAt, PUBLIC_CHECK_SWEEP_MS)) {
        sweptAt = now();
        await claimPublicCheck(db, { on: false, leaseSeconds: PUBLIC_CHECK_LEASE_SECONDS });
      }
      return 0;
    }
    let reading = 0;
    let done = 0;
    const lane = async (): Promise<void> => {
      while (!stopped()) {
        const job = await claimPublicCheck(db, {
          on: true,
          leaseSeconds: PUBLIC_CHECK_LEASE_SECONDS,
        });
        if (job === null) {
          // A check asked for while the other lane reads does not wait for that read.
          if (reading === 0) return;
          await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
          continue;
        }
        reading += 1;
        try {
          if (await one(db, job)) done += 1;
        } finally {
          reading -= 1;
        }
      }
    };
    const lanes = await Promise.allSettled(Array.from({ length: PUBLIC_CHECK_LANES }, lane));
    for (const l of lanes) if (l.status === "rejected") throw l.reason;
    return done;
  };
}
