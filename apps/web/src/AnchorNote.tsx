import { anchorLines } from "./anchor-lines.js";
import type { SignatureLine } from "./receipt-verdict.js";

/**
 * Whether a signature line may stand above the anchoring lines (ADR-023 §4.3). Anchoring proves
 * only that the JWS existed by then, and never overrides a signature the page rejects: so only a
 * signature that checks out (`valid`, `valid_key_retired`) or whose key was later revoked carries
 * them. An unsigned version, a sandbox receipt or a signature that does not check out carries none.
 */
export function anchorsBelong(line: SignatureLine): boolean {
  if (line.note === "extra") return line.line.kind === "key_revoked_undated";
  return line.verdict.kind === "valid" || line.verdict.kind === "key_revoked";
}

/**
 * The anchoring lines (ADR-023 §4.3), shown by `ReceiptSignature` under a signature line for which
 * `anchorsBelong` holds: never on their own, never while the check runs, never without a check.
 */
export function AnchorNote({ anchors }: { anchors: unknown }) {
  const shown = anchorLines(anchors);
  if (shown.kind === "none") return null;
  return (
    <div role="group" aria-label="Anchoring" className="anchor-note">
      {shown.kind === "not_yet" ? (
        <p>Not anchored yet</p>
      ) : (
        shown.lines.map((l) => <p key={l}>{l}</p>)
      )}
    </div>
  );
}
