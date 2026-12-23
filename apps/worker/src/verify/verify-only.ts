/**
 * The read of a verify-only call (ADR-032 §3.3, §3.4): one claimed `verification_jobs` row is read
 * through the same connector port as an action's, judged by the type's own judge, mapped to a
 * verdict by the closed table of §3.3, and stored with its evidence by `record_verification_read`
 * in one transaction with the verdict and its event (rule 3).
 *
 * - **The plan** comes from the adapter's `verification_plan` on a synthetic snapshot, built in
 *   memory and never stored or signed (§3.4 point 1).
 * - **The read** names the verification, not an action: the port takes `since`, `object_id` and the
 *   account from its row (§3.4 point 2), and no used-once evidence key applies (point 3).
 * - **Rule 6:** `VERIFIED` only when at least one read was planned and every one passed; a read that
 *   is missing or cannot be judged is never a pass.
 */
import {
  ACTION_SNAPSHOT_SCHEMA,
  type ActionSnapshot,
  type AdapterRegistry,
} from "@levyrail/actions-core";
import {
  CONNECTOR_CHECK,
  type ConnectorCheckRead,
  type ConnectorPort,
  type ConnectorRead,
  type ConnectorReadRequest,
} from "@levyrail/connectors-verified";
import {
  type Db,
  type VerificationCheckInput,
  type VerificationJob,
  type VerificationReadInput,
  recordVerificationRead,
} from "@levyrail/db";
import { connectorRequestFor, judgeConnectorRead } from "./connector-check.js";

const MISMATCH = new Set(["title", "status", "text", "properties", "wrong_parent", "author", "amount", "currency"]); // prettier-ignore
const NOT_FOUND = new Set(["item_not_found", "page_not_found", "reported_not_in_channel", "reported_not_in_payment"]); // prettier-ignore
const PENDING = new Set(["pending", "not_published"]);
/** The stored code's form (0151): anything else is stored as `malformed`. */
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
/** The stored object key's form (0154): printable ASCII, at most 512 bytes; else none is stored. */
const OBJECT_KEY = /^[!-~]{1,512}$/;
/** The age check: its `failed` is the code wherever it comes from (0154 pairs the two). */
const AGE = "object_older_than_token";

