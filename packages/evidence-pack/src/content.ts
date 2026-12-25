import { canonicalBytes, type JsonValue } from "@levyrail/sdk";
import { type PackFile, type PackList, type PackOf, packList, type PackMeaning } from "./list.js";
import { type NeverSigned, readmeText } from "./readme.js";
import { packZip } from "./zip.js";

/** One period's part of the pack (ADR-023 §4.1, §6; ADR-035): the entries of the pack's own JWS. */
export interface PackAnchors {
  readonly period: string;
  readonly entries: readonly unknown[];
  /** The root as 32 raw bytes. */
  readonly root: Uint8Array;
  /** The RFC 3161 `TimeStampToken`, once there is one. */
  readonly token: Uint8Array | null;
}

/**
 * What a pack is made of, read in one snapshot. The caller reads what the audience may see: a public
 * pack's receipt is the public answer. JSON values are written in their RFC 8785 form, so that the
 * worker and the API give the same bytes for the same rows.
 */
export interface PackContent {
  readonly issuer: string;
  readonly receipt: unknown;
  /** Each signature of the receipt, in the order they are listed. */
  readonly signatures: readonly string[];
  /** Every public key that a JWS in the pack names, the list's own included; null when it has none. */
  readonly keys: unknown;
  readonly anchors: readonly PackAnchors[];
  readonly evidence: readonly { readonly check: string; readonly value: unknown }[];
  readonly snapshots: readonly { readonly check: string; readonly value: unknown }[];
  readonly confirmations: readonly {
    readonly id: string;
    readonly signatures: readonly string[];
  }[];
  /**
   * A public pack of a receipt whose signature names the owner's host (`host_private`, ADR-037 §4):
   * `signatures`, `anchors` and `confirmations` are then empty, and `README.txt` says why.
   */
  readonly signaturesWithheld: boolean;
  /** The org's content was erased: nothing is signed for it any more (ADR-034 §4.2, §4.3). */
  readonly orgErased: boolean;
  /** The newest time among those rows, RFC 3339 UTC. */
  readonly stateAsOf: string;
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const lines = (jws: readonly string[]): Uint8Array => utf8(jws.map((j) => `${j}\n`).join(""));
/** For plain JSON values, as the API answers with: an absent (`undefined`) member is left out. */
const json = (v: unknown): Uint8Array => canonicalBytes(JSON.parse(JSON.stringify(v)) as JsonValue);

/**
 * What the audience may see of it, for the summary (ADR-034 §4.3): no value of a withheld snapshot, and in
 * public neither evidence nor a snapshot. The list alone would leave this to whoever draws the PDF.
 */
export const contentFor = <C extends PackContent>(of: PackOf, c: C): C => ({
  ...c,
  evidence: of.audience === "public" ? [] : c.evidence,
  snapshots:
    of.audience === "public"
      ? []
      : of.audience === "private_withheld"
        ? c.snapshots.map(({ check }) => ({ check, value: null }))
        : c.snapshots,
});

/** The list of this receipt, as it is now, is not one Levyrail signs: a signing job has nothing to do. */
export class NeverSignedError extends Error {
  override readonly name = "NeverSignedError";
}

const UNSIGNABLE: Record<NeverSigned, string> = {
  sandbox: "a sandbox action",
  not_ended: "an action whose execution has not ended",
  reading: "a verification that is still reading",
  erased: "an erased organization",
};
const ENDED = ["SUCCEEDED", "FAILED", "UNKNOWN"];
const field = (o: unknown, name: string): unknown =>
  typeof o === "object" && o !== null ? (o as Record<string, unknown>)[name] : undefined;

/** Why the list of this receipt, as it is now, is never signed (ADR-034 §4.2); null: it is signed. */
const neverSignedAs = (of: PackOf, { receipt, orgErased }: PackContent): NeverSigned | null => {
  if (orgErased) return "erased";
  if (of.kind === "verification") return field(receipt, "state") === "reading" ? "reading" : null;
  if (field(receipt, "sandbox") === true) return "sandbox";
  const status = field(field(receipt, "execution"), "status");
  return typeof status === "string" && !ENDED.includes(status) ? "not_ended" : null;
};

/** The files of a pack but its summary (ADR-034 §4.2). A confirmation nobody signed yet has no file. */
export const packFiles = (of: PackOf, c: PackContent, signed: boolean): PackFile[] => {
  const isPublic = of.audience === "public";
  if (c.anchors.some((a) => a.root.length !== 32)) throw new Error("a tree's root is 32 bytes");
  const files: PackFile[] = [
    { path: "receipt.json", meaning: "receipt", data: json(c.receipt) },
    ...(c.signatures.length === 0
      ? []
      : [
          { path: "receipt.jws", meaning: "receipt_signature" as const, data: lines(c.signatures) },
        ]),
    ...(c.keys === null
      ? []
      : [{ path: "jwks.json", meaning: "public_keys" as const, data: json(c.keys) }]),
    ...c.anchors.flatMap((a): PackFile[] => [
      { path: `anchors/${a.period}.json`, meaning: "merkle_inclusion", data: json(a.entries) },
      { path: `anchors/${a.period}.root`, meaning: "merkle_root", data: a.root },
      ...(a.token === null
        ? []
        : [
            {
              path: `anchors/${a.period}.tst`,
              meaning: "timestamp_token" as const,
              data: a.token,
            },
          ]),
    ]),
    // A public pack has neither (the table of §4.2), whatever the caller read.
    ...(isPublic ? [] : c.evidence).map((e): PackFile => ({
      path: `evidence/${e.check}.json`,
      meaning: "evidence",
      data: json(e.value),
    })),
    ...(isPublic ? [] : c.snapshots).map((e): PackFile => ({
      path: `snapshot/${e.check}.json`,
      meaning: "snapshot",
      data: json(e.value),
    })),
    ...c.confirmations
      .filter((x) => x.signatures.length > 0)
      .map((x): PackFile => ({
        path: `confirmations/${x.id}.jws`,
        meaning: "confirmation",
        data: lines(x.signatures),
      })),
  ];
  const meanings = new Set<PackMeaning>(files.map((f) => f.meaning));
  // The summary comes with the signature: a signed list always has one.
  if (signed) meanings.add("summary");
  if (
    c.signaturesWithheld &&
    (!isPublic ||
      c.anchors.length > 0 ||
      meanings.has("receipt_signature") ||
      meanings.has("confirmation"))
  )
    throw new Error("signatures are withheld from a public pack only, and all of them");
  const neverSigned = neverSignedAs(of, c);
  if (signed && neverSigned !== null)
    throw new NeverSignedError(`the list of ${UNSIGNABLE[neverSigned]} is not signed`);
  const readme = readmeText({
    neverSigned,
    signaturesWithheld: c.signaturesWithheld,
    of,
    issuer: c.issuer,
    stateAsOf: c.stateAsOf,
    signed,
    meanings,
  });
  return [{ path: "README.txt", meaning: "readme", data: utf8(readme) }, ...files];
};

const summary = (data: Uint8Array): PackFile => ({ path: "summary.pdf", meaning: "summary", data });

/** The list the worker signs: every file and the summary drawn for exactly these files. */
export const signedPackList = (of: PackOf, c: PackContent, pdf: Uint8Array): PackList =>
  packList(of, [...packFiles(of, c, true), summary(pdf)]);

/** The latest stored list of this receipt and audience, with its signature and its summary. */
export interface StoredPack {
  readonly manifest: Uint8Array;
  readonly jws: string;
  readonly summaryPdf: Uint8Array | null;
  /** A change since then waits to be built: the PDF may be out of date though no other file is (§4.3). */
  readonly pending: boolean;
}

/**
 * What a pack serves (ADR-034 §4.2): the stored list and its JWS while the rows still give exactly that
 * list; otherwise the new list, unsigned and without a summary. `current` false: there is no signature of
 * this list yet, or never will be; the queue knows which (0177). Over 25 MiB it throws `PackTooLargeError`.
 */
export const servePack = (
  of: PackOf,
  c: PackContent,
  stored: StoredPack | null,
): { readonly zip: Uint8Array; readonly current: boolean } => {
  if (stored !== null && !stored.pending && stored.summaryPdf !== null) {
    const list = signedPackList(of, c, stored.summaryPdf);
    if (Buffer.from(list.manifest).equals(stored.manifest))
      return { zip: packZip(list, stored.jws), current: true };
  }
  return { zip: packZip(packList(of, packFiles(of, c, false)), null), current: false };
};
