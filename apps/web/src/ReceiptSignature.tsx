import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "./api.js";
import {
  extraWords,
  RECEIPT_KEYS_PATH,
  signatureLine,
  type ReceiptVerifier,
  type SignatureLine,
} from "./receipt-verdict.js";
import { SignatureNote } from "./SignatureNote.js";

type State =
  | { readonly kind: "checking" }
  | { readonly kind: "failed" }
  | { readonly kind: "done"; readonly line: SignatureLine };

/** The frame of `SignatureNote`, for the lines it does not hold yet (same landmark and tone). */
function Frame({ warning, children }: { warning: boolean; children: React.ReactNode }) {
  return (
    <p
      role="group"
      aria-label="Signature"
      className="signature-note"
      data-tone={warning ? "warning" : "neutral"}
    >
      {children}
    </p>
  );
}

/**
 * A receipt's signatures, checked in the browser (ADR-018 §6): the public keys from the API, then
 * the verifier, then the words of §7. Only the verifier's verdict may say "signed". The line keeps
 * its place while checking and after a failure, so nothing below it moves; one polite live region
 * says the result.
 */
export function ReceiptSignature({
  client,
  receipt,
  verifier,
}: {
  client: ApiClient;
  /** The receipt exactly as the API answered: the verifier checks this object. */
  receipt: unknown;
  verifier: ReceiptVerifier;
}) {
  const [state, setState] = useState<State>({ kind: "checking" });
  const [attempt, setAttempt] = useState(0);
  // The verifier of the first render is used: a new function per render must not check again.
  const verify = useRef(verifier);
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let current = true;
    setState({ kind: "checking" });
    client
      .request<unknown>("GET", RECEIPT_KEYS_PATH)
      .then((jwks) => verify.current(receipt, jwks))
      .then(
        (verdict) => {
          if (current) setState({ kind: "done", line: signatureLine(verdict, receipt) });
        },
        // No keys, or a verifier that threw: no verdict, so nothing is claimed either way.
        () => {
          if (current) setState({ kind: "failed" });
        },
      );
    return () => {
      current = false;
    };
  }, [client, receipt, attempt]);

  return (
    // The region takes the focus from "Try again", whose button goes away while checking.
    <div aria-live="polite" data-region="signature" tabIndex={-1} ref={region}>
      {state.kind === "checking" && <Frame warning={false}>Checking the signature…</Frame>}
      {state.kind === "failed" && (
        <Frame warning={false}>
          The signature could not be checked right now.{" "}
          <button
            type="button"
            onClick={() => {
              region.current?.focus();
              setAttempt((n) => n + 1);
            }}
          >
            Try again
          </button>
        </Frame>
      )}
      {state.kind === "done" &&
        (state.line.note === "standard" ? (
          <SignatureNote verdict={state.line.verdict} />
        ) : (
          <Frame warning={extraWords(state.line.line).warning}>
            {extraWords(state.line.line).text}
          </Frame>
        ))}
    </div>
  );
}
