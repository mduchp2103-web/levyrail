/**
 * What a receipt's signature says, in the words of ADR-018 §7 (#278 7667927629 item 2). The
 * verdict comes from the verifier of ADR-018 §6; nothing passes one in yet, so this is the place
 * and its words only. "Signed by Levyrail" means Levyrail recorded this receipt as shown: it is
 * not a check of the result, so it never says "verified" and is never green (rule 6, brief-60
 * A5). Public pages say "signed" only once signing runs on production (ADR-018 §7); this note is
 * not used on one.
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
    }
  | { readonly kind: "key_revoked"; readonly revokedOn: string }
  /** `invalid_signature`, `malformed`, `wrong_issuer`, `unknown_kid`, `payload_mismatch`. */
  | { readonly kind: "does_not_check_out" }
  /** No signature (`[]`), with the case the API names; never an error. */
  | {
      readonly kind: "unsigned";
      readonly reason: "sandbox" | "held" | "before_signing" | "not_yet";
    };

const UNSIGNED = {
  sandbox: "Sandbox actions are not signed",
  held: "Not signed: held for review by Levyrail",
  before_signing: "Not signed: issued before receipt signing started",
  not_yet: "Not signed yet",
} as const;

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
