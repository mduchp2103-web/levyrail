import { type ReactNode, useEffect, useId, useState } from "react";
import { isDefiniteRefusal, type ApiClient } from "./api.js";
import { fillPath } from "./levyrail-api.js";
import { LoadFailed, Loading } from "./PageState.js";
import { ReceiptSignature } from "./ReceiptSignature.js";
import { RECEIPT_KEYS_PATH, type SignatureCheck } from "./receipt-verdict.js";
import { SignatureNote, unsignedVerdict } from "./SignatureNote.js";
import { absoluteUtc } from "./ui/Time.js";
import { BadgeCode, VerifiedBadge } from "./VerifiedBadge.js";
import { checkWords } from "./check-words.js";
import { EvidencePackButton } from "./EvidencePackButton.js";
import { createPackApi, type PackApi } from "./evidence-pack.js";
import "./public-receipt.css";

/**
 * For strangers: the keys a receipt's signature is checked with, on this deployment's own origin,
 * which serves the API's keys file (render.yaml), as the page's own check reads them; and the
 * receipt standard, on the public site.
 */
const PUBLIC_KEYS_URL = RECEIPT_KEYS_PATH;
const STANDARD_URL = "https://levyrail.com/receipt-standard";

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
  /** ADR-037 §3, optional: the type's prefix (`notion.update_page` → `notion`); read as unknown. */
  readonly provider?: unknown;
  /** ADR-037 §3, optional: when the action finished; read as unknown. */
  readonly execution?: unknown;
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
  /**
   * ADR-020 A6 item 2, `planned`: unsigned, `null` or `{ at }`, when Levyrail verified an undo of
   * the action. Read as `unknown` by `undoneAtOf`.
   */
  readonly undone?: unknown;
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

