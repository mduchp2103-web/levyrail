import { ReceiptKeysResponse } from "@levyrail/contracts/api";
import {
  actions,
  contentErasedAt,
  type Db,
  type EvidencePackOf,
  evidencePackSignatures,
  listConfirmations,
  listReceiptSigningKeys,
  publishedReceiptId,
  sessionOrgId,
  type ReceiptSigningKeyRow,
} from "@levyrail/db";
import type { PackContent } from "@levyrail/evidence-pack";
import { and, eq } from "drizzle-orm";
import { buildReceipt, projectPublicReceipt, publicKeyJwk } from "@levyrail/receipt";

/** This deployment's settings, the same in the API and the worker or no stored list ever matches. */
export interface PackSettings {
  readonly issuer: string;
  readonly currency: string;
}

/**
 * A key the pack needs is revoked: the contract cannot list one before `untrusted_from` (#1401). There is
 * then no pack of this receipt at all, not even an unsigned one: a route answers that it is unavailable.
 */
export class RevokedKeyError extends Error {
  override readonly name = "RevokedKeyError";
  constructor(readonly kid: string) {
    super("evidence pack: a key is revoked and cannot be listed yet");
  }
}

/** The keys the pack's JWS name, as `/.well-known/levyrail-receipt-keys.json` lists them, or an error. */
const keysOf = (
  issuer: string,
  rows: readonly ReceiptSigningKeyRow[],
  kids: ReadonlySet<string>,
) => {
  const keys = rows.filter((k) => kids.has(k.kid));
  if (keys.length !== kids.size) throw new Error("evidence pack: a signature names a key that is not listed"); // prettier-ignore
  const revoked = keys.find((k) => k.revokedAt !== null);
  if (revoked !== undefined) throw new RevokedKeyError(revoked.kid);
  const body = ReceiptKeysResponse.safeParse({ issuer, keys: keys.map(publicKeyJwk) });
  if (!body.success) throw new Error("evidence pack: a key does not meet the contract");
  return body.data;
};

const newest = (times: readonly string[]): string =>
  new Date(Math.max(...times.map((t) => Date.parse(t)))).toISOString();

/**
 * A receipt whose signatures the pack withholds: they are not in `receipt.json` either, as its README says.
 * The contract has the fields together or not at all; one that says why it has none keeps its reason.
 */
const withoutSignatures = <
  T extends { signatures?: readonly unknown[] | undefined; unsigned_reason?: unknown; anchors?: unknown }, // prettier-ignore
>(
  receipt: T,
): T => {
  if ((receipt.signatures?.length ?? 0) === 0) return receipt;
  const rest = { ...receipt };
  delete rest.signatures;
  delete rest.unsigned_reason;
  delete rest.anchors;
  return rest;
};

/** One file per check: its result, or the list of them where a check has more than one. */
const evidenceOf = (results: readonly { readonly check: string }[]): PackContent["evidence"] => {
  const byCheck = new Map<string, unknown[]>();
  for (const r of results) byCheck.set(r.check, [...(byCheck.get(r.check) ?? []), r]);
  return [...byCheck].map(([check, all]) => ({ check, value: all.length === 1 ? all[0] : all }));
};

/**
 * The files of an action receipt's pack but its summary, or null when there is no such pack: a public
 * one of a receipt that is not published now, or may not be public. `tx` is a `withOrgSnapshot` of
 * the receipt's own org, so that every file is of one moment; the caller has checked who may ask (§4.1). `listKid` is the key that signs the list, or
 * the one that signed the stored list.
 */
export async function readActionPack(
  tx: Db,
  of: EvidencePackOf & { readonly kind: "action" },
  { issuer, currency }: PackSettings,
  listKid: string | null,
): Promise<PackContent | null> {
  const orgId = await sessionOrgId(tx);
  const isPublic = of.audience === "public";
  if (isPublic && (await publishedReceiptId(tx, of.receiptId)) === null) return null;
  let unread = 0;
  const receipt = await buildReceipt(tx, orgId, of.receiptId, currency, issuer, () => {
    unread++;
  });
  // The page can do without its signatures; a pack that lists a receipt without them would be wrong.
  if (unread > 0) throw new Error("evidence pack: the receipt's signatures could not be read");
  const page = isPublic ? projectPublicReceipt(receipt) : receipt;
  if (page === null) return null;
  const signed = await evidencePackSignatures(tx, of);
  const shown = signed.withheld ? withoutSignatures(page) : page;
  const kids = new Set([...signed.kids, ...(listKid === null ? [] : [listKid])]);
  // Not signed yet is a fact of the receipt too, and the summary shows it.
  const confirmed = (await listConfirmations(tx, of)).map((c) => c.confirmedAt.toISOString());
  const { results } = receipt.verification;
  // The times this pack's receipt shows; a public one has its events only where its page shows them.
  const state = [...results.map((r) => r.checked_at), ...(shown.events ?? []).map((e) => e.occurred_at)]; // prettier-ignore
  // Before its first event a receipt shows no time of its own: the row has one.
  const [row] = await tx
    .select({ at: actions.createdAt })
    .from(actions)
    .where(and(eq(actions.orgId, orgId), eq(actions.id, of.receiptId)));
  return {
    issuer,
    receipt: shown,
    signatures: signed.receipt,
    keys: kids.size === 0 ? null : keysOf(issuer, await listReceiptSigningKeys(tx, issuer), kids),
    // No contract for a pack's anchors yet: a period's files come with their reader (ADR-034 §7).
    anchors: [],
    // The contract's own fields, never the stored row.
    evidence: isPublic ? [] : evidenceOf(results),
    // An action has no opted-in read of the object (ADR-032 §3.7 part 3 is of verifications).
    snapshots: [],
    confirmations: signed.confirmations,
    signaturesWithheld: signed.withheld,
    orgErased: (await contentErasedAt(tx, orgId)) !== null,
    stateAsOf: newest([
      ...(state.length === 0 && row !== undefined ? [row.at.toISOString()] : state),
      ...confirmed,
      ...(signed.newest === null ? [] : [signed.newest.toISOString()]),
    ]),
  };
}
