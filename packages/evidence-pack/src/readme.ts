import type { PackMeaning, PackOf } from "./list.js";

/** A receipt whose signers refuse to sign it as it is now (ADR-034 §4.2, ADR-018a §2.5, ADR-032 §3.6). */
export type NeverSigned = "sandbox" | "not_ended" | "reading" | "erased";

/** The reason, without a promise: nobody can tell when, or whether, an open receipt will be final. */
const NEVER_SIGNED: Record<NeverSigned, readonly string[]> = {
  sandbox: ["This is a sandbox action. Levyrail signs neither its receipt nor this list."],
  not_ended: [
    "The receipt shows no ended execution of this action.",
    "Levyrail signs an action's list only after its execution has ended.",
  ],
  reading: [
    "Levyrail was still reading the source for this verification.",
    "Levyrail signs a verification's list only after its result is final.",
  ],
  erased: ["The organization's stored content was erased. Levyrail signs nothing for it any more."],
};

/** What `README.txt` depends on; nothing here is a build time (ADR-034 §4.2, deterministic). */
export interface ReadmeOf {
  readonly of: PackOf;
  readonly issuer: string;
  /** The newest time in the pack's own rows. */
  readonly stateAsOf: string;
  /** False when the rows changed after the last signed list: the pack then has no `manifest.jws`. */
  readonly signed: boolean;
  readonly signaturesWithheld: boolean;
  /** Why this list is not signed, now or ever; null: only its signature is not there yet (§4.2). */
  readonly neverSigned: NeverSigned | null;
  readonly meanings: ReadonlySet<PackMeaning>;
}

/** What each file shows, never more (ADR-034 §4.2, §4.4). In the order of the table there. */
const FILES: readonly (readonly [PackMeaning, string, string])[] = [
  ["receipt", "receipt.json", "the receipt, as the API returns it"],
  ["receipt_signature", "receipt.jws", "Levyrail's signatures of the receipt, one per line"],
  ["public_keys", "jwks.json", "a convenience copy of the public keys (see below)"],
  ["merkle_inclusion", "anchors/<day>.json", "where each signature sits in that day's tree"],
  ["merkle_root", "anchors/<day>.root", "that tree's root, 32 bytes"],
  [
    "timestamp_token",
    "anchors/<day>.tst",
    "a timestamp authority dated this root;\n  DSS reports whether that authority is qualified",
  ],
  ["evidence", "evidence/<check>.json", "what Levyrail stored for each check"],
  [
    "snapshot",
    "snapshot/<check>.json",
    "the object as it was read, where the organization opted in",
  ],
  [
    "confirmation",
    "confirmations/<id>.jws",
    "a confirmation, or the withdrawal of one, signed by\n  Levyrail; it is not that person's signature",
  ],
  ["summary", "summary.pdf", "a readable copy; the proof is in the signed files"],
];

const ORIGIN = /^https?:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

const KINDS: readonly string[] = ["action", "verification"];
const AUDIENCES: readonly string[] = ["private", "private_withheld", "public"];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const section = (title: string, lines: readonly string[]): string[] => [
  title,
  ...lines.map((l) => (l.startsWith("  ") ? l : `- ${l}`)),
  "",
];