/** ADR-037 §3: shown only when it is the type's own prefix, never anything the answer adds. */
function providerOf(r: PublicReceipt): string | null {
  const p = r.provider;
  return typeof p === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(p) && r.type.startsWith(`${p}.`)
    ? p
    : null;
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
/** `undone.at` as the contract reads it (`z.iso.datetime()`): any number of fraction digits. */
const UNDONE_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
/**
 * What each check read, in words (C3's wording 8010028802, spec §3): the line describes the check,
 * not its outcome, since every listed check passed. An unknown code shows as itself.
 */
function checkLine(check: string, at: string): string {
  const words = checkWords(check);
  return words === undefined ? `${check} at ${at}` : `${words}, ${at}`;
}

/** A strict UTC instant that `absoluteUtc()` can write for people; anything else shows as given. */
function isInstant(t: string, pattern: RegExp = INSTANT): boolean {
  if (!pattern.test(t) || Number.isNaN(Date.parse(t))) return false;
  // A date the calendar does not have (30 Feb, 31 Apr, T24:00) is rolled over by `Date.parse`,
  // not refused: it must read back as itself (C10 T18), as in receipt-verdict.ts.
  return new Date(Date.parse(t)).toISOString().slice(0, 19) === t.slice(0, 19);
}
/**
 * R4-4 / F14-19 (ADR-020 A6 item 4): when Levyrail verified an undo of the action, the time it did,
 * from `undone.at`; anything that is not a strict UTC instant there gives no line (rule 6).
 */
function undoneAtOf(r: PublicReceipt): string | null {
  // As strict as the contract (`{ at }` and nothing else, #2870): a value it would refuse, such as
  // one that also names a person, shows no line.
  const u = r.undone;
  if (typeof u !== "object" || u === null || Array.isArray(u) || Object.keys(u).join() !== "at")
    return null;
  const t = field(u, "at");
  return typeof t === "string" && isInstant(t, UNDONE_INSTANT) ? t : null;
}
function closedAtOf(r: PublicReceipt): string | null {
  const t = field(r.execution, "closed_at");
  return typeof t === "string" && isInstant(t) ? t : null;
}

/**
 * ADR-037 §2: a page whose checks are all connector reads says, in one fixed sentence, what the
 * reader cannot repeat, and what stands in for it. "The signature shows Levyrail made it" is said
 * only once this page's own check of the signature has passed (`signaturePassed`): a present but
 * unchecked, forged or still-checking signature gets the plain sentence (C7, levyrail-ops #4
 * 8052412117). `host_private` says why there is none.
 */
const CONNECTOR_LIMIT =
  "Checked by Levyrail at the source with the owner's read-only access. You cannot repeat this check yourself";
function connectorLimit(r: PublicReceipt, signaturePassed: boolean): string | null {
  if (!r.verification.checks.every((c) => c.check === "connector_read")) return null;
  const signed = Array.isArray(r.signatures) && r.signatures.length > 0;
  if (signed && signaturePassed) return `${CONNECTOR_LIMIT}; the signature shows Levyrail made it.`;
  if (signed) return `${CONNECTOR_LIMIT}.`;
  if (Array.isArray(r.signatures) && r.unsigned_reason === "host_private")
    return `${CONNECTOR_LIMIT}. The signature is held privately by the owner.`;
  return `${CONNECTOR_LIMIT}.`;
}

/** A time for a stranger: "23 Dec 2026, 10:00 UTC", with the exact instant in `dateTime`. */
function UtcTime({ at }: { at: string }) {
  return <time dateTime={at}>{absoluteUtc(at)}</time>;
}

/** The UTC date of an instant only ("29 Dec 2026"): ADR-020 §13 item 2 shows no time of an undo. */
function UtcDate({ at }: { at: string }) {
  const text = absoluteUtc(at);
  // The date only, in the markup too: the time of the undo never reaches the page.
  return <time dateTime={at.slice(0, 10)}>{text.slice(0, text.indexOf(","))}</time>;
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
  pack = createPackApi(client),
}: {
  client: ApiClient;
  publicId: string;
  /** The public evidence pack (ADR-034 §4.1); a test may give its own. */
  pack?: PackApi;
  /**
   * The verifier of ADR-018 §6 (`verifyReceiptSignatures`, C3's PR 2c) and the issuer it must
   * accept. Without it, present signatures show no line: this page never says "signed" on its own.
   */
  signatureCheck?: SignatureCheck | undefined;
  /** The clipboard, for the badge's Copy button; tests pass their own. */
  copy?: ((text: string) => Promise<void>) | undefined;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  // The receipt whose signature this page's check passed; another receipt has not passed.
  const [passedFor, setPassedFor] = useState<unknown>(null);
  const yourselfId = useId();
  // A read that failed (not a 404) is read again by the button; the count restarts the effect.
  const [attempt, setAttempt] = useState(0);
  // The attempt whose read last answered; 0 until a retried read answers. Each answer is a new
  // value, so a failure that follows a failure still moves the focus (C14, ops #4 8059537893).
  const [settled, setSettled] = useState(0);
  useEffect(() => {
    let current = true;
    setState({ kind: "loading" });
    client
      .request<unknown>("GET", fillPath("/public/receipts/{public_id}", { public_id: publicId }))
      .then(
        (answer) => {
          if (!current) return;
          setSettled(attempt);
          setState(
            isPublicReceipt(answer) ? { kind: "ready", receipt: answer } : { kind: "failed" },
          );
        },
        (err: unknown) => {
          if (!current) return;
          setSettled(attempt);
          const missing = isDefiniteRefusal(err) && err.problem.status === 404;
          setState({ kind: missing ? "missing" : "failed" });
        },
      );
    return () => {
      current = false;
    };
  }, [client, publicId, attempt]);
  // The button that was pressed is gone while the read is repeated, so when it settles the focus
  // goes to the answer: the receipt's heading, or the alert (WCAG 2.4.3, review S1).
  // It hangs on the answer itself, not on a flag the click sets: a flag could be used up by the
  // effect of a draw that came before the click, and a failure after a failure never changed
  // `state.kind`.
  useEffect(() => {
    if (settled === 0) return;
    const target = document.querySelector(state.kind === "ready" ? "main h1" : '[role="alert"]');
    if (!(target instanceof HTMLElement)) return;
    if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
    target.focus();
    // `state` is set in the same answer as `settled`, so the draw this runs after shows it.
  }, [settled]);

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
        <p>
          <button
            type="button"
            onClick={() => {
              setAttempt((n) => n + 1);
            }}
          >
            Try again
          </button>
        </p>
      </PublicReceiptFrame>
    );
  const { receipt } = state;
  const passed = receipt.verification.checks;
  const signature = unsignedNote(receipt);
  const provider = providerOf(receipt);
  const closedAt = closedAtOf(receipt);
  const undoneAt = undoneAtOf(receipt);
  const signed = Array.isArray(receipt.signatures) && receipt.signatures.length > 0;
  const limit = connectorLimit(receipt, signatureCheck !== undefined && passedFor === receipt);
  return (
    <main>
      {/* R7-12d (C12 8135942890): what the page is comes first; what to download, and the
          owner's badge code, come last under "Check it yourself". */}
      <h1>Levyrail receipt</h1>
      {/* C5 walk 15, W15-5 and W15-6; words: C9 8037728945. */}
      <p className="public-receipt-lead">
        A record of one action an AI agent took: who allowed it, what happened, and how it was
        checked.
      </p>
      {/* R4-4 (ADR-020 A6 item 4): above the verified line, which stays: it is still true of
          what was done. Unsigned, so it names only the date of the verified undo. */}
      {undoneAt !== null && (
        <p className="public-receipt-undone">
          Undone on <UtcDate at={undoneAt} />; Levyrail verified the undo. This receipt shows what
          was done and checked before it.
        </p>
      )}
      <VerifiedBadge checks={passed} />

      <dl>
        <dt>Action</dt>
        <dd>{receipt.action_id}</dd>
        <dt>Type</dt>
        <dd>
          <code>{receipt.type}</code>
        </dd>
        {provider !== null && (
          <>
            <dt>Provider</dt>
            <dd>{provider}</dd>
          </>
        )}
        {closedAt !== null && (
          <>
            <dt>Finished</dt>
            <dd>
              <UtcTime at={closedAt} />
            </dd>
          </>
        )}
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
      {signatureCheck !== undefined && signed && (
        <ReceiptSignature
          client={client}
          receipt={receipt}
          check={signatureCheck}
          anchors={receipt.anchors}
          onPassed={(p) => {
            setPassedFor(p ? receipt : null);
          }}
        />
      )}
      <h2>Checks that passed</h2>
      <ul>
        {passed.map((c, i) => (
          <li key={i}>
            {c.check === "connector_read" ? (
              // A time that is not a real instant is shown as given, never as "NaN" (C7 nit).
              isInstant(c.checked_at) ? (
                <>
                  Read at the source, <UtcTime at={c.checked_at} />
                </>
              ) : (
                `Read at the source, ${c.checked_at}`
              )
            ) : isInstant(c.checked_at) ? (
              // One element holds the whole line, so it reads (and matches) as one sentence.
              <time dateTime={c.checked_at}>{checkLine(c.check, absoluteUtc(c.checked_at))}</time>
            ) : (
              checkLine(c.check, c.checked_at)
            )}
          </li>
        ))}
      </ul>
      {limit !== null && <p className="public-receipt-limit">{limit}</p>}
      <section aria-labelledby={yourselfId}>
        <h2 id={yourselfId}>Check it yourself</h2>
        <EvidencePackButton pack={pack} target={{ kind: "public", publicId }} />
        {/* Only when there is a signature to check (C7 8052412117); `host_private` says why not. */}
        {signed && (
          <p className="public-receipt-how">
            Anyone can check this receipt&apos;s signature with Levyrail&apos;s{" "}
            <a href={PUBLIC_KEYS_URL}>public keys</a>. <a href={STANDARD_URL}>How to check it</a>
          </p>
        )}
        <details className="public-receipt-badge">
          <summary>Show this badge on your site</summary>
          <BadgeCode publicId={publicId} copy={copy} />
        </details>
      </section>
    </main>
  );
}
