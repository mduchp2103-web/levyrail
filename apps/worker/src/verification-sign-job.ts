import { createHash, sign as edSign } from "node:crypto";
import {
  type Db,
  ReceiptSignRefused,
  ReceiptSignerDbError,
  type VerificationSignClaim,
  type VerificationSignJob,
  VerificationUnsignable,
  claimVerificationSignJobs,
  endVerificationSignJob,
  listReceiptSigningKeys,
  listVerificationSignatures,
  recordVerificationSignature,
  releaseVerificationSignJob,
  verificationSignInput,
  withOrg,
} from "@levyrail/db";
import { canonicalBytes, canonicalize, verifyVerificationReceipt } from "@levyrail/sdk";
import { MAX_PAYLOAD_BYTES, SIGNING_OFF_DEFER_MS, type SigningDeps } from "./receipt-sign-job.js";
import type { SigningKey } from "./receipt-signing.js";

/**
 * The verification signing job (ADR-032 §3.6): read `verification_sign_input`, add `iss`,
 * canonicalize with the SDK's one canonicalizer, sign the JWS signing input with Ed25519, check the
 * JWS with the SDK's verifier of verifications and the published key before anything is stored, then `record_verification_signature`
 * and act on its refusal class, as the action receipt signer does (receipt-sign-job.ts, ADR-018a
 * §2.4, §2.5). Same key, `kid`, issuer and gate. Only the `kid`, the verification id and reason
 * codes are logged: never the key, the payload or the claim token.
 */

/** Tests only. */
export interface VerificationSignHooks {
  /** Replaces the builder's read (a payload the self-check must refuse). */
  readonly input?: (db: Db, claim: VerificationSignClaim) => Promise<Record<string, unknown>>;
  /** Replaces the JWS header that is signed (one the self-check must refuse); never the checked one. */
  readonly header?: (kid: string) => string;
}

/**
 * While signing is off a job waits this long, as an action's. A release never ends a job and never
 * counts toward the database's backstop: claim_verification_sign_job (0162) cancels a job only at
 * its 10th lapsed lease, i.e. a worker that died (or stalled) holding it ten times.
 */
const RETRY_SECONDS = SIGNING_OFF_DEFER_MS / 1000;
/** A content that moved between the read and the record is signed anew after this long. */
const CONTENT_CHANGED_RETRY_SECONDS = 60;

export type VerificationSignOutcome =
  | "signed"
  | "released"
  | "ended_already_signed"
  | "ended_org_erased"
  | "ended_unsignable"
  | "released_content_changed"
  | "held_too_large"
  | "held_payload_malformed"
  | "self_check_failed"
  | "reconciled_signed"
  | "lease_lapsed"
  | "unknown_left";

const HEADER = (kid: string) =>
  canonicalize({ alg: "EdDSA", kid, typ: "levyrail-verification+jws" });
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const edSigner = (key: SigningKey, input: Uint8Array) =>
  new Uint8Array(edSign(null, input, key.privateKey));
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

