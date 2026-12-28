import { type Db, noteSiteRead } from "@levyrail/db";

/** F16-48, L1-1: the job kinds that read the customer's own site; their time counts per org. */
export const SITE_READ_KINDS: ReadonlySet<string> = new Set(["dispatch", "reconcile", "verify"]);

/** The SQLSTATE of an error or of one of its causes (the driver wraps it). */
function stateOf(e: unknown): string | undefined {
  for (let x: unknown = e, depth = 0; x instanceof Error && depth < 5; x = x.cause, depth++) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
}

/**
 * The note of 0194 about a job the worker holds: "held" when the job holds no claim any more
 * (P0002; the note waits for the org's next held job), else the org's slow-until time (null
 * when not slow), or the error.
 */
export async function noteSite(
  db: Db,
  job: { readonly jobId: string; readonly claimToken: string },
  slow: boolean,
  now: Date,
  leaseSeconds: number,
): Promise<{ readonly until: Date | null } | "held" | { readonly error: unknown }> {
  try {
    return { until: await noteSiteRead(db, job, slow, now, leaseSeconds) };
  } catch (e) {
    return stateOf(e) === "P0002" ? "held" : { error: e };
  }
}
