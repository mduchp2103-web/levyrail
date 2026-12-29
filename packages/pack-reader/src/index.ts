import { ReceiptKeysResponse } from "@levyrail/contracts/api";
import {
  actions,
  anchorEntries,
  type Db,
  type EvidencePackOf,
  evidencePackSignatures,
  listConfirmations,
  listReceiptSigningKeys,
  publishedReceiptId,
  sessionOrgId,
  type ReceiptSigningKeyRow,
  type VerificationReader,
  verificationOf,
  verificationSignature,
} from "@levyrail/db";
import type { PackContent } from "@levyrail/evidence-pack";
import { and, eq, sql } from "drizzle-orm";
import {
  buildReceipt,
  projectPublicReceipt,
  publicKeyJwk,
  verificationBody,
} from "@levyrail/receipt";

/** This deployment's settings, the same in the API and the worker or no stored list ever matches. */
export interface PackSettings {
  readonly issuer: string;
  readonly currency: string;
}

/**
 * The key that signs the pack's list is revoked: no verifier accepts that list, so none is made or served
 * for it. A revoked key that signed the receipt or a confirmation is no error: `jwks.json` says `revoked`.
 */
export class RevokedKeyError extends Error {
  override readonly name = "RevokedKeyError";
  constructor(readonly kid: string) {
    super("evidence pack: the key of the list is revoked");
  }
}

