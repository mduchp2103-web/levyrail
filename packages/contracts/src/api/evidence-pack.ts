import { z } from "zod";
import { ReceiptIssuer } from "./signed-receipt.js";

/**
 * The evidence pack (ADR-034 §4; docs/api-spec-v1.md §6.6i): the ZIP of a receipt's proofs, its
 * file list `manifest.json`, and the signed statement over that list, `manifest.jws`, whose
 * payload is `levyrail.evidence_pack.v1`. All `planned`. These schemas check the form only; the
 * verifier's steps (bytes equal to their JCS, each file against its entry, the signature) are
 * ADR-034 §4.2's and live in the SDKs.
 */

/** A receipt id as signed: a UUID in lower case. */
const LowerUuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** 32 bytes in lower-case hex. */
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
/** A count or a byte length, in decimal with no leading zero (ADR-034 §4.2). */
const Decimal = z.string().regex(/^(0|[1-9][0-9]{0,7})$/);

/** The pack's largest size, and so the largest file in it: 25 MiB (ADR-034 §4.1). */
export const MAX_EVIDENCE_PACK_BYTES = 25 * 1024 * 1024;
/** The longest `manifest.jws`: a 16 KiB payload with this header and the signature (ADR-034 §4.2). */
export const MAX_EVIDENCE_PACK_JWS = 22025;
/** At most 10 000 entries, listing at most 10 times 25 MiB in all (ADR-034 §4.2, amended 25/12). */
export const MAX_EVIDENCE_PACK_FILES = 10_000;
export const MAX_EVIDENCE_PACK_LISTED_BYTES = 10 * MAX_EVIDENCE_PACK_BYTES;
export const EVIDENCE_PACK_JWS_TYP = "levyrail-pack+jws";

export const EvidencePackReceiptKind = z.enum(["action", "verification"]);
export type EvidencePackReceiptKind = z.infer<typeof EvidencePackReceiptKind>;

/**
 * Whose list it is (ADR-034 §4.2): `private` for a session of `approver` or above, `private_withheld`
 * for any other private caller (its `snapshot/` files are withheld), `public` for a public pack.
 * Each is signed on its own. v1 allows `public` for either kind; a verification's is signed only once
 * its public page ships (ADR-032 §9 point 5).
 */
export const EvidencePackAudience = z.enum(["private", "private_withheld", "public"]);
export type EvidencePackAudience = z.infer<typeof EvidencePackAudience>;

