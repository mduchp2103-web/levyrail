import { type SyntheticEvent, useLayoutEffect, useRef, useState } from "react";
import { NOTE_MAX, type Resolution, checkNote } from "./resolution.js";

export interface Draft {
  readonly resolution: Resolution | "";
  readonly note: string;
}
export const EMPTY_DRAFT: Draft = { resolution: "", note: "" };

const CHOICES: readonly (readonly [Resolution, string])[] = [
  [
    "confirmed_not_written",
    "I checked: it did NOT happen (the action failed, nothing was written)",
  ],
  ["confirmed_executed", "I checked: it DID happen (the action succeeded)"],
];

/**
 * Settle an action whose outcome Levyrail does not know (api-spec §4.7, ADR-007 §2.4). It is the
 * person's word and is recorded as such: the receipt will say `self_reported`, never "verified",
 * and the cost stays pending until an operator settles it. Two steps, like cancel: the second
 * names the choice again, so a stray click cannot record it. The draft lives in the parent, so a
 * refused or unconfirmed request does not cost the person their note.
 */
export function ResolveUnknown({
  draft,
  onDraft,
  onConfirm,
  busy = false,
}: {
  draft: Draft;
  onDraft: (draft: Draft) => void;
  onConfirm: (resolution: Resolution, note: string) => void;
  /** While the page sends a request, nothing here can be pressed or changed (R6-12c). */
  busy?: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  // "Go back" goes away with the question: the Review button that opened it takes the focus back.
  const reviewButton = useRef<HTMLButtonElement>(null);
  const back = useRef(false);
  useLayoutEffect(() => {
    if (!confirming && back.current) {
      back.current = false;
      reviewButton.current?.focus();
    }
  }, [confirming]);
  const checked = checkNote(draft.note);
  const ready = draft.resolution !== "" && checked.ok;

  function review(e: SyntheticEvent) {
    e.preventDefault();
    if (ready) setConfirming(true);
  }
  const chosen = CHOICES.find(([value]) => value === draft.resolution)?.[1];

  if (confirming && draft.resolution !== "" && checked.ok)
    return (
      <section role="alertdialog" aria-label="Confirm resolution" aria-describedby="resolve-q">
        <p id="resolve-q">
          Record this? {chosen}. This is your word: it is stored as self-reported, not verified, and
          it cannot be changed to the other answer afterwards. The cost stays pending.
        </p>
        <p>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              // Back to the form, disabled while the page sends: an answer refused or not
              // confirmed leaves the person's note in sight, ready to send again.
              setConfirming(false);
              onConfirm(draft.resolution as Resolution, checked.note);
            }}
          >
            Confirm: record it
          </button>{" "}
          <button
            type="button"
            disabled={busy}
            autoFocus // the safe default takes the focus the removed button had
            onClick={() => {
              back.current = true;
              setConfirming(false);
            }}
          >
            Go back
          </button>
        </p>
      </section>
    );

  return (
    <form aria-label="Settle the unknown outcome" onSubmit={review}>
      <h2>Settle the unknown outcome</h2>
      <p>
        Levyrail could not tell whether this action ran. Look at the other system yourself, then say
        what you found. Nothing here verifies it: your answer is kept as self-reported.
      </p>
      <fieldset disabled={busy}>
        <legend>What did you find?</legend>
        {CHOICES.map(([value, label]) => (
          <label key={value}>
            <input
              type="radio"
              name="resolution"
              value={value}
              checked={draft.resolution === value}
              onChange={() => {
                onDraft({ ...draft, resolution: value });
              }}
            />{" "}
            {label}
          </label>
        ))}
      </fieldset>
      <label>
        Note (what you checked, at most {NOTE_MAX} characters)
        <textarea
          value={draft.note}
          rows={4}
          disabled={busy}
          onChange={(e) => {
            onDraft({ ...draft, note: e.target.value });
          }}
        />
      </label>
      {draft.note !== "" && !checked.ok && <p role="alert">{checked.why}</p>}
      <button type="submit" ref={reviewButton} disabled={!ready || busy}>
        Review
      </button>
    </form>
  );
}
