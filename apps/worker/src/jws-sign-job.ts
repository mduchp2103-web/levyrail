import { sign as edSign } from "node:crypto";
import {
  type ClaimedSignJob,
  type Db,
  ReceiptSignRefused,
  ReceiptSignerDbError,
  type SignedBytes,
  listReceiptSigningKeys,
} from "@levyrail/db";
import { canonicalBytes, canonicalize } from "@levyrail/sdk";
import { MAX_PAYLOAD_BYTES, SIGNING_OFF_DEFER_MS, type SigningDeps } from "./receipt-sign-job.js";
import type { SigningKey } from "./receipt-signing.js";

/**
 * One signing job of ADR-034 (a confirmation, an evidence pack's list), as the verification signer does
 * it (verification-sign-job.ts, ADR-018a §2.4, §2.5): read what the database gives to sign, add `iss`,
 * canonicalize with the SDK's one canonicalizer, sign the JWS signing input, check the JWS with the
 * SDK's verifier and the published key, then record it and act on the refusal class. Only the `kid`,
 * the job's label and reason codes are logged: never the key, the payload or the claim token.
 */
export interface JwsSubject {
  /** For the log: the kind and the id, such as `confirmation=<uuid>`. */
  readonly label: string;
  readonly typ: string;
  /** The payload without `iss`. It changes nothing, so it also tells whether the claim is live. */
  readonly input: () => Promise<Record<string, unknown>>;
  /** The SDK's verdict on the JWS, with a JWKS of the issuer's one published key. */
  readonly verify: (jws: string, jwks: unknown, issuer: string) => Promise<string>;
  readonly record: (s: SignedBytes) => Promise<unknown>;
  readonly release: (retrySeconds: number) => Promise<boolean>;
  /** Only after a refusal the database ends a job for (already signed, org erased). */
  readonly end: () => Promise<boolean>;
  /**
   * After "content changed": ends the job when nothing is left to sign for good, and says whether it did.
   * Absent: a change always leaves something to sign.
   */
  readonly endIfVoid?: () => Promise<boolean>;
  /** The stored signatures, read after an unknown outcome (rule 5). */
  readonly stored: () => Promise<readonly { readonly kid: string; readonly payload: Uint8Array }[]>;
}

export type JwsSignOutcome =
  | "signed"
  | "released"
  | "released_content_changed"
  | "ended_already_signed"
  | "ended_org_erased"
  | "ended_void"
  | "held_too_large"
  | "held_no_pack"
  | "held_key_unusable"
  | "held_not_built"
  | "held_payload_malformed"
  | "self_check_failed"
  | "reconciled_signed"
  | "lease_lapsed"
  | "unknown_left";

const RETRY_SECONDS = SIGNING_OFF_DEFER_MS / 1000;
/** After "content changed": a minute, doubled with each claim up to an hour, so a stuck job costs little. */
const changedRetrySeconds = (claims: number): number =>
  Math.min(RETRY_SECONDS, 60 * 2 ** Math.min(Math.max(claims, 1) - 1, 6));

const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const utf8 = (s: string) => new TextEncoder().encode(s);
const edSigner = (key: SigningKey, input: Uint8Array) =>
  new Uint8Array(edSign(null, input, key.privateKey));
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);
const refusalOf = (err: unknown) => (err instanceof ReceiptSignRefused ? err.refusal : null);
const claimGone = (err: unknown) => err instanceof ReceiptSignerDbError && err.code === "55P03";