/** `README.txt` (ADR-034 §4.2, §4.4): how to check each file, and what a pass does not show. ASCII. */
export const readmeText = (r: ReadmeOf): string => {
  // They are printed: nothing but these forms may add a line or a claim to the text.
  if (!ORIGIN.test(r.issuer)) throw new Error("the issuer is an origin");
  if (!UTC.test(r.stateAsOf) || Number.isNaN(Date.parse(r.stateAsOf)))
    throw new Error("the state's time is RFC 3339 in UTC");
  if (
    !KINDS.includes(r.of.kind) ||
    !AUDIENCES.includes(r.of.audience) ||
    !UUID.test(r.of.receiptId)
  )
    throw new Error("the receipt's kind, its id and the audience are known ones");
  const has = (m: PackMeaning) => r.meanings.has(m);
  const proofs = has("receipt_signature") || has("confirmation");
  const lines = [
    "LEVYRAIL EVIDENCE PACK",
    "",
    `Receipt: ${r.of.receiptId} (${r.of.kind})`,
    `Pack: ${r.of.audience}`,
    `State as of: ${r.stateAsOf}`,
    "",
    ...section("FILES", [
      "manifest.json: the list of the files below, each with its size and SHA-256",
      ...(r.signed ? ["manifest.jws: Levyrail's signature of that list"] : []),
      ...FILES.filter(([m]) => has(m)).map(([, path, what]) => `${path}: ${what}`),
      ...(r.of.audience === "private_withheld" && has("snapshot")
        ? ["The snapshot files are withheld from this pack: the list names them without a hash."]
        : []),
    ]),
    ...(r.signed
      ? []
      : r.neverSigned !== null
        ? section("THE LIST IS NOT SIGNED", [
            ...NEVER_SIGNED[r.neverSigned],
            "An unsigned list is not a pass.",
          ])
        : section("THE LIST IS NOT SIGNED YET", [
            "Either no list of this pack was signed yet, or the receipt's records changed since.",
            "The summary comes with the signature. A pack downloaded later may have both.",
            `An unsigned list is not a pass.${proofs ? " Each signed file inside keeps its own signature." : ""}`,
          ])),
    ...(r.signaturesWithheld
      ? section("THE RECEIPT'S SIGNATURE IS NOT IN THIS PACK", [
          "It names the owner's own address, so it is not public. Neither are the signed confirmations,",
          "  which hold its hash. The owner can show you the private pack.",
        ])
      : []),
    ...section("CHECK IT WITH THE OPEN VERIFIER", [
      "Get the keys from this address, or use a key set you saved before:",
      `  ${r.issuer}/.well-known/levyrail-receipt-keys.json`,
      "Never trust the jwks.json of a pack: it could hold anyone's key. Use a key from it only after",
      "  its kid and x match a key you trust, and take that key's status from the trusted set.",
      "With the package @levyrail/sdk (TypeScript, open source):",
      `  verifyEvidencePack(zip, keys, { expectedKind: "${r.of.kind}",`,
      `    expectedReceiptId: "${r.of.receiptId}",`,
      `    expectedIssuer: "${r.issuer}" })`,
      ...(r.signed
        ? ["  checks the list, its signature and every file against the list."]
        : [
            '  checks every file against the list. The answer is "unsigned" while the list is not signed.',
          ]),
      ...(proofs
        ? [
            "verifyEvidencePackProofs, with the same arguments, checks each signature in this pack's .jws",
            `  files${has("merkle_inclusion") ? ", and its place in the day's tree" : ""}.`,
          ]
        : []),
      `With the Python package levyrail: verify_evidence_pack${proofs ? " and verify_evidence_pack_proofs" : ""}, with`,
      "  the same arguments as expected_kind, expected_receipt_id and expected_issuer.",
    ]),
    ...(has("timestamp_token")
      ? section("CHECK THE TIMESTAMP WITH THE EU DSS VALIDATOR", [
          "Give DSS anchors/<day>.tst as a detached timestamp and anchors/<day>.root as the signed",
          "  (original) document. DSS reports whether the timestamp is valid, its time, and whether it",
          "  is qualified. That is DSS's conclusion from the EU trusted lists; Levyrail does not state it.",
          "DSS does not check Levyrail's signatures or the tree. The open verifier does.",
        ])
      : []),
    ...section("WHAT THIS PACK DOES NOT SHOW", [
      ...(has("receipt_signature")
        ? [
            "That what the receipt says is true: the signatures show only that Levyrail issued it and that",
            "  it was not changed.",
          ]
        : [
            "That what the receipt says is true, or that Levyrail issued it: it has no signature here.",
          ]),
      ...(r.of.kind === "action" ? ["That the action happened at that time."] : []),
      "That no receipt was left out.",
      'The time of the list: the manifest is not dated, and "State as of" is Levyrail\'s statement.',
      "That the list is the latest: an older pack, without a later confirmation or withdrawal or a",
      "  later re-signature, still verifies. If you need the current state, read the live receipt.",
    ]),
    ...(r.of.audience === "public"
      ? section("A PUBLIC PACK CANNOT BE RECALLED", [
          "Withdrawing the publication only stops new downloads and the page.",
          "A copy already downloaded still verifies.",
        ])
      : []),
  ];
  return `${lines.join("\n").trimEnd()}\n`;
};
