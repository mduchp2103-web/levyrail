import {
  type ConfirmationSignJob,
  type Db,
  claimConfirmationSignJobs,
  confirmationSignInput,
  endConfirmationSignJob,
  recordConfirmationSignature,
  releaseConfirmationSignJob,
  storedConfirmationSignatures,
  withOrg,
} from "@levyrail/db";
import { verifyConfirmation } from "@levyrail/sdk";
import {
  type JwsSignOutcome,
  type JwsSubject,
  runJwsSign,
  runJwsSignPass,
} from "./jws-sign-job.js";
import type { SigningDeps } from "./receipt-sign-job.js";

/** Signs one confirmation or withdrawal (ADR-034 §3.3): `levyrail.confirmation.v1`. */
export const runConfirmationSign = (
  db: Db,
  signing: SigningDeps,
  job: ConfirmationSignJob,
  now: () => Date,
  /** Tests only. */
  over: Partial<JwsSubject> = {},
): Promise<JwsSignOutcome> => {
  const id = job.confirmationId;
  return runJwsSign(db, signing, job, now, {
    label: `confirmation=${id}`,
    typ: "levyrail-confirmation+jws",
    input: () => confirmationSignInput(db, job),
    verify: async (jws, jwks, expectedIssuer) =>
      (await verifyConfirmation(jws, jwks, { expectedIssuer, expectedConfirmationId: id })).result,
    record: (s) => recordConfirmationSignature(db, job, s),
    release: (seconds) => releaseConfirmationSignJob(db, job, seconds),
    end: () => endConfirmationSignJob(db, job),
    stored: () => withOrg(db, job.orgId, (tx) => storedConfirmationSignatures(tx, id)),
    ...over,
  });
};

/** One pass over the queue, in the worker loop's cadence: as the verification signer's pass. */
export const runConfirmationSignPass = (
  deps: { readonly db: Db; readonly signing?: SigningDeps | undefined; readonly now: () => Date },
  leaseSeconds: number,
  batch: number,
  onError: (e: unknown) => void,
  stopped?: () => boolean,
): Promise<number> =>
  runJwsSignPass(
    deps,
    (d, limit, lease) => claimConfirmationSignJobs(d, limit, lease),
    (d, signing, job, now) => runConfirmationSign(d, signing, job, now),
    (d, job, seconds) => releaseConfirmationSignJob(d, job, seconds),
    leaseSeconds,
    batch,
    onError,
    stopped,
  );