export async function runVerificationSign(
  db: Db,
  signing: SigningDeps,
  job: VerificationSignJob,
  now: () => Date,
  hooks: VerificationSignHooks = {},
): Promise<VerificationSignOutcome> {
  const claim = { jobId: job.jobId, claimToken: job.claimToken };
  const key = signing.gate.key;
  // False from release or end: the claim was no longer live and nothing changed; the job is left
  // to whoever holds it now, or to the next claim once its lease ends.
  const release = async (): Promise<VerificationSignOutcome> =>
    (await releaseVerificationSignJob(db, claim, RETRY_SECONDS)) ? "released" : "unknown_left";
  // Only after LRR01, LRR02 or LRV01: the database refuses to end a job that is still signable.
  const end = async (o: VerificationSignOutcome): Promise<VerificationSignOutcome> =>
    (await endVerificationSignJob(db, claim)) ? o : "unknown_left";
  // The lease the claim granted has passed (a long batch, a stalled worker): nothing can be recorded,
  // released or ended under it. The job is left untouched; the next claim takes it, and that lapse
  // is what the database's backstop counts.
  const leaseLapsed = () => now().getTime() >= job.leaseUntil.getTime();
  const unsignable = (): Promise<VerificationSignOutcome> => {
    signing.log(
      `verification_held_for_review verification=${job.verificationId} reason=unsignable`,
    );
    return end("ended_unsignable");
  };
  if (leaseLapsed()) return "lease_lapsed";
  // Signing off or no key: the job waits (released); the worker never ends it for that.
  if (!signing.gate.on || key === null) return release();

  // 1. What to sign.
  let input: Record<string, unknown>;
  try {
    input = await (hooks.input ?? verificationSignInput)(db, claim);
  } catch (err) {
    if (err instanceof ReceiptSignRefused && err.refusal === "receipt_org_erased")
      return end("ended_org_erased");
    // One verification's data, not a signer fault: the gate stays on.
    if (err instanceof VerificationUnsignable) return unsignable();
    // The claim is gone before anything was signed (another run of this job ended it, or its lease
    // passed): nothing is stored by this run; the job is left, as at the record (#2358).
    if (err instanceof ReceiptSignerDbError && err.code === "55P03") {
      signing.log(`verification_claim_gone verification=${job.verificationId} step=input`);
      return "unknown_left";
    }
    throw err;
  }

  // 2. The bytes and the signature, checked with the published key before anything is stored.
  const payload = canonicalBytes({ ...input, iss: key.issuer });
  if (payload.length > MAX_PAYLOAD_BYTES) {
    // The builder refuses a payload over 15872 bytes before iss (LRV01), so only an issuer too long
    // for the rest gets here: a signer setting, not this verification's. The database would refuse
    // to end a job that is still signable, so it waits (released, which never ends it) and is logged.
    signing.log(
      `verification_held_for_review verification=${job.verificationId} reason=payload_too_large`,
    );
    await releaseVerificationSignJob(db, claim, RETRY_SECONDS);
    return "held_too_large";
  }
  const header = (hooks.header ?? HEADER)(key.kid);
  const signingInput = `${b64u(new TextEncoder().encode(header))}.${b64u(payload)}`;
  const signature = (signing.sign ?? edSigner)(key, new TextEncoder().encode(signingInput));
  const published = (await listReceiptSigningKeys(db, key.issuer)).find((r) => r.kid === key.kid);
  if (published === undefined) {
    signing.gate.turnOff(now(), "key_not_found");
    return release();
  }
  // The JWS as a verifier of verifications takes it (ADR-032 §3.6): the published key in a JWKS of
  // the issuer, as /.well-known serves it, and this job's verification id. The SDK checks the exact
  // header, the Ed25519 signature, the payload's exact keys and forms, the id and the issuer.
  const jwks = {
    issuer: key.issuer,
    keys: [
      {
        kty: "OKP",
        crv: "Ed25519",
        alg: "EdDSA",
        kid: key.kid,
        x: b64u(published.publicKey),
        status: "active",
      },
    ],
  };
  const verdict = await (signing.verifyVerification ?? verifyVerificationReceipt)(
    `${signingInput}.${b64u(signature)}`,
    jwks,
    { expectedIssuer: key.issuer, expectedVerificationId: job.verificationId },
  );
  if (verdict.result === "malformed") {
    // The signature verified, but the SDK refuses this JWS's header or payload (its keys, forms or
    // id): one verification's data, or a builder the SDK does not follow yet, not a signer fault.
    // As the action signer (C4 S1 on #1463): only this job waits; signing stays on for every other
    // tenant. Never sent to the database; only the reason code is logged, never the payload.
    signing.log(
      `verification_held_for_review verification=${job.verificationId} kid=${key.kid} reason=payload_malformed`,
    );
    await releaseVerificationSignJob(db, claim, RETRY_SECONDS);
    return "held_payload_malformed";
  }
  if (verdict.result !== "valid") {
    // A signature, key or issuer verdict: the signer is at fault. Never sent to the database.
    // Signing stops and the job waits for a fixed signer. Only the SDK's result is logged.
    signing.log(
      `verification_self_check_failed verification=${job.verificationId} kid=${key.kid} reason=${verdict.result}`,
    );
    signing.gate.turnOff(now(), "self_verify_failed");
    await release();
    return "self_check_failed";
  }
  const digest = new Uint8Array(createHash("sha256").update(payload).digest());
  const record = () =>
    recordVerificationSignature(db, claim, {
      payload,
      payloadSha256: digest,
      kid: key.kid,
      signature,
    });

  if (leaseLapsed()) return "lease_lapsed";

  // 3. Store it; act on the refusal class; an unknown outcome is reconciled by a read (rule 5).
  //
  // At most two record calls, as runReceiptSign. The action signer asks the `jobs` table whether
  // its claim is still live; no tenant role (and so not levyrail_worker) can read
  // verification_sign_jobs. Instead the claim is probed with verification_sign_input, which changes
  // nothing and raises 55P03 unless the claim is live: since the writer marks the job done in the
  // same statement that stores the row, a live claim after a read that found no row means the first
  // call did not commit (its FOR UPDATE also waits for a commit still in flight), so a second call
  // cannot sign twice. 55P03 means gone (another holder, an ended lease, or a late commit): the job
  // is left, never called again. A 55P03 on the second call is read back once more, never called.
  for (let attempt = 0; ; attempt++) {
    try {
      await record();
      await signing.afterRecord?.();
      return "signed";
    } catch (err) {
      if (err instanceof ReceiptSignRefused) {
        switch (err.refusal) {
          case "receipt_already_signed":
            return end("ended_already_signed");
          case "receipt_org_erased":
            return end("ended_org_erased");
          case "receipt_content_changed":
            // A decided verification's content moved under the claim (its read rows): still
            // signable, so it is not ended; signed anew from a fresh read after a short wait.
            signing.log(
              `verification_content_changed verification=${job.verificationId} kid=${key.kid}`,
            );
            return (await releaseVerificationSignJob(db, claim, CONTENT_CHANGED_RETRY_SECONDS))
              ? "released_content_changed"
              : "unknown_left";
          case "receipt_key_unusable":
            signing.gate.turnOff(now(), "key_unusable");
            return release();
          case "receipt_drift":
            // 0163 never raises it; were it to, nothing was stored: leave the claim to lapse.
            throw err;
        }
      }
      if (err instanceof VerificationUnsignable) return unsignable();
      const gone = err instanceof ReceiptSignerDbError && err.code === "55P03";
      // The database answered: nothing was stored; the claim lapses and the job runs again.
      if (err instanceof ReceiptSignerDbError && err.code !== undefined && !gone) throw err;
      if (attempt > 0 && !gone) throw err;
      // Unknown outcome: read what is stored before anything else.
      const rows = await withOrg(db, job.orgId, (tx) =>
        listVerificationSignatures(tx, job.verificationId),
      );
      if (rows.some((r) => r.kid === key.kid && sameBytes(r.payload, payload)))
        return "reconciled_signed";
      let live: boolean;
      try {
        await verificationSignInput(db, claim);
        live = true;
      } catch (probe) {
        if (probe instanceof ReceiptSignRefused && probe.refusal === "receipt_org_erased")
          return end("ended_org_erased");
        if (probe instanceof VerificationUnsignable) return unsignable();
        if (!(probe instanceof ReceiptSignerDbError && probe.code === "55P03")) throw probe;
        live = false;
      }
      // Not stored and no longer ours: another claim holds it, or its lease ended. Leave it.
      if (!live) return "unknown_left";
      // Not stored and still ours: calling once more cannot sign twice.
      if (attempt > 0) throw err;
    }
  }
}

