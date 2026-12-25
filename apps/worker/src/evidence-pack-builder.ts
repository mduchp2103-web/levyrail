import {
  type Db,
  type EvidencePackSignJob,
  listConfirmations,
  publishedReceiptId,
  withOrgSnapshot,
} from "@levyrail/db";
import type { PackContent } from "@levyrail/evidence-pack";
import { type PackSettings, RevokedKeyError, readActionPack } from "@levyrail/pack-reader";
import { renderSummary } from "@levyrail/pack-summary";
import { projectPublicReceipt } from "@levyrail/receipt";
import type { ActionReceiptV1 } from "@levyrail/contracts/api";
import { KeyUnusableError, NoPackError, type PackBuilder } from "./evidence-pack-sign-job.js";
import { type SummaryFacts, actionSummary } from "./evidence-pack-summary.js";

/** The signer decides what a revoked key means for the job; it depends on no reader. */
const unusable = (e: unknown): never => {
  throw e instanceof RevokedKeyError ? new KeyUnusableError(e.kid) : e;
};

/** The pack of a job and its summary, from one snapshot of its org (ADR-034 §4.2, §4.3). */
export const packBuilder = (
  settings: PackSettings & { /** `LEVYRAIL_APP_ORIGIN`, for the public page's address. */ readonly appOrigin: string }, // prettier-ignore
): PackBuilder<PackContent & { readonly facts: SummaryFacts }> => ({
  read: (db: Db, job: EvidencePackSignJob, kid: string) =>
    withOrgSnapshot(db, job.orgId, async (tx) => {
      const { kind, receiptId, audience } = job;
      // The receipt of a verification has its reader once its JSON has one builder for both apps.
      if (kind !== "action") throw new NoPackError("evidence pack: no reader for this receipt yet");
      const content = await readActionPack(tx, job.orgId, { kind, receiptId, audience }, settings, kid); // prettier-ignore
      if (content === null) throw new NoPackError("evidence pack: the receipt is not public");
      // A QR only for a page that opens: a public pack's receipt is the public one already.
      const open = audience === "public" || projectPublicReceipt(content.receipt as ActionReceiptV1) !== null; // prettier-ignore
      const publicId = open ? await publishedReceiptId(tx, receiptId) : null;
      return {
        ...content,
        facts: {
          publicUrl: publicId === null ? null : `${settings.appOrigin}/r/${publicId}`,
          confirmations: await listConfirmations(tx, { kind, receiptId }),
        },
      };
    }).catch(unusable),
  summary: (of, content, list) => renderSummary(actionSummary(of, content, list)),
});
