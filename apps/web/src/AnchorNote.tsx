import { anchorLines } from "./anchor-lines.js";

/**
 * The anchoring lines under the signature line (ADR-023 §4.3), on both receipts. Nothing for a
 * sandbox or an unsigned receipt: neither is ever anchored (§4.1), and the signature line already
 * says why, so "Not anchored yet" would promise what will not come.
 */
export function AnchorNote({
  receipt,
}: {
  receipt: {
    readonly anchors?: unknown;
    readonly signatures?: unknown;
    readonly sandbox?: unknown;
  };
}) {
  if (receipt.sandbox === true) return null;
  if (Array.isArray(receipt.signatures) && receipt.signatures.length === 0) return null;
  const shown = anchorLines(receipt.anchors);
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
