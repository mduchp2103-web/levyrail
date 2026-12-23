import { useId, useState } from "react";
import { absoluteUtc } from "./ui/Time.js";

const writeToClipboard = (text: string) => navigator.clipboard.writeText(text);

/** The plain-text link another site can paste: no image, no script, only this receipt's address. */
export const badgeCode = (origin: string, publicId: string) =>
  `<a href="${origin}/r/${encodeURIComponent(publicId)}">Verified by Levyrail</a>`;

/** The check time furthest in the future of those that parse; the exact string stays in `dateTime`. */
function latest(checks: readonly { readonly checked_at: string }[]): string | null {
  let best: { at: string; ms: number } | null = null;
  for (const c of checks) {
    const ms = Date.parse(c.checked_at);
    if (!Number.isNaN(ms) && (best === null || ms > best.ms)) best = { at: c.checked_at, ms };
  }
  return best?.at ?? null;
}

type Status = "" | "copied" | "refused";
const STATUS: Record<Status, string> = {
  "": "",
  copied: "Copied.",
  refused: "Your browser would not copy. Select the code above and copy it.",
};

/**
 * "Verified by Levyrail" (#278 7604538603). Shown only inside a receipt the page already accepted:
 * the public route answers only for an action VERIFIED by an independent read with public evidence
 * (api-spec §6.6), and the page refuses an answer with a check that did not pass. So the badge adds
 * no claim of its own; it states the checks the receipt carries. The status line is always in the
 * page (empty until a press), so nothing moves when it fills and a screen reader hears it.
 */
export function VerifiedBadge({
  publicId,
  checks,
  copy = writeToClipboard,
}: {
  publicId: string;
  checks: readonly { readonly checked_at: string }[];
  copy?: ((text: string) => Promise<void>) | undefined;
}) {
  const [status, setStatus] = useState<Status>("");
  const titleId = useId();
  const codeId = useId();
  const code = badgeCode(window.location.origin, publicId);
  const at = latest(checks);
  const n = checks.length;

  function press() {
    setStatus("");
    // A clipboard that throws before it returns a promise (no Clipboard API on an http page or an
    // old webview) is a refusal like any other: the person is told to copy by hand.
    Promise.resolve()
      .then(() => copy(code))
      .then(
        () => {
          setStatus("copied");
        },
        () => {
          setStatus("refused");
        },
      );
  }

  return (
    <section className="verified-badge" aria-labelledby={titleId}>
      <p className="verified-badge-mark">
        <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" focusable="false">
          <circle cx="10" cy="10" r="9" />
          <path d="M5.5 10.5l3 3 6-7" />
        </svg>
        <strong id={titleId}>Verified by Levyrail</strong>
      </p>
      <p>
        {n} independent {n === 1 ? "check" : "checks"} passed
        {at === null ? (
          "."
        ) : (
          <>
            , the last at <time dateTime={at}>{absoluteUtc(at)}</time>.
          </>
        )}
      </p>
      <label htmlFor={codeId}>Badge code</label>
      <textarea id={codeId} readOnly rows={2} value={code} spellCheck={false} />
      <div className="verified-badge-actions">
        <button type="button" onClick={press}>
          Copy badge code
        </button>
        <span data-badge-status="" aria-live="polite">
          {STATUS[status]}
        </span>
      </div>
    </section>
  );
}