/** The longest lease `claim_verification_sign_job` grants (0162). */
const MAX_LEASE_SECONDS = 600;

/**
 * One pass of verification signing, in the worker loop's cadence right after its batch: claims due
 * `verification_sign_jobs` only while the signing gate is on (as `kindsFor` does for the
 * `receipt_sign` kinds: no growing claim count while off), and signs each. A job that throws is
 * reported and left to its lease (a lapse: the database cancels a job at its 10th); the rest still
 * run. Returns how many jobs were claimed: the loop waits its poll interval only when this and its
 * own batch are both 0.
 */
export async function runVerificationSignPass(
  deps: { readonly db: Db; readonly signing?: SigningDeps | undefined; readonly now: () => Date },
  leaseSeconds: number,
  batch: number,
  onError: (e: unknown) => void,
  stopped: () => boolean = () => false,
): Promise<number> {
  const signing = deps.signing;
  if (signing?.gate.on !== true) return 0;
  const claimed = await claimVerificationSignJobs(
    deps.db,
    Math.min(Math.max(1, batch), 100),
    Math.min(Math.max(1, leaseSeconds), MAX_LEASE_SECONDS),
  );
  for (const job of claimed) {
    if (stopped()) break;
    try {
      await runVerificationSign(deps.db, signing, job, deps.now);
    } catch (e) {
      onError(e);
    }
  }
  return claimed.length;
}
