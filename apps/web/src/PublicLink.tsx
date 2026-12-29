import { useEffect, useRef, useState } from "react";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
import type { PublicationApi } from "./publication.js";

type State =
  | { readonly kind: "idle" }
  | { readonly kind: "busy"; readonly asked: boolean; readonly before: State }
  | { readonly kind: "public"; readonly publicId: string }
  /** A withdrawal whose outcome is unknown: no "Public at", but Withdraw stays (hard rule 5). */
  | { readonly kind: "unsure" }
  | { readonly kind: "withdrawn" };

/** What a refusal or a lost answer means here; never a claim about the action's effect. */
function refusal(err: unknown, asked: boolean): string {
  if (isDefiniteRefusal(err)) {
    const { code, status } = err.problem;
    if (code === "not_publishable")
      return "This receipt cannot be made public: only a succeeded action verified with stored evidence, read from a public address, can be.";
    if (code === "sandbox_receipt_not_public")
      return "This receipt cannot be made public: the action was proposed with a sandbox key.";
    if (status === 404) return "Not found. The action does not exist or is not visible to you.";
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
 * The public link of a receipt (spec §6.6). The private receipt does not say whether the action is
 * public now, so the page never says it is not: "Make public" on an action that is already public
 * returns the link that stands (migration 0097) and so also shows it.
 */
export function PublicLink({ api, actionId }: { api: PublicationApi; actionId: string }) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  // A late answer for an earlier action (the page was reused) is dropped.
  useEffect(
    () => () => {
      latest.current++;
    },
    [actionId],
  );

  async function send(asked: boolean) {
    const mine = ++latest.current;
    const before = state.kind === "busy" ? state.before : state;
    setError(null);
    setState({ kind: "busy", asked, before });
    try {
      const p = await api.setPublication(actionId, asked);
      if (mine !== latest.current) return;
      setState(
        p.public_id === null ? { kind: "withdrawn" } : { kind: "public", publicId: p.public_id },
      );
    } catch (err) {
      if (mine !== latest.current) return;
      // A refused withdrawal changed nothing: the link that stood still stands. An unknown one
      // keeps Withdraw on offer and no longer says where the receipt is public.
      if (asked) setState({ kind: "idle" });
      else if (isDefiniteRefusal(err)) setState(before);
      else setState({ kind: "unsure" });
      setError(refusal(err, asked));
    }
  }

  const busy = state.kind === "busy";
  const path = state.kind === "public" ? `/r/${encodeURIComponent(state.publicId)}` : null;
  return (
    <section>
      <h2>Public link</h2>
      <p>
        A public link shows part of this receipt to anyone who has it. It never shows the ids of
        your workspace, people, agents or keys, nor any credential.
      </p>
      {/* What leaves the workspace, before the one tap that publishes it (R10-F12). */}
      <p className="public-link-shows">
        Anyone with the link sees what kind of action it was, the public host it ran on (when it has
        one), when it finished, and the checks that passed, with Levyrail&apos;s signature. Never
        its content, amounts, cost, policy or who approved it. It stays public until you withdraw
        it; a copy someone already saved stays as it is.
      </p>
      {/* R4-4 (ADR-020 A6 item 2): a later verified undo shows on the page, by its date only. */}
      <p className="public-link-undo">
        If this action is undone later and Levyrail verifies the undo, the page also shows the date
        of the undo, and nothing else about it.
      </p>
      {/* One live region, always present, so each change is announced. */}
      <p role="status">
        {busy && "Working…"}
        {path !== null && (
          <>
            Public at <a href={path}>{`${window.location.origin}${path}`}</a>
          </>
        )}
        {state.kind === "withdrawn" &&
          'The public link is withdrawn; it now answers "not found". Making the receipt public again gives a new link.'}
      </p>
      {error !== null && <p role="alert">{error}</p>}
      {state.kind === "public" || state.kind === "unsure" || (busy && !state.asked) ? (
        <button type="button" disabled={busy} onClick={() => void send(false)}>
          Withdraw the public link
        </button>
      ) : (
        <button type="button" disabled={busy} onClick={() => void send(true)}>
          Make public
        </button>
      )}
    </section>
  );
}
