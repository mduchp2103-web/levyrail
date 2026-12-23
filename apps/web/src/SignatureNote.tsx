/**
 * What a receipt's signature says, in the words of ADR-018 §7 (#278 7667927629 item 2). The
 * verdict comes from the verifier of ADR-018 §6. "Signed by Levyrail" means Levyrail recorded this
 * receipt as shown: it is not a check of the result, so it never says "verified" and is never green
 * (rule 6, brief-60 A5). Since #1430 the public receipt (`/r`) uses it too, for the not-signed
 * cases (`unsignedVerdict`); the signed cases there wait for the verifier (C3's PR 2c), and public
 * pages say "signed" only once signing runs on production (ADR-018 §7).
 */
export type SignatureVerdict =
  | {
      readonly kind: "valid";
      /**
       * The receipt version the signature covers (ADR-018 §6). `version` and `kid` come from the
       * checked JWS payload and protected header, never from the unsigned `signatures[]` labels.
       */
      readonly version: number;
      readonly kid: string;
      /** When Levyrail recorded the signature: not part of what is signed. */
      readonly signedAt: string;
      /** `valid_key_retired`: the key was retired after it signed. */
      readonly retired: boolean;
      /** An older version's only signature used a key since revoked. */
      readonly earlierRevoked?: boolean;
      /** The receipt shows a target host that the signed payload does not hold. */
      readonly hostUnsigned?: boolean;
    }
  | { readonly kind: "key_revoked"; readonly revokedOn: string }
  /** `invalid_signature`, `malformed`, `wrong_issuer`, `unknown_kid`, `payload_mismatch`. */
  | { readonly kind: "does_not_check_out" }
  /** No signature (`[]`), with the case the API names; never an error. */
  | {
      readonly kind: "unsigned";
      /** `other`: a reason this page does not know (an open set, spec §1.9): plain "Not signed". */
      readonly reason: "sandbox" | "held" | "before_signing" | "not_yet" | "host_private" | "other";
    };

const UNSIGNED = {
  sandbox: "Sandbox actions are not signed",
  held: "Not signed: held for review by Levyrail",
  before_signing: "Not signed: issued before receipt signing started",
  not_yet: "Not signed yet",
  // ADR-037 §4: signed, but the signature names the shop's own address, so the page leaves it out.
  host_private: "The signature is not shown because it names the shop's address.",
  other: "Not signed",
} as const;

/** The API's `unsigned_reason` values (spec §6.6d) and the case of ADR-018 §7 each one names. */
const REASONS: Readonly<
  Record<string, "sandbox" | "held" | "before_signing" | "not_yet" | "host_private">
> = {
  sandbox: "sandbox",
  held_for_review: "held",
  before_signing_started: "before_signing",
  not_signed_yet: "not_yet",
  host_private: "host_private",
};

/**
 * The verdict a receipt's own fields give without a verifier (spec §6.6d): only `signatures: []`,
 * which is "not signed" with the case `unsigned_reason` names, never an error. Null means nothing
 * is shown: `signatures` absent (signing does not run on production yet, so the receipt looks as
 * before), or signatures present, which only the verifier of ADR-018 §6 may call signed (a later
 * PR, with the receipt-keys route).
 */
export function unsignedVerdict(
  signatures: readonly unknown[] | null | undefined,
  reason: string | null | undefined,
): SignatureVerdict | null {
  // Anything but an array (absent, or a malformed `null`) shows no line: it fails closed (C7 #1416).
  if (!Array.isArray(signatures) || signatures.length > 0) return null;
  const known =
    typeof reason === "string" && Object.hasOwn(REASONS, reason) ? REASONS[reason] : undefined;
  return { kind: "unsigned", reason: known ?? "other" };
}

/** A signature that cannot be trusted is a warning; every other case is neutral, never green. */
const tone = (v: SignatureVerdict) =>
  v.kind === "key_revoked" || v.kind === "does_not_check_out" ? "warning" : "neutral";

function words(v: SignatureVerdict) {
  switch (v.kind) {
    case "valid":
      return (
        <>
          <strong>Signed by Levyrail (version {v.version})</strong>, key <code>{v.kid}</code>
          {v.retired && ", key since retired"}. {v.signedAt}, recorded by Levyrail (not part of the
          signature).
          {v.earlierRevoked === true && (
            <>
              {" "}
              <span>Note: an earlier version's signature used a revoked key.</span>
            </>
          )}
          {v.hostUnsigned === true && (
            <>
              {" "}
              <span>The target shown is not part of the signature.</span>
            </>
          )}
        </>
      );
    case "key_revoked":
      return `Signature no longer trusted: Levyrail revoked this key on ${v.revokedOn}`;
    case "does_not_check_out":
      return "This signature does not check out";
    case "unsigned":
      return UNSIGNED[v.reason];
  }
}

export function SignatureNote({ verdict }: { verdict: SignatureVerdict }) {
  return (
    <p role="group" aria-label="Signature" className="signature-note" data-tone={tone(verdict)}>
      {words(verdict)}
    </p>
  );
}
