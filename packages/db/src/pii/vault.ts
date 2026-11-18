import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { legalHolds, piiSubjectKeys, piiValues } from "../schema.js";
import { type Kek, decryptValue, encryptValue, newWrappedDek, unwrapDek } from "./crypto.js";

export class PiiShreddedError extends Error {
  override readonly name = "PiiShreddedError";
}

const keyAad = (orgId: string, subjectRef: string) => `levyrail-pii-dek|${orgId}|${subjectRef}`;
const valueAad = (orgId: string, keyId: string, kind: string) =>
  `levyrail-pii|${orgId}|${keyId}|${kind}`;

/** The subject's key row, created on first use. */
async function subjectKey(db: Db, kek: Kek, orgId: string, subjectRef: string) {
  await db
    .insert(piiSubjectKeys)
    .values({
      orgId,
      subjectRef,
      wrappedDek: newWrappedDek(kek, keyAad(orgId, subjectRef)),
      kekId: kek.id,
    })
    .onConflictDoNothing();
  const [k] = await db
    .select()
    .from(piiSubjectKeys)
    .where(and(eq(piiSubjectKeys.orgId, orgId), eq(piiSubjectKeys.subjectRef, subjectRef)));
  if (k === undefined) throw new Error("pii subject key not found after insert");
  return k;
}

function dekOf(kek: Kek, k: typeof piiSubjectKeys.$inferSelect): Buffer {
  if (k.wrappedDek === null)
    throw new PiiShreddedError(`subject ${k.id} was erased (key shredded)`);
  return unwrapDek(kek, k.kekId, k.wrappedDek, keyAad(k.orgId, k.subjectRef));
}

/** Encrypts and stores one personal value of a subject; returns the value id (store that, not the value). */
export async function storePii(
  db: Db,
  kek: Kek,
  orgId: string,
  subjectRef: string,
  kind: string,
  value: string,
): Promise<string> {
  const k = await subjectKey(db, kek, orgId, subjectRef);
  const { nonce, sealed } = encryptValue(dekOf(kek, k), value, valueAad(orgId, k.id, kind));
  const [row] = await db
    .insert(piiValues)
    .values({ orgId, subjectKeyId: k.id, kind, ciphertext: sealed, nonce })
    .returning({ id: piiValues.id });
  if (row === undefined) throw new Error("pii value insert returned no row");
  return row.id;
}

/** Decrypts a stored value. Throws PiiShreddedError once the subject was erased. */
export async function readPii(db: Db, kek: Kek, orgId: string, valueId: string): Promise<string> {
  const [row] = await db
    .select({ v: piiValues, k: piiSubjectKeys })
    .from(piiValues)
    .innerJoin(piiSubjectKeys, eq(piiSubjectKeys.id, piiValues.subjectKeyId))
    .where(and(eq(piiValues.orgId, orgId), eq(piiValues.id, valueId)));
  if (row === undefined) throw new RangeError(`pii value ${valueId} not found`);
  return decryptValue(
    dekOf(kek, row.k),
    row.v.nonce,
    row.v.ciphertext,
    valueAad(orgId, row.k.id, row.v.kind),
  );
}

export type ShredResult = "shredded" | "refused_legal_hold" | "already_shredded";

/**
 * Erases a subject by destroying its data key (GDPR art. 17). Refused while a legal hold is
 * active (art. 17(3)(b), e.g. tax record keeping). Every attempt is written to pii_erasure_log.
 */
export async function shredSubject(
  db: Db,
  orgId: string,
  subjectRef: string,
  request: { readonly requestedBy: string; readonly reason: string; readonly at: Date },
): Promise<ShredResult> {
  const [k] = await db
    .select({ id: piiSubjectKeys.id })
    .from(piiSubjectKeys)
    .where(and(eq(piiSubjectKeys.orgId, orgId), eq(piiSubjectKeys.subjectRef, subjectRef)));
  if (k === undefined) throw new RangeError(`no personal data stored for subject ${subjectRef}`);
  const result: unknown = await db.execute(
    sql`select shred_pii_subject(${k.id}::uuid, ${request.requestedBy}, ${request.reason}, ${request.at.toISOString()}::timestamptz) as outcome`,
  );
  const rows = (result as { rows: { outcome: ShredResult }[] }).rows;
  const outcome = rows[0]?.outcome;
  if (outcome === undefined) throw new Error("shred_pii_subject returned nothing");
  return outcome;
}

/** Puts a subject under a legal hold from `from` (until `until`, or open-ended). */
export async function placeLegalHold(
  db: Db,
  orgId: string,
  subjectRef: string,
  hold: { readonly reason: string; readonly from: Date; readonly until?: Date | null },
): Promise<void> {
  const [k] = await db
    .select({ id: piiSubjectKeys.id })
    .from(piiSubjectKeys)
    .where(and(eq(piiSubjectKeys.orgId, orgId), eq(piiSubjectKeys.subjectRef, subjectRef)));
  if (k === undefined) throw new RangeError(`no personal data stored for subject ${subjectRef}`);
  await db.insert(legalHolds).values({
    orgId,
    subjectKeyId: k.id,
    reason: hold.reason,
    heldFrom: hold.from,
    heldUntil: hold.until ?? null,
  });
}
