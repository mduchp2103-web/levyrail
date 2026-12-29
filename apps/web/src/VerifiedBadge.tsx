import { useId, useState } from "react";
import { absoluteUtc } from "./ui/Time.js";

const writeToClipboard = (text: string) => navigator.clipboard.writeText(text);

/** The plain-text link another site can paste: no image, no script, only this receipt's address. */
export const badgeCode = (origin: string, publicId: string) =>
  `<a href="${origin}/r/${encodeURIComponent(publicId)}">Verified by Levyrail</a>`;

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/**
 * The check time furthest in the future of those that are real UTC instants; the exact string
 * stays in `dateTime`. A day the calendar does not have (30 Feb, T24:00) is rolled over by
 * `Date.parse`, so it must read back as itself, or it would show as another date (C10 T18).
 */
function latest(checks: readonly { readonly checked_at: string }[]): string | null {
  let best: { at: string; ms: number } | null = null;
  for (const c of checks) {
    const t = c.checked_at;
    const ms = Date.parse(t);
    const real =
      INSTANT.test(t) &&
      !Number.isNaN(ms) &&
      new Date(ms).toISOString().slice(0, 19) === t.slice(0, 19);
    if (real && (best === null || ms > best.ms)) best = { at: t, ms };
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
export function VerifiedBadge({ checks }: { checks: readonly { readonly checked_at: string }[] }) {
  const titleId = useId();
  const at = latest(checks);
  const n = checks.length;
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
    </section>
  );
}

/**
 * The badge's code, for the owner of the site the action wrote to (R7-12d: not for the person who
 * scanned the QR, so the page shows it last, folded). Its status line is always in the page, empty
 * until a press, so nothing moves when it fills and a screen reader hears it.
 */
export function BadgeCode({
  publicId,
  copy = writeToClipboard,
}: {
  publicId: string;
  copy?: ((text: string) => Promise<void>) | undefined;
}) {
  const [status, setStatus] = useState<Status>("");
  const codeId = useId();
  const code = badgeCode(window.location.origin, publicId);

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
    <div className="verified-badge-code">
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
    </div>
  );
}