export async function runJwsSign(
  db: Db,
  signing: SigningDeps,
  job: ClaimedSignJob,
  now: () => Date,
  subject: JwsSubject,
): Promise<JwsSignOutcome> {
  const { label } = subject;
  const key = signing.gate.key;
  // False from release or end: the claim was no longer live and nothing changed.
  const release = async (o: JwsSignOutcome, seconds = RETRY_SECONDS): Promise<JwsSignOutcome> =>
    (await subject.release(seconds)) ? o : "unknown_left";
  const end = async (o: JwsSignOutcome): Promise<JwsSignOutcome> =>
    (await subject.end()) ? o : "unknown_left";
  const changed = async (): Promise<JwsSignOutcome> =>
    (await subject.endIfVoid?.()) === true
      ? "ended_void"
      : release("released_content_changed", changedRetrySeconds(job.claims));
  const held = (reason: string) => {
    signing.log(`signing_held_for_review ${label} kid=${key?.kid ?? "-"} reason=${reason}`);
  };
  // Nothing can be recorded, released or ended under a lease that has passed: the next claim takes it.
  const leaseLapsed = () => now().getTime() >= job.leaseUntil.getTime();
  if (leaseLapsed()) return "lease_lapsed";
  // Signing off or no key: the job waits; the worker never ends it for that.
  if (!signing.gate.on || key === null) return release("released");

  // 1. What to sign.
  let input: Record<string, unknown>;
  try {
    input = await subject.input();
  } catch (err) {
    if (refusalOf(err) === "receipt_org_erased") return end("ended_org_erased");
    if (refusalOf(err) === "receipt_content_changed") return changed();
    if (claimGone(err)) return "lease_lapsed"; // what was to be signed took too long to make
    throw err;
  }

  // 2. The bytes and the signature, checked with the published key before anything is stored.
  const payload = canonicalBytes({ ...input, iss: key.issuer });
  if (payload.length > MAX_PAYLOAD_BYTES) {
    held("payload_too_large");
    await subject.release(RETRY_SECONDS);
    return "held_too_large";
  }
  const header = canonicalize({ alg: "EdDSA", kid: key.kid, typ: subject.typ });
  const signingInput = `${b64u(utf8(header))}.${b64u(payload)}`;
  const signature = (signing.sign ?? edSigner)(key, utf8(signingInput));
  const published = (await listReceiptSigningKeys(db, key.issuer)).find((r) => r.kid === key.kid);
  if (published === undefined) {
    signing.gate.turnOff(now(), "key_not_found");
    return release("released");
  }
  const x = b64u(published.publicKey);
  const jwks = {
    issuer: key.issuer,
    keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", kid: key.kid, x, status: "active" }],
  };
  const verdict = await subject.verify(`${signingInput}.${b64u(signature)}`, jwks, key.issuer);
  if (verdict === "malformed") {
    // The SDK refuses the form (it may not have come to the signature): this job's data, or a builder
    // the SDK does not follow yet. Only this job waits; signing stays on for every other tenant.
    held("payload_malformed");
    await subject.release(RETRY_SECONDS);
    return "held_payload_malformed";
  }
  if (verdict !== "valid") {
    // The signer is at fault: nothing is sent to the database, and signing stops.
    signing.log(`signing_self_check_failed ${label} kid=${key.kid} reason=${verdict}`);
    signing.gate.turnOff(now(), "self_verify_failed");
    await release("released");
    return "self_check_failed";
  }
  if (leaseLapsed()) return "lease_lapsed";

  // 3. Store it. At most two record calls: the writer ends the job in the statement that stores the
  // row, so a claim that is still live after a read that found no row means the first call did not
  // commit. A claim that is gone is left, never called again (rule 5).
  for (let attempt = 0; ; attempt++) {
    try {
      await subject.record({ payload, kid: key.kid, signature });
      await signing.afterRecord?.();
      return "signed";
    } catch (err) {
      switch (refusalOf(err)) {
        case "receipt_already_signed":
          return end("ended_already_signed");
        case "receipt_org_erased":
          return end("ended_org_erased");
        case "receipt_content_changed":
          return changed();
        case "receipt_key_unusable":
          signing.gate.turnOff(now(), "key_unusable");
          return release("released");
        case "receipt_drift":
          throw err; // never raised for these kinds; nothing was stored
        case null:
      }
      const gone = claimGone(err);
      // The database answered: nothing was stored; the claim lapses and the job runs again.
      if (err instanceof ReceiptSignerDbError && err.code !== undefined && !gone) throw err;
      const rows = await subject.stored();
      if (rows.some((r) => r.kid === key.kid && sameBytes(r.payload, payload)))
        return "reconciled_signed";
      try {
        await subject.input();
      } catch (probe) {
        if (refusalOf(probe) === "receipt_org_erased") return end("ended_org_erased");
        if (refusalOf(probe) === "receipt_content_changed") return changed();
        if (claimGone(probe)) return "unknown_left";
        throw probe;
      }
      if (attempt > 0) throw err;
    }
  }
}

/**
 * A job that was claimed, not started and not taken back, most often because its lease had already
 * passed; then the database will count a lapse for a job that never ran (F16-9). The loop logs the name only.
 */
export class ReleaseRefusedError extends Error {
  override readonly name = "ReleaseRefusedError";
  constructor(readonly jobId: string) {
    super(`signing job ${jobId} was not started and could not be released`);
  }
}

/** The longest lease the claim functions grant. */
const MAX_LEASE_SECONDS = 600;

/**
 * One pass over one queue: claims only while the signing gate is on, and runs each job. A job that
 * throws is reported and left to its lease; the rest still run. Returns how many were claimed.
 */
export async function runJwsSignPass<J extends ClaimedSignJob>(
  deps: { readonly db: Db; readonly signing?: SigningDeps | undefined; readonly now: () => Date },
  claim: (db: Db, limit: number, leaseSeconds: number) => Promise<J[]>,
  run: (db: Db, signing: SigningDeps, job: J, now: () => Date) => Promise<unknown>,
  release: (db: Db, job: J, retrySeconds: number) => Promise<boolean>,
  leaseSeconds: number,
  batch: number,
  onError: (e: unknown) => void,
  stopped: () => boolean = () => false,
): Promise<number> {
  const signing = deps.signing;
  if (signing?.gate.on !== true) return 0;
  const lease = Math.min(Math.max(1, leaseSeconds), MAX_LEASE_SECONDS);
  const claimed = await claim(deps.db, Math.min(Math.max(1, batch), 100), lease);
  for (const [i, job] of claimed.entries()) {
    // The first needs no check of its lease. A later one needs half of its lease: a slow job may have used up the rest.
    const late = i > 0 && job.leaseUntil.getTime() - deps.now().getTime() < lease * 500;
    try {
      // A job not started goes back at once: a lapse would count as a fault of its own.
      if (late || stopped()) {
        if (!(await release(deps.db, job, 1))) onError(new ReleaseRefusedError(job.jobId));
      } else await run(deps.db, signing, job, deps.now);
    } catch (e) {
      onError(e);
    }
  }
  return claimed.length;
}