/** A check label, as on the receipt. */
const CHECK = "[a-z][a-z0-9_]{0,63}";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** ADR-023's period, a date; `realDate` then checks that it exists, as receipt-anchor.ts does. */
const PERIOD = "[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])";
const ANCHOR_PERIOD = new RegExp(`^anchors/(${PERIOD})\\.(json|root|tst)$`);
const realDate = (period: string): boolean => {
  const d = new Date(`${period}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === period;
};

/** Each meaning code, with the only paths it may name (ADR-034 §4.2). v1 is closed. */
export const EVIDENCE_PACK_MEANING_PATHS = {
  readme: /^README\.txt$/,
  receipt: /^receipt\.json$/,
  receipt_signature: /^receipt\.jws$/,
  public_keys: /^jwks\.json$/,
  merkle_inclusion: new RegExp(`^anchors/${PERIOD}\\.json$`),
  merkle_root: new RegExp(`^anchors/${PERIOD}\\.root$`),
  timestamp_token: new RegExp(`^anchors/${PERIOD}\\.tst$`),
  evidence: new RegExp(`^evidence/${CHECK}\\.json$`),
  snapshot: new RegExp(`^snapshot/${CHECK}\\.json$`),
  recheck_receipt: new RegExp(`^rechecks/${UUID}/receipt\\.(json|jws)$`),
  confirmation: new RegExp(`^confirmations/${UUID}\\.jws$`),
  summary: /^summary\.pdf$/,
} as const satisfies Record<string, RegExp>;

export const EvidencePackMeaning = z.enum(
  Object.keys(EVIDENCE_PACK_MEANING_PATHS) as [
    keyof typeof EVIDENCE_PACK_MEANING_PATHS,
    ...(keyof typeof EVIDENCE_PACK_MEANING_PATHS)[],
  ],
);
export type EvidencePackMeaning = z.infer<typeof EvidencePackMeaning>;

/** The general path rule; each code then narrows it. `README.txt` is the one upper-case name. */
const PATH = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;
const EvidencePackPath = z
  .string()
  .min(1)
  .max(255)
  .refine((p) => p === "README.txt" || PATH.test(p), "not a pack path");

/**
 * One entry of `files`. A withheld file (only a `snapshot`) has `size` and `sha256` both `null`
 * and is not in the ZIP.
 */
export const EvidencePackFile = z
  .object({
    path: EvidencePackPath,
    meaning: EvidencePackMeaning,
    size: Decimal.nullable(),
    sha256: Sha256Hex.nullable(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (!EVIDENCE_PACK_MEANING_PATHS[f.meaning].test(f.path))
      ctx.addIssue({ code: "custom", path: ["path"], message: `not a path of ${f.meaning}` });
    if ((f.size === null) !== (f.sha256 === null))
      ctx.addIssue({ code: "custom", message: "size and sha256 are both null or both set" });
    if (f.size === null && f.meaning !== "snapshot")
      ctx.addIssue({ code: "custom", path: ["meaning"], message: "only a snapshot is withheld" });
    if (f.size !== null && Number(f.size) > MAX_EVIDENCE_PACK_BYTES)
      ctx.addIssue({ code: "custom", path: ["size"], message: "over the pack's 25 MiB" });
    const period = ANCHOR_PERIOD.exec(f.path)?.[1];
    if (period !== undefined && !realDate(period))
      ctx.addIssue({ code: "custom", path: ["path"], message: "a date that exists" });
  });
export type EvidencePackFile = z.infer<typeof EvidencePackFile>;

const isWithheld = (f: EvidencePackFile): boolean => f.size === null;
/** Codes a public list never holds (ADR-034 §4.2, the table's "Public" column). */
const NOT_PUBLIC: readonly EvidencePackMeaning[] = ["evidence", "snapshot", "recheck_receipt"];

/**
 * `manifest.json` (ADR-034 §4.2). Its bytes are the JCS of this object; that, and each file
 * against its entry, is the verifier's to check.
 */
export const EvidencePackManifest = z
  .object({
    schema: z.literal("levyrail.evidence_pack_manifest.v1"),
    receipt_kind: EvidencePackReceiptKind,
    receipt_id: LowerUuid,
    audience: EvidencePackAudience,
    files: z.array(EvidencePackFile).max(MAX_EVIDENCE_PACK_FILES),
  })
  .strict()
  .superRefine((m, ctx) => {
    const listed = m.files.reduce((n, f) => n + (f.size === null ? 0 : Number(f.size)), 0);
    if (listed > MAX_EVIDENCE_PACK_LISTED_BYTES)
      ctx.addIssue({ code: "custom", path: ["files"], message: "over 10 times 25 MiB listed" });
    const paths = m.files.map((f) => f.path);
    for (let i = 1; i < paths.length; i++) {
      // byte-wise order: every path is ASCII, so UTF-16 code units compare as bytes
      if (!((paths[i - 1] ?? "") < (paths[i] ?? "")))
        ctx.addIssue({
          code: "custom",
          path: ["files", i],
          message: "not sorted, or a path twice",
        });
    }
    m.files.forEach((f, i) => {
      if (m.audience === "public" && NOT_PUBLIC.includes(f.meaning))
        ctx.addIssue({ code: "custom", path: ["files", i], message: "not in a public pack" });
      if (m.audience === "private" && isWithheld(f))
        ctx.addIssue({
          code: "custom",
          path: ["files", i],
          message: "a private list withholds nothing",
        });
      if (m.audience === "private_withheld" && f.meaning === "snapshot" && !isWithheld(f))
        ctx.addIssue({
          code: "custom",
          path: ["files", i],
          message: "a snapshot is withheld here",
        });
    });
  });
export type EvidencePackManifest = z.infer<typeof EvidencePackManifest>;

/**
 * The payload of `manifest.jws`, `levyrail.evidence_pack.v1` (ADR-034 §4.2, ADR-018 §2): exactly
 * these seven strings. `files_sha256` is the sha256 of the JCS of the manifest's `files` array.
 */
export const EvidencePackPayload = z
  .object({
    iss: ReceiptIssuer,
    schema: z.literal("levyrail.evidence_pack.v1"),
    receipt_kind: EvidencePackReceiptKind,
    receipt_id: LowerUuid,
    audience: EvidencePackAudience,
    files_sha256: Sha256Hex,
    file_count: Decimal,
  })
  .strict();
export type EvidencePackPayload = z.infer<typeof EvidencePackPayload>;

/** The verifier's results (ADR-034 §4.2): ADR-018 §6's, and three of the pack's own. */
export const EVIDENCE_PACK_RESULTS = [
  "valid",
  "valid_key_retired",
  "unsigned",
  "key_revoked",
  "unknown_kid",
  "invalid_signature",
  "malformed",
  "wrong_issuer",
  "manifest_mismatch",
  "file_mismatch",
] as const;
export const EvidencePackResult = z.enum(EVIDENCE_PACK_RESULTS);
export type EvidencePackResult = z.infer<typeof EvidencePackResult>;
