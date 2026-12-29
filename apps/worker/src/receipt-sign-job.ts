import { createHash, sign as edSign } from "node:crypto";
import {
  type ClaimedJob,
  type Db,
  ReceiptSignRefused,
  ReceiptSignerDbError,
  deferSigningJob,
  finishJob,
  jobs,
  listReceiptSignatures,
  listReceiptSigningKeys,
  receiptSignInput,
  recordReceiptSignature,
  withOrg,
} from "@levyrail/db";
import {
  canonicalBytes,
  canonicalize,
  type verifyVerificationReceipt,
  verifyReceipt,
} from "@levyrail/sdk";
import { and, eq } from "drizzle-orm";
import type { SigningGate, SigningKey } from "./receipt-signing.js";

/**
 * The signing job (ADR-018a §2.5): read `receipt_sign_input`, add `iss` and `receipt_version`,
 * canonicalize with the SDK's one canonicalizer, sign the JWS signing input with Ed25519, verify
 * that JWS with the published key (§2.2), then `record_receipt_signature`, and act on its refusal
 * class (§2.4). The key never leaves this process; only the `kid` and reason codes are logged.
 */
export interface SigningDeps {
  readonly gate: SigningGate;
  /** The Ed25519 signer; tests replace it (a garbage signature is never recorded, §4 test 5). */
  readonly sign?: (key: SigningKey, input: Uint8Array) => Uint8Array;
  /** Tests only: runs after the recording transaction committed (an outcome lost on the way). */
  readonly afterRecord?: () => Promise<void>;
  /** The SDK's verifier; tests replace it (a payload a later SDK refuses, C4 S1 on #1463). */
  readonly verify?: typeof verifyReceipt;
  /** The SDK's verifier of verifications (verification-sign-job.ts); tests replace it. */
  readonly verifyVerification?: typeof verifyVerificationReceipt;
  readonly log: (line: string) => void;
}

/** How long a signing job waits while signing is off (§2.5: deferred one hour, never cancelled). */
export const SIGNING_OFF_DEFER_MS = 3_600_000;
/** The payload's limit (ADR-018 §2): a larger receipt is never signed; it reads held_for_review. */
export const MAX_PAYLOAD_BYTES = 16_384;

const HEADER = (kid: string) => canonicalize({ alg: "EdDSA", kid, typ: "levyrail-receipt+jws" });
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const edSigner = (key: SigningKey, input: Uint8Array) =>
  new Uint8Array(edSign(null, input, key.privateKey));
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * The database answered the record call and nothing was stored (receipt-signer.ts, outcomes): a
 * SQLSTATE on the wrapper's own error. Two answers are not that: 55P03 (the claim is gone, which
 * includes a lost earlier call of this job that did commit) and any error that is not the
 * wrapper's (BEGIN, the org setting, COMMIT): both are read back.
 */
const refusedOutright = (err: unknown): boolean =>
  err instanceof ReceiptSignerDbError && err.code !== undefined && err.code !== "55P03";
const claimGone = (err: unknown): boolean =>
  err instanceof ReceiptSignerDbError && err.code === "55P03";

export type SignOutcome =
  | "signed"
  | "nothing_to_sign"
  | "deferred"
  | "ended_already_signed"
  | "ended_org_erased"
  | "ended_content_changed"
  | "ended_drift"
  | "ended_too_large"
  | "held_payload_malformed"
  | "self_verify_failed"
  | "reconciled_signed"
  | "unknown_left";

