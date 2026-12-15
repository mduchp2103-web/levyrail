import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "./api.js";
import {
  extraWords,
  RECEIPT_KEYS_PATH,
  signatureLine,
  type SignatureCheck,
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
  check,
}: {
  client: ApiClient;
  /** The receipt exactly as the API answered: the verifier checks this object. */
  receipt: unknown;
  check: SignatureCheck;
}) {
  const [state, setState] = useState<State>({ kind: "checking" });
  const [attempt, setAttempt] = useState(0);
  // Another receipt: its line starts over in this very render, so a finished line of the previous
  // receipt (possibly "Signed by Levyrail") is never shown against it, not even once.
  const [shownFor, setShownFor] = useState(receipt);
  if (shownFor !== receipt) {
    setShownFor(receipt);
    setState({ kind: "checking" });
  }
  // The latest verifier and issuer are used when a check starts; a new object per render (an
  // inline prop) does not start one.
  const latest = useRef(check);
  useEffect(() => {
    latest.current = check;
  });
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let current = true;
    setState({ kind: "checking" });
    client
      .request<unknown>("GET", RECEIPT_KEYS_PATH)
      .then((jwks) => {
        const { verifier, expectedIssuer } = latest.current;
        return verifier(receipt, jwks, { expectedIssuer }).then((verdict) => ({
          verdict,
          expectedIssuer,
        }));
      })
      .then(
        ({ verdict, expectedIssuer }) => {
          if (current)
            setState({ kind: "done", line: signatureLine(verdict, receipt, expectedIssuer) });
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
