import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "./api.js";
import {
  extraWords,
  RECEIPT_KEYS_PATH,
  signatureLine,
  type SignatureCheck,
  type SignatureLine,
} from "./receipt-verdict.js";
import { AnchorNote, anchorsBelong } from "./AnchorNote.js";
import { SignatureNote } from "./SignatureNote.js";

/**
 * How long the verifier may take once the keys are here. A verifier that never settles would
 * leave "Checking the signature…" forever; after this the line says it could not be checked,
 * which claims nothing either way. (The keys request has the API client's own limit.)
 */
export const VERIFY_TIMEOUT_MS = 10_000;

/** A delay `setTimeout` keeps as given: a positive number of milliseconds up to 2^31 − 1. */
const usableDelay = (ms: number) => Number.isFinite(ms) && ms > 0 && ms <= 2 ** 31 - 1;

/** The keys file's shape at its outermost: an object with a `keys` list (RFC 7517 §5). */
const isKeySet = (x: unknown) =>
  typeof x === "object" &&
  x !== null &&
  !Array.isArray(x) &&
  Array.isArray((x as { keys?: unknown }).keys);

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
  timeoutMs = VERIFY_TIMEOUT_MS,
  anchors,
  onPassed,
}: {
  client: ApiClient;
  /** The receipt exactly as the API answered: the verifier checks this object. */
  receipt: unknown;
  check: SignatureCheck;
  timeoutMs?: number;
  /**
   * The receipt's `anchors[]` (ADR-023 §4.1), read as `unknown`: shown under the line only once the
   * check has ended in a signature it may stand under (`anchorsBelong`).
   */
  anchors?: unknown;
  /**
   * Told whether this receipt's signature has passed the check in this browser (`valid` or
   * `valid_key_retired` for the version shown), each time that changes. The page says what only a
   * checked signature may say ("the signature shows Levyrail made it") from this alone.
   */
  onPassed?: ((passed: boolean) => void) | undefined;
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
  const passed =
    state.kind === "done" && state.line.note === "standard" && state.line.verdict.kind === "valid";
  const told = useRef(onPassed);
  useEffect(() => {
    told.current = onPassed;
  });
  useEffect(() => {
    told.current?.(passed);
  }, [passed]);
  const region = useRef<HTMLDivElement>(null);
  const limit = usableDelay(timeoutMs) ? timeoutMs : VERIFY_TIMEOUT_MS;
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setState({ kind: "checking" });
    client
      .request<unknown>("GET", RECEIPT_KEYS_PATH)
      .then((jwks) => {
        // Unmounted, or another receipt or attempt: nothing of this check is needed any more.
        if (!current) throw new Error("check abandoned");
        // A 200 that is not a key set (an empty body, `{}`) is keys not served, not a bad signature.
        if (!isKeySet(jwks)) throw new Error("not a key set");
        const { verifier, expectedIssuer } = latest.current;
        // A synchronous throw lands here as a rejection too (inside `then`).
        const verdict = verifier(receipt, jwks, { expectedIssuer });
        const late = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("verifier timeout"));
          }, limit);
        });
        return Promise.race([verdict, late])
          .finally(() => {
            clearTimeout(timer);
          })
          .then((v) => signatureLine(v, receipt, expectedIssuer));
      })
      .then(
        (line) => {
          if (current) setState({ kind: "done", line });
        },
        // No keys, a verifier that threw or ran out of time, or a verdict that could not be read
        // into a line: nothing is claimed either way.
        () => {
          if (current) setState({ kind: "failed" });
        },
      );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [client, receipt, attempt, limit]);

  return (
    <>
      {/* The region takes the focus from "Try again", whose button goes away while checking. */}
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
      {state.kind === "done" && anchorsBelong(state.line) && <AnchorNote anchors={anchors} />}
    </>
  );
}