export async function runReceiptSign(
  db: Db,
  signing: SigningDeps,
  job: ClaimedJob,
  now: () => Date,
): Promise<SignOutcome> {
  const claim = { jobId: job.jobId, claimToken: job.claimToken };
  const key = signing.gate.key;
  const defer = async (): Promise<SignOutcome> => {
    await withOrg(db, job.orgId, (tx) =>
      deferSigningJob(tx, claim, new Date(now().getTime() + SIGNING_OFF_DEFER_MS)),
    );
    return "deferred";
  };
  const end = async (o: SignOutcome): Promise<SignOutcome> => {
    await withOrg(db, job.orgId, (tx) => finishJob(tx, claim, "done"));
    return o;
  };
  if (!signing.gate.on || key === null) return defer();

  // 1. What to sign, and what is already stored, in one READ COMMITTED transaction.
  let read: { input: Record<string, unknown>; version: number } | "nothing_to_sign";
  try {
    read = await withOrg(db, job.orgId, async (tx) => {
      const input = await receiptSignInput(tx, claim);
      const rows = await listReceiptSignatures(tx, job.actionId);
      const latest = rows[0]?.receiptVersion ?? 0;
      if (latest === 0) return { input, version: 1 };
      const atLatest = rows.filter((r) => r.receiptVersion === latest);
      const stored = JSON.parse(Buffer.from(atLatest[0]?.payload ?? []).toString("utf8")) as Record<
        string,
        unknown
      >;
      const storedIss = stored.iss;
      const storedContent = { ...stored };
      delete storedContent.iss;
      delete storedContent.receipt_version;
      const sameContent = canonicalize(storedContent) === canonicalize(input);
      if (sameContent && storedIss === key.issuer) {
        // Equal bytes: signed by this kid already, or to be signed again at the same version.
        return atLatest.some((r) => r.kid === key.kid)
          ? "nothing_to_sign"
          : { input, version: latest };
      }
      // Moved content is the next version; for a re-sign job the writer refuses it (drift).
      return { input, version: job.kind === "receipt_resign" ? latest : latest + 1 };
    });
  } catch (err) {
    if (err instanceof ReceiptSignRefused && err.refusal === "receipt_org_erased")
      return end("ended_org_erased");
    // The claim is gone before anything was signed (another run of this job ended it, or its lease
    // passed): nothing is stored by this run; the job is left, as at the record (#2358).
    if (claimGone(err)) {
      signing.log(`receipt_claim_gone action=${job.actionId} step=input`);
      return "unknown_left";
    }
    throw err;
  }
  if (read === "nothing_to_sign") return end("nothing_to_sign");

  // 2. The bytes and the signature, verified with the published key before anything is stored.
  const payload = canonicalBytes({ ...read.input, iss: key.issuer, receipt_version: read.version });
  if (payload.length > MAX_PAYLOAD_BYTES) {
    signing.log(`receipt_held_for_review action=${job.actionId} reason=payload_too_large`);
    return end("ended_too_large");
  }
  const signingInput = `${b64u(new TextEncoder().encode(HEADER(key.kid)))}.${b64u(payload)}`;
  const signature = (signing.sign ?? edSigner)(key, new TextEncoder().encode(signingInput));
  // Verified with the key as published (its row), not the one derived from the private key: a
  // signature no published key verifies is never sent to the database (§2.2).
  const published = (await listReceiptSigningKeys(db, key.issuer)).find((r) => r.kid === key.kid);
  if (published === undefined) {
    signing.gate.turnOff(now(), "key_not_found");
    return defer();
  }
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
  const verdict = await (signing.verify ?? verifyReceipt)(
    `${signingInput}.${b64u(signature)}`,
    jwks,
    { expectedIssuer: key.issuer },
  );
  if (verdict.result === "malformed") {
    // The signature verified, but the SDK refuses this payload's content: one action's data (or a
    // builder the SDK does not follow yet), not a signer fault. Only this job waits; the others
    // still sign. Never sent to the database.
    signing.log(`receipt_held_for_review action=${job.actionId} reason=payload_malformed`);
    await defer();
    return "held_payload_malformed";
  }
  if (verdict.result !== "valid") {
    // A signature or key verdict: the signer is at fault. Never sent to the database. Signing
    // stops; the job waits for a fixed signer.
    signing.gate.turnOff(now(), "self_verify_failed");
    await defer();
    return "self_verify_failed";
  }
  const digest = new Uint8Array(createHash("sha256").update(payload).digest());
  const record = () =>
    withOrg(db, job.orgId, (tx) =>
      recordReceiptSignature(tx, claim, {
        payload,
        payloadSha256: digest,
        kid: key.kid,
        signature,
        now: now(),
      }),
    );

  // 3. Store it; act on the refusal class; an unknown outcome is reconciled by a read (rule 5).
  // At most two calls: a second one only when the read showed nothing stored and the claim still
  // ours. A 55P03 on the second (the first committed late) is read back once more, never called.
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
            return end("ended_content_changed");
          case "receipt_drift":
            signing.log(`receipt_drift action=${job.actionId} kid=${key.kid}`);
            return end("ended_drift");
          case "receipt_key_unusable":
            signing.gate.turnOff(now(), "key_unusable");
            return defer();
        }
      }
      // The database answered: nothing was stored; the claim lapses and the job runs again.
      if (refusedOutright(err)) throw err;
      if (attempt > 0 && !claimGone(err)) throw err;
      // Unknown outcome: read what is stored before anything else.
      const state = await withOrg(db, job.orgId, async (tx) => {
        const rows = await listReceiptSignatures(tx, job.actionId);
        if (
          rows.some(
            (r) =>
              r.receiptVersion === read.version &&
              r.kid === key.kid &&
              sameBytes(r.payload, payload),
          )
        )
          return "stored" as const;
        // A driver error here would carry the claim token in its query parameters: the caller
        // logs only the error's class (run.ts report), never its message or cause.
        const [j] = await tx
          .select({ status: jobs.status })
          .from(jobs)
          .where(and(eq(jobs.id, job.jobId), eq(jobs.claimToken, job.claimToken)));
        return j?.status === "claimed" ? ("still_claimed" as const) : ("gone" as const);
      });
      if (state === "stored") return "reconciled_signed";
      // Not stored and no longer ours: another claim holds it, or its lease ended. Leave it.
      if (state === "gone") return "unknown_left";
      // Not stored and still ours: the call did not commit, so calling once more cannot sign twice.
      if (attempt > 0) throw err;
    }
  }
}
