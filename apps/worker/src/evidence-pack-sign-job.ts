import {
  type Db,
  type EvidencePackSignJob,
  ReceiptSignerDbError,
  claimEvidencePackSignJobs,
  endEvidencePackSignJob,
  evidencePackSignInput,
  latestEvidencePack,
  recordEvidencePack,
  releaseEvidencePackSignJob,
  withOrg,
} from "@levyrail/db";
import {
  NeverSignedError,
  type PackContent,
  type PackList,
  type PackOf,
  PackTooLargeError,
  contentFor,
  packFiles,
  packList,
  packZip,
  signedPackList,
} from "@levyrail/evidence-pack";
import { verifyEvidencePack } from "@levyrail/sdk";
import {
  type JwsSignOutcome,
  type JwsSubject,
  runJwsSign,
  runJwsSignPass,
} from "./jws-sign-job.js";
import { SIGNING_OFF_DEFER_MS, type SigningDeps } from "./receipt-sign-job.js";

/** There is no such pack now, such as a public one of a receipt that is not public any more. */
export class NoPackError extends Error {
  override readonly name = "NoPackError";
}

/** A key that a JWS of the pack names cannot be listed: it is revoked (ADR-018a §2.7, #1401). */
export class KeyUnusableError extends Error {
  override readonly name = "KeyUnusableError";
  constructor(readonly kid: string) {
    super("evidence pack: a key cannot be listed");
  }
}

/** Reads what a pack is made of and draws its summary; the signer depends on neither how. */
export interface PackBuilder<C extends PackContent = PackContent> {
  /**
   * Everything the audience may see, in one snapshot of the job's org. `kid` will sign the list, so
   * `jwks.json` names it beside the keys of the pack's own JWS.
   */
  readonly read: (db: Db, job: EvidencePackSignJob, kid: string) => Promise<C>;
  /** `summary.pdf` for exactly these files (`list` is the signed list without it). */
  readonly summary: (of: PackOf, content: C, list: PackList) => Promise<Uint8Array>;
}

export interface BuiltPack {
  readonly list: PackList;
  readonly summaryPdf: Uint8Array;
}

/** The list the worker signs, with the summary drawn for it (ADR-034 §4.2, §4.3). */
export const buildPack = async <C extends PackContent>(
  db: Db,
  builder: PackBuilder<C>,
  job: EvidencePackSignJob,
  kid: string,
): Promise<BuiltPack> => {
  const of: PackOf = { kind: job.kind, receiptId: job.receiptId, audience: job.audience };
  // The summary never sees what this audience may not (§4.3).
  const content = contentFor(of, await builder.read(db, job, kid));
  const summaryPdf = await builder.summary(of, content, packList(of, packFiles(of, content, true)));
  return { list: signedPackList(of, content, summaryPdf), summaryPdf };
};

/** The database says "still signable" as a check violation: the job is not over. */
const endIfVoid = async (db: Db, job: EvidencePackSignJob): Promise<boolean> => {
  try {
    return await endEvidencePackSignJob(db, job);
  } catch (e) {
    if (e instanceof ReceiptSignerDbError && e.code === "23514") return false;
    throw e;
  }
};

/**
 * Builds and signs one list of an evidence pack (`levyrail.evidence_pack.v1`). The self-check opens the
 * very ZIP a download would get, with the SDK's verifier: the list, its signature and every file.
 */
export const runEvidencePackSign = async <C extends PackContent>(
  db: Db,
  signing: SigningDeps,
  job: EvidencePackSignJob,
  now: () => Date,
  builder: PackBuilder<C>,
  /** Tests only. */
  over: Partial<JwsSubject> = {},
): Promise<JwsSignOutcome> => {
  const label = `evidence_pack=${job.kind}/${job.receiptId}/${job.audience}`;
  let built: Promise<BuiltPack> | undefined;
  // Built once, at the first read: only when signing is on, and the same list for every later step.
  const pack = () => {
    const kid = signing.gate.key?.kid;
    if (kid === undefined) return Promise.reject(new Error("evidence pack: no signing key"));
    return (built ??= buildPack(db, builder, job, kid));
  };
  const list = async () => {
    const p = await pack();
    return { manifest: p.list.manifest, summaryPdf: p.summaryPdf };
  };
  try {
    return await runJwsSign(db, signing, job, now, {
      label,
      typ: "levyrail-pack+jws",
      input: async () => evidencePackSignInput(db, job, await list()),
      verify: async (jws, jwks, expectedIssuer) => {
        const { result } = await verifyEvidencePack(packZip((await pack()).list, jws), jwks, {
          expectedKind: job.kind,
          expectedReceiptId: job.receiptId,
          expectedIssuer,
        });
        // A list that is not that of its files is this job's fault, never the key's.
        return result === "manifest_mismatch" || result === "file_mismatch" ? "malformed" : result;
      },
      record: async (s) => recordEvidencePack(db, job, await list(), s),
      release: (seconds) => releaseEvidencePackSignJob(db, job, seconds),
      end: () => endEvidencePackSignJob(db, job),
      endIfVoid: () => endIfVoid(db, job),
      stored: async () => {
        const last = await withOrg(db, job.orgId, (tx) => latestEvidencePack(tx, job));
        return last === null ? [] : [last];
      },
      ...over,
    });
  } catch (e) {
    // No pack, or one that is never signed: the receipt changed, or its org was erased, since the claim.
    if (e instanceof NoPackError || e instanceof NeverSignedError) {
      if (await endIfVoid(db, job)) return "ended_void";
      signing.log(`signing_held_for_review ${label} reason=no_pack`);
      await releaseEvidencePackSignJob(db, job, SIGNING_OFF_DEFER_MS / 1000);
      return "held_no_pack";
    }
    if (e instanceof KeyUnusableError) {
      // The signer's own key: as when the database refuses it (ADR-018a §2.4). The job waits, never ends.
      const own = e.kid === signing.gate.key?.kid;
      if (own) signing.gate.turnOff(now(), "key_unusable");
      else signing.log(`signing_held_for_review ${label} kid=${e.kid} reason=listed_key_unusable`);
      const live = await releaseEvidencePackSignJob(db, job, SIGNING_OFF_DEFER_MS / 1000);
      if (!live) return "unknown_left";
      return own ? "released" : "held_key_unusable";
    }
    // Over 25 MiB: a download answers `413 pack_too_large`, so there is no pack to sign (§4.1).
    if (!(e instanceof PackTooLargeError)) throw e;
    signing.log(`signing_held_for_review ${label} reason=pack_too_large`);
    await releaseEvidencePackSignJob(db, job, SIGNING_OFF_DEFER_MS / 1000);
    return "held_too_large";
  }
};

/** One pass over the queue, in the worker loop's cadence. */
export const runEvidencePackSignPass = <C extends PackContent>(
  deps: { readonly db: Db; readonly signing?: SigningDeps | undefined; readonly now: () => Date },
  builder: PackBuilder<C>,
  leaseSeconds: number,
  batch: number,
  onError: (e: unknown) => void,
  stopped?: () => boolean,
): Promise<number> =>
  runJwsSignPass(
    deps,
    (d, limit, lease) => claimEvidencePackSignJobs(d, limit, lease),
    (d, signing, job, now) => runEvidencePackSign(d, signing, job, now, builder),
    (d, job, seconds) => releaseEvidencePackSignJob(d, job, seconds),
    leaseSeconds,
    batch,
    onError,
    stopped,
  );
