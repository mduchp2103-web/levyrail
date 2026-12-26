import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
import { Button } from "./ui/Button.js";
import { Icon } from "./ui/Icon.js";
import {
  publicVerificationPath,
  type VerificationPublicationApi,
} from "./verification-publication.js";

type Settled =
  | { readonly kind: "idle" }
  | { readonly kind: "public"; readonly publicId: string }
  /** A withdrawal whose outcome is unknown: no link, but Withdraw stays (hard rule 5). */
  | { readonly kind: "unsure" }
  | { readonly kind: "withdrawn" };

type State =
  | Settled
  | { readonly kind: "confirm"; readonly asked: boolean; readonly before: Settled }
  | { readonly kind: "busy"; readonly asked: boolean; readonly before: Settled };

/** ADR-032 §3.6a: said before the person confirms (C8 writes it, C9 reads the words). */
export const PUBLISH_CONFIRM =
  "Anyone with the link can see this check. A short page or post id, or a short id of your own sent with the check, can be worked out from what the page shows. Another organisation's public check of the same object can be matched to this one, and an earlier check of yours on the same object may show.";
export const WITHDRAW_CONFIRM =
  "Withdraw the public link? The page stops working at once. Copies someone already saved stay as they are.";

export type Copy = (text: string) => Promise<void>;
const writeToClipboard: Copy = (text) => navigator.clipboard.writeText(text);

/** What a refusal or a lost answer means here; never a claim about the verification itself. */
function refusal(err: unknown, asked: boolean): string {
  if (isDefiniteRefusal(err)) {
    const { code, status } = err.problem;
    if (status === 409 && asked)
      return "This check cannot be made public: only a finished check that was verified and is signed can be.";
    if (code === "insufficient_role")
      return "Your role in this workspace cannot change the public link.";
    if (status === 404)
      return "Not found. The verification does not exist or is not visible to you.";
    if (code === "rate_limited") return "Too many requests for now. Try again later.";
    return `The public link was not changed (${code}).`;
  }
  // No answer, or one that cannot be read: the change may have been made (hard rule 5).
  const unread = err instanceof ApiProblem && err.problem.code === "invalid_response";
  return `${unread ? "The answer could not be read" : "No usable answer arrived"}, so it is not known whether the link changed. ${
    asked
      ? "Making it public again shows the link if it is public."
      : "Withdrawing again is safe if it was already withdrawn."
  }`;
}

/**
 * The public link of a verification that passed and is signed, on its owner's page `/v/<id>`. As
 * the receipt's PublicLink: the private record does not say whether it is public now, so the state
 * shown comes only from this page's own answers, and the page never says it is not public. Each
 * change asks first, inline; one press sends one request.
 */
