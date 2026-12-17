import { type ReactNode, useEffect, useState } from "react";
import { isDefiniteRefusal, type ApiClient } from "./api.js";
import { fillPath } from "./levyrail-api.js";
import { LoadFailed, Loading } from "./PageState.js";
import { ReceiptSignature } from "./ReceiptSignature.js";
import type { SignatureCheck } from "./receipt-verdict.js";
import { SignatureNote, unsignedVerdict } from "./SignatureNote.js";
import { AnchorNote } from "./AnchorNote.js";
import { VerifiedBadge } from "./VerifiedBadge.js";

/**
 * `GET /public/receipts/{public_id}` (api-spec §6.6, ADR-005 §2.11): `planned`, typed by hand
 * until it is in the OpenAPI document. The API builds this answer by copying an allowlist.
 */
export interface PublicReceipt {
  readonly schema: string;
  readonly action_id: string;
  readonly type: string;
  readonly snapshot: { readonly hash: string };
  readonly target?: { readonly host?: string };
  readonly verification: {
    readonly checks: readonly {
      readonly check: string;
      readonly result: string;
      readonly checked_at: string;
    }[];
  };
  /**
   * Spec §6.6d, both `planned`: absent until signing runs on production. Read as `unknown`: only
   * an array and a string or null are used, anything else shows no signature line.
   */
  readonly signatures?: unknown;
  readonly unsigned_reason?: unknown;
  /** Spec §6.6e, `planned` (ADR-023 §4.1): read as `unknown` by `anchorLines`. */
  readonly anchors?: unknown;
}

/**
 * The receipt's signature line (ADR-018 §7). Only `signatures: []` gives one: "not signed" with
 * the case `unsigned_reason` names. Present signatures give none until the verifier of ADR-018 §6
 * is wired, so this page never says "signed" on its own; absent or ill-typed fields give none.
 */
function unsignedNote(r: PublicReceipt) {
  if (!Array.isArray(r.signatures)) return null;
  const reason = r.unsigned_reason;
  if (reason !== undefined && reason !== null && typeof reason !== "string") return null;
  return unsignedVerdict(r.signatures, reason);
}

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly receipt: PublicReceipt };

const SCHEMA = "levyrail.public_receipt.v1";
const text = (v: unknown): v is string => typeof v === "string";
const field = (o: unknown, name: string): unknown =>
  typeof o === "object" && o !== null ? (o as Record<string, unknown>)[name] : undefined;
/** Only a well-formed answer is shown; anything else is treated as a failure, never guessed. */
function isPublicReceipt(a: unknown): a is PublicReceipt {
  const checks = field(field(a, "verification"), "checks");
  return (
    field(a, "schema") === SCHEMA &&
    text(field(a, "action_id")) &&
    text(field(a, "type")) &&
    text(field(field(a, "snapshot"), "hash")) &&
    Array.isArray(checks) &&
    // §6.6: at least one and at most 50 checks; a receipt without evidence is not a receipt.
    checks.length >= 1 &&
    checks.length <= 50 &&
    checks.every(
      (c: unknown) =>
        // The projection carries passing checks only (§6.6); any other result means it is wrong.
        text(field(c, "check")) && field(c, "result") === "pass" && text(field(c, "checked_at")),
    )
  );
}

/**
 * The page around a public receipt that is not shown (loading, not found, failed): one landmark
 * and one heading, which is not the receipt's own heading, since no receipt is shown.
 */
export function PublicReceiptFrame({ children }: { children: ReactNode }) {
  return (
    <main>
      <h1>Public receipt</h1>
      {children}
    </main>
  );
}

/**
 * Public receipt, for signed-out readers (spec LEV-005 §3.1). This screen asks only the public
 * route — never the session, never the private receipt — and it prints the allowlisted fields
 * one by one, so a field the answer should not carry is not shown either. An answer that is not
 * exactly a public receipt (another schema, a check that did not pass) is not shown at all.
 */
export function PublicReceiptPage({
  client,
  publicId,
  copy,
  signatureCheck,
}: {
  client: ApiClient;
  publicId: string;
  /**
   * The verifier of ADR-018 §6 (`verifyReceiptSignatures`, C3's PR 2c) and the issuer it must
   * accept. Without it, present signatures show no line: this page never says "signed" on its own.
   */
  signatureCheck?: SignatureCheck | undefined;
  /** The clipboard, for the badge's Copy button; tests pass their own. */
  copy?: ((text: string) => Promise<void>) | undefined;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  useEffect(() => {
    let current = true;
    setState({ kind: "loading" });
    client
      .request<unknown>("GET", fillPath("/public/receipts/{public_id}", { public_id: publicId }))
      .then(
        (answer) => {
          if (!current) return;
          setState(
            isPublicReceipt(answer) ? { kind: "ready", receipt: answer } : { kind: "failed" },
          );
        },
        (err: unknown) => {
          if (!current) return;
          const missing = isDefiniteRefusal(err) && err.problem.status === 404;
          setState({ kind: missing ? "missing" : "failed" });
        },
      );
    return () => {
      current = false;
    };
  }, [client, publicId]);

  // Until a receipt is shown the page still has its landmark and its one heading (axe).
  if (state.kind === "loading")
    return (
      <PublicReceiptFrame>
        <Loading />
      </PublicReceiptFrame>
    );
  if (state.kind === "missing")
    return (
      <PublicReceiptFrame>
        <p role="alert">Not found. This receipt does not exist or is not public.</p>
      </PublicReceiptFrame>
    );
  if (state.kind === "failed")
    return (
      <PublicReceiptFrame>
        <LoadFailed>Could not load the receipt.</LoadFailed>
      </PublicReceiptFrame>
    );
  const { receipt } = state;
  const passed = receipt.verification.checks;
  const signature = unsignedNote(receipt);
  return (
    <main>
      <h1>Levyrail receipt</h1>
      <VerifiedBadge publicId={publicId} checks={passed} copy={copy} />
      <dl>
        <dt>Action</dt>
        <dd>{receipt.action_id}</dd>
        <dt>Type</dt>
        <dd>
          <code>{receipt.type}</code>
        </dd>
        <dt>Snapshot hash</dt>
        <dd>
          <code>{receipt.snapshot.hash}</code>
        </dd>
        {text(receipt.target?.host) && (
          <>
            <dt>Target</dt>
            <dd>{receipt.target.host}</dd>
          </>
        )}
      </dl>
      {signature !== null && <SignatureNote verdict={signature} />}
      <AnchorNote receipt={receipt} />
      {signatureCheck !== undefined &&
        Array.isArray(receipt.signatures) &&
        receipt.signatures.length > 0 && (
          <ReceiptSignature client={client} receipt={receipt} check={signatureCheck} />
        )}
      <h2>Checks that passed</h2>
      <ul>
        {passed.map((c, i) => (
          <li key={i}>
            {c.check} at {c.checked_at}
          </li>
        ))}
      </ul>
    </main>
  );
}