/** What `verifications.payload` holds: `prepare`'s `payload_schema` and `payload` (§3.4, §3.5). */
export interface StoredVerificationPayload {
  readonly payload_schema: string;
  readonly payload: { readonly [key: string]: unknown };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The stored payload, or null when it is gone (cleared, erased) or not of that form. */
export function storedPayload(v: unknown): StoredVerificationPayload | null {
  if (!isObject(v) || typeof v.payload_schema !== "string" || !isObject(v.payload)) return null;
  return { payload_schema: v.payload_schema, payload: v.payload };
}

/** The duplicate key of §3.4, the evidence's `object_id`, or null when it is not of the stored form. */
export function objectKeyOf(objectId: unknown): string | null {
  return typeof objectId === "string" && OBJECT_KEY.test(objectId) ? objectId : null;
}

/** One planned read as judged, with what the verdict needs. */
interface Judged {
  readonly check: VerificationCheckInput;
  /** The port's error code when the provider was never answered; null when it answered. */
  readonly portError: string | null;
  readonly judged: ConnectorCheckRead;
}

const code = (c: string | null | undefined): string =>
  typeof c === "string" && CODE.test(c) ? c : "malformed";

/**
 * The verdict of §3.3 from the reads, in plan order: the first read that did not pass decides.
 * Exported for its own tests; pure.
 */
export function verdictOf(
  reads: readonly Pick<Judged, "portError" | "judged">[],
): Pick<VerificationReadInput, "verdict" | "code" | "failed"> {
  if (reads.length > 0 && reads.every((r) => r.judged.result === "pass"))
    return { verdict: "VERIFIED", code: null, failed: null };
  const first = reads.find((r) => r.judged.result !== "pass");
  if (first === undefined) return { verdict: "UNVERIFIABLE", code: "invalid_plan", failed: null };
  if (first.portError !== null) {
    const c = code(first.portError);
    return c === "provider_unavailable"
      ? { verdict: "PENDING", code: c, failed: null }
      : { verdict: "UNVERIFIABLE", code: c, failed: c === AGE ? c : null };
  }
  const e = first.judged.evidence;
  if (first.judged.result === "fail") {
    const c = code(e.failed);
    if (MISMATCH.has(c)) return { verdict: "MISMATCH", code: c, failed: c };
    // `object_older_than_token` (§3.3, the age check): the object exists, but this call cannot
    // show it was made after `since`; any other failure is not in the table either.
    return { verdict: "UNVERIFIABLE", code: c, failed: c === AGE ? c : null };
  }
  const c = code(e.error);
  if (NOT_FOUND.has(c)) return { verdict: "NOT_FOUND", code: c, failed: null };
  if (PENDING.has(c)) return { verdict: "PENDING", code: c, failed: null };
  return { verdict: "UNVERIFIABLE", code: c, failed: c === AGE ? c : null };
}

export interface VerifyOnlyDeps {
  readonly db: Db;
  readonly registry: AdapterRegistry;
  /** The connector port of the job's org (`connectorReadPort(deps, orgId)`). */
  readonly port: (orgId: string) => ConnectorPort;
  readonly now?: () => Date;
}

/** Reads, judges and records one claimed job; the answer is `record_verification_read`'s. */
export async function runVerificationJob(
  deps: VerifyOnlyDeps,
  job: VerificationJob,
): ReturnType<typeof recordVerificationRead> {
  const now = deps.now ?? (() => new Date());
  const claim = { jobId: job.jobId, claimToken: job.claimToken };
  const decided = (
    verdict: Pick<VerificationReadInput, "verdict" | "code" | "failed">,
    checks: readonly VerificationCheckInput[] = [],
    found: Pick<VerificationReadInput, "matchedBy" | "objectKey"> = {
      matchedBy: null,
      objectKey: null,
    },
  ) => recordVerificationRead(deps.db, claim, { ...verdict, checks, ...found });

  // No payload to judge against: never judged, never a pass (§3.5).
  const stored = storedPayload(job.payload);
  if (stored === null) return decided({ verdict: "UNVERIFIABLE", code: "payload_gone", failed: null }); // prettier-ignore
  // The type must still be verifiable, of the row's provider (the registry is the worker's own).
  const v = deps.registry.verifiable(job.type);
  if (v === null || v.provider !== job.provider)
    return decided({ verdict: "UNVERIFIABLE", code: "invalid_plan", failed: null });

  const snapshot = {
    schema: ACTION_SNAPSHOT_SCHEMA,
    action_type: job.type,
    payload: stored.payload,
    payload_schema: stored.payload_schema,
  } as unknown as ActionSnapshot;
  let plan: ReturnType<typeof v.adapter.verification_plan>;
  try {
    plan = v.adapter.verification_plan(snapshot);
  } catch {
    plan = [];
  }
  const reads = plan.filter((p) => p.check === CONNECTOR_CHECK);
  // Exactly one connector read is made for a verification (one check per job, 0152): a plan with
  // none, more than one, or another kind of check is not one this call can decide.
  if (reads.length !== 1 || plan.length !== 1)
    return decided({ verdict: "UNVERIFIABLE", code: "invalid_plan", failed: null });

  const port = deps.port(job.orgId) as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>;
  const judged: Judged[] = [];
  for (const p of reads) {
    const req = connectorRequestFor(p.params, { verification_id: job.verificationId });
    let read: ConnectorRead<unknown>;
    let j: ConnectorCheckRead;
    try {
      read = req === null ? { result: "unavailable", code: "read_failed" } : await port(req);
      j = judgeConnectorRead(p.params, read);
    } catch {
      // A port or judge that throws is recorded now, never retried by lost leases; nothing from the
      // exception is stored (it could hold a header).
      return decided({ verdict: "UNVERIFIABLE", code: "read_failed", failed: null });
    }
    const at = now();
    const c = j.result === "pass" ? null : code(j.result === "fail" ? j.evidence.failed : j.evidence.error); // prettier-ignore
    judged.push({
      judged: j,
      portError: read.result === "ok" ? null : code(read.code),
      check: {
        check: CONNECTOR_CHECK,
        result: j.result,
        code: c,
        evidence: { fetched_at: at.toISOString(), ...j.evidence },
        checkedAt: at,
      },
    });
  }
  const verdict = verdictOf(judged);
  const checks = judged.map((j) => j.check);
  if (verdict.verdict !== "VERIFIED") return decided(verdict, checks);
  // How the object was found: the judge's word when it says (a refund matched by the reported id
  // or by a search), else the type's rule: "found by key" is a search, an id is reported (§3.4).
  const said = judged[0]?.judged.evidence.matched_by;
  const matchedBy =
    said === "reported" || said === "search"
      ? said
      : v.rule.kind === "by_key"
        ? "search"
        : "reported";
  // The duplicate key (§3.4): the evidence's `object_id`, also for types found by a key.
  const objectId = judged[0]?.judged.evidence.object_id;
  return decided(verdict, checks, {
    matchedBy,
    objectKey: objectKeyOf(objectId),
  });
}