export function VerificationPublicLink({
  api,
  verificationId,
  copy = writeToClipboard,
}: {
  api: VerificationPublicationApi;
  verificationId: string;
  copy?: Copy;
}) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const latest = useRef(0);
  const inFlight = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  /** Where focus goes after the next render: the safe choice of a confirm, or the main button. */
  const focusNext = useRef<"safe" | "trigger" | null>(null);
  // A late answer for an earlier verification (the page was reused) is dropped.
  useEffect(
    () => () => {
      latest.current++;
      inFlight.current = false;
    },
    [verificationId],
  );
  useLayoutEffect(() => {
    const target = focusNext.current;
    if (target === null) return;
    const el = box.current?.querySelector<HTMLButtonElement>(`[data-focus="${target}"]`);
    if (el) {
      el.focus();
      focusNext.current = null;
    }
  });

  const settled: Settled = state.kind === "confirm" || state.kind === "busy" ? state.before : state;

  function ask(asked: boolean) {
    setError(null);
    focusNext.current = "safe";
    setState({ kind: "confirm", asked, before: settled });
  }

  function cancel() {
    focusNext.current = "trigger";
    setState(settled);
  }

  async function send(asked: boolean) {
    if (inFlight.current) return;
    inFlight.current = true;
    const mine = ++latest.current;
    const before = settled;
    setError(null);
    setCopied(null);
    setState({ kind: "busy", asked, before });
    try {
      const p = await api.setVerificationPublication(verificationId, asked);
      if (mine !== latest.current) return;
      focusNext.current = "trigger";
      setState(
        p.public_id === null ? { kind: "withdrawn" } : { kind: "public", publicId: p.public_id },
      );
    } catch (err) {
      if (mine !== latest.current) return;
      focusNext.current = "trigger";
      // A refusal changed nothing: what stood still stands. An unknown publish shows no link; an
      // unknown withdrawal keeps Withdraw on offer and no longer shows the link.
      if (isDefiniteRefusal(err)) setState(before);
      else setState(asked ? { kind: "idle" } : { kind: "unsure" });
      setError(refusal(err, asked));
    } finally {
      if (mine === latest.current) inFlight.current = false;
    }
  }

  function copyLink(url: string) {
    // Cleared first: a second "Copied." is a change a screen reader announces.
    setCopied(null);
    Promise.resolve()
      .then(() => copy(url))
      .then(
        () => {
          setCopied("yes");
        },
        () => {
          setCopied("no");
        },
      );
  }

  const busy = state.kind === "busy";
  const pending = state.kind === "confirm" || state.kind === "busy" ? state : null;
  // The link stays in view while a withdrawal is being confirmed, and goes while it is sent.
  const path = !busy && settled.kind === "public" ? publicVerificationPath(settled.publicId) : null;
  const url = path === null ? null : `${window.location.origin}${path}`;
  const canWithdraw = settled.kind === "public" || settled.kind === "unsure";
  return (
    <section aria-label="Public link" className="lr-card receipt-card verification-public">
      <h2>Public link</h2>
      {/* One live region, always present, so each change is announced. */}
      <p role="status" className="verification-public-status">
        {busy && (pending?.asked === true ? "Making it public…" : "Withdrawing…")}
        {path !== null && url !== null && (
          <>
            Public at{" "}
            <a className="verification-public-url" href={path}>
              {url}
            </a>
          </>
        )}
        {state.kind === "withdrawn" &&
          'The public link is withdrawn; it now answers "not found". Making it public again gives a new link.'}
      </p>
      <div ref={box}>
        {url !== null && (
          <p>
            <Button
              size="sm"
              icon={<Icon name="copy" />}
              aria-label="Copy the public link"
              onClick={() => {
                copyLink(url);
              }}
            >
              Copy
            </Button>{" "}
            <span aria-live="polite">
              {copied === "yes"
                ? "Copied."
                : copied === "no"
                  ? "Could not copy: select the link and copy it."
                  : ""}
            </span>
          </p>
        )}
        {pending !== null ? (
          <div role="group" aria-label={pending.asked ? "Make public?" : "Withdraw?"}>
            <p>{pending.asked ? PUBLISH_CONFIRM : WITHDRAW_CONFIRM}</p>
            <Button
              variant={pending.asked ? "secondary" : "danger"}
              icon={<Icon name={pending.asked ? "check" : "x"} />}
              loading={busy}
              onClick={() => void send(pending.asked)}
            >
              {pending.asked ? "Make public" : "Withdraw"}
            </Button>{" "}
            <Button data-focus="safe" disabled={busy} onClick={cancel}>
              {pending.asked ? "Keep it private" : "Keep it public"}
            </Button>
          </div>
        ) : canWithdraw ? (
          <Button
            data-focus="trigger"
            icon={<Icon name="x" />}
            onClick={() => {
              ask(false);
            }}
          >
            Withdraw the public link
          </Button>
        ) : (
          <Button
            data-focus="trigger"
            // Lucide's link drawing is already the "connectors" icon; one drawing, one name.
            icon={<Icon name="connectors" />}
            onClick={() => {
              ask(true);
            }}
          >
            Make a public link
          </Button>
        )}
      </div>
      {/* Under the buttons, so a refusal moves nothing above them (C12). */}
      {error !== null && <p role="alert">{error}</p>}
    </section>
  );
}