/** The keys the pack's JWS name, as `/.well-known/levyrail-receipt-keys.json` lists them, or an error. */
const keysOf = (
  issuer: string,
  rows: readonly ReceiptSigningKeyRow[],
  kids: ReadonlySet<string>,
  listKid: string | null,
) => {
  const keys = rows.filter((k) => kids.has(k.kid));
  if (keys.length !== kids.size) throw new Error("evidence pack: a signature names a key that is not listed"); // prettier-ignore
  if (listKid !== null && keys.some((k) => k.kid === listKid && k.revokedAt !== null))
    throw new RevokedKeyError(listKid);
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

/** Whether the content of the session's own org was erased (ADR-010 §2.1), as `contentErasedAt` reads it. */
const orgErased = async (tx: Db): Promise<boolean> => {
  const r: unknown = await tx.execute(
    sql`select exists (select 1 from org_content_erasures where org_id = app_current_org_id()) as erased`,
  );
  return (r as { rows: { erased: boolean }[] }).rows[0]?.erased !== false; // no answer: nothing is signed
};

/** What a pack holds beside the receipt and its evidence; `state` is the receipt's own times. */
const signedParts = async (
  tx: Db,
  of: EvidencePackOf,
  issuer: string,
  listKid: string | null,
  state: readonly string[],
): Promise<Omit<PackContent, "receipt" | "evidence">> => {
  const signed = await evidencePackSignatures(tx, of);
  const kids = new Set([...signed.kids, ...(listKid === null ? [] : [listKid])]);
  // Where the signatures are withheld, so is what says where they are (ADR-037 §4).
  const { receipt, confirmations, days } = signed.withheld
    ? { receipt: [], confirmations: [], days: [] }
    : await anchorEntries(
        tx,
        of.kind === "action"
          ? { kind: of.kind, receiptId: of.receiptId }
          : { kind: of.kind, receiptId: of.receiptId, forPack: true },
      );
  const entries = [...receipt, ...confirmations];
  const anchored = entries.flatMap((e) => [...e.chains.map((c) => c.block_time), e.timestamp?.gen_time]).filter((t) => typeof t === "string"); // prettier-ignore
  // Not signed yet is a fact of the receipt too, and the summary shows it.
  const confirmed = (await listConfirmations(tx, of)).map((c) => c.confirmedAt.toISOString());
  return {
    issuer,
    signatures: signed.receipt,
    keys: kids.size === 0 ? null : keysOf(issuer, await listReceiptSigningKeys(tx, issuer), kids, listKid), // prettier-ignore
    // A day's file lists the entries of the pack's own JWS, whatever state its chains are in.
    anchors: days.map(({ period, root, token }) => ({ period, root, token, entries: entries.filter((e) => e.period === period) })), // prettier-ignore
    // Nothing stores the object as read yet (ADR-032 §3.7 part 3); an action never will.
    snapshots: [],
    confirmations: signed.confirmations,
    signaturesWithheld: signed.withheld,
    orgErased: await orgErased(tx),
    stateAsOf: newest([
      ...state,
      ...confirmed,
      ...anchored,
      ...(signed.newest === null ? [] : [signed.newest.toISOString()]),
    ]),
  };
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
  const { results } = receipt.verification;
  // The times this pack's receipt shows; a public one has its events only where its page shows them.
  const state = [...results.map((r) => r.checked_at), ...(page.events ?? []).map((e) => e.occurred_at)]; // prettier-ignore
  // Before its first event a receipt shows no time of its own: the row has one.
  const [row] = await tx
    .select({ at: actions.createdAt })
    .from(actions)
    .where(and(eq(actions.orgId, orgId), eq(actions.id, of.receiptId)));
  const parts = await signedParts(tx, of, issuer, listKid, state.length === 0 && row !== undefined ? [row.at.toISOString()] : state); // prettier-ignore
  return {
    ...parts,
    receipt: parts.signaturesWithheld ? withoutSignatures(page) : page,
    // The contract's own fields, never the stored row.
    evidence: isPublic ? [] : evidenceOf(results),
  };
}

/** One stored read of a verification, as its evidence file and the summary show it. */
export interface VerificationCheck {
  readonly check: string;
  readonly result: string;
  readonly code: string | null;
  readonly checked_at: string;
  readonly evidence: unknown;
  /** The stored fields that this file leaves out, by name. */
  readonly withheld: readonly string[];
}

/** The judge's own words, for a read that did not pass. */
const JUDGED = ["fetched_at", "provider", "verdict", "failed", "matched_by", "error"];

/**
 * What a check's file says of the source. A pass shows what the caller had claimed. Any other read may hold
 * what the source has instead (a refund's true amount), which no answer of the API shows (ADR-034 §4.2,
 * ADR-032 §3.5): the judge's own words are kept, and every other field is named, never shown.
 */
const evidenceShown = (result: string, stored: unknown) => {
  const all = Object.entries((stored ?? {}) as Record<string, unknown>);
  const kept = (k: string) => result === "pass" || JUDGED.includes(k);
  return {
    evidence: Object.fromEntries(all.filter(([k]) => kept(k))),
    withheld: all.filter(([k]) => !kept(k)).map(([k]) => k).sort(), // prettier-ignore
  };
};

/**
 * The same for the receipt of a verification (ADR-032), as an owner reads it. Null when there is no such
 * pack: a verification has no public page (§4.2), and what `reader` may not see (another org's, or for an
 * agent another agent's, ADR-032 §3.2) is not found.
 */
export async function readVerificationPack(
  tx: Db,
  of: EvidencePackOf & { readonly kind: "verification" },
  reader: VerificationReader,
  { issuer }: Pick<PackSettings, "issuer">,
  listKid: string | null,
): Promise<PackContent | null> {
  if (of.audience === "public") return null;
  const v = await verificationOf(tx, of.receiptId, reader);
  if (v === null) return null;
  const signature = v.state === "done" ? await verificationSignature(tx, v.id) : null;
  // Every read, oldest first: a full verification may have read again while the source was pending.
  const checks = v.checks.map((c): VerificationCheck => ({ check: c.check, result: c.result, code: c.code, checked_at: c.checkedAt.toISOString(), ...evidenceShown(c.result, c.evidence) })); // prettier-ignore
  const times = [v.createdAt, ...(v.decidedAt === null ? [] : [v.decidedAt])];
  return {
    receipt: verificationBody(v, signature),
    evidence: evidenceOf(checks),
    ...(await signedParts(tx, of, issuer, listKid, [...times.map((t) => t.toISOString()), ...checks.map((c) => c.checked_at)])), // prettier-ignore
  };
}
