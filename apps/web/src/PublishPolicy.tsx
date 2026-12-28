import { buttonClass } from "./ui/Button.js";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import { refocus } from "./focus.js";
import "./policy-preview.css";
import type { PolicyPublishApi, PolicyVersion, PublishedPolicy } from "./policy.js";

type Phase =
  | { readonly kind: "edit" }
  | {
      readonly kind: "confirm" | "sending";
      readonly document: unknown;
      readonly rules: number;
      readonly allows: number;
    }
  | { readonly kind: "unknown" };

/** C9 8147610563: the versions only when the fresh read gave the one now active. */
function conflictWords(from: number | null, now: number | null | undefined): string {
  return from !== null && typeof now === "number" && now !== from
    ? `Not published: version ${String(now)} was published while you were editing. Your draft was made from version ${String(from)}. Look at what changed, in Preview, before you publish again.`
    : "Not published: someone else published a new version while you were editing. Reload it and look at what changed before you publish again.";
}

const label = (version: number | null) => (version === null ? "no policy" : `version ${version}`);

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** The count shown before sending; the server alone decides whether the document is valid. */
function count(document: unknown): { rules: number; allows: number } {
  const rules = isObject(document) && Array.isArray(document["rules"]) ? document["rules"] : [];
  return {
    rules: rules.length,
    allows: rules.filter((r) => isObject(r) && r["effect"] === "ALLOW").length,
  };
}

/**
 * Publish a policy version (docs/lev-005/screen-policy.md, PR 2). One request per click, never
 * resent: publishing is not idempotent, so after an answer that is not a clear refusal the form is
 * closed until the policy has been read again (hard rule 5, api-spec §1.8).
 */
export function PublishPolicy({
  api,
  read,
  onPublished,
  current,
}: {
  api: PolicyPublishApi;
  /** Reads the policy again: what it read when that answer is the one shown, else `null`. */
  read: () => Promise<PolicyVersion | null>;
  /** `null` when a new send starts: an earlier answer is not read as the new one. */
  onPublished: (published: PublishedPolicy | null) => void;
  /** The version the page shows now: a number, `null` for no policy, `undefined` while unread. */
  current?: number | null | undefined;
}) {
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "edit" });
  const [notice, setNotice] = useState<string | null>(null);
  // After an unknown outcome: the version shown when the send started, to compare with the read.
  const [sentFrom, setSentFrom] = useState<number | null>(null);
  const [afterUnknown, setAfterUnknown] = useState(false);
  const alive = useRef(true);
  /** Counts sessions: an answer that belongs to an earlier api (tenant switch) is dropped. */
  const epoch = useRef(0);
  // Keyboard focus (WCAG 2.4.3): each step replaces the button that was pressed, so what the step
  // says takes the focus. A publish that succeeded is said by the page above (PolicyScreen).
  const summary = useRef<HTMLParagraphElement>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const unknownRef = useRef<HTMLParagraphElement>(null);
  const readBack = useRef<HTMLParagraphElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const before = useRef<Phase["kind"]>("edit");
  const sending = useRef(false);
  const hintId = useId();
  // A draft that is not JSON stays in the edit step, so no step change moves the focus: the notice
  // takes it once it is drawn (C5 walk 9, W9-9: it was left on the button, below the screen).
  const [badJson, setBadJson] = useState(0);
  useLayoutEffect(() => {
    // The button that was pressed keeps the focus here, so `refocus` (only when lost) would not move it.
    if (badJson > 0) noticeRef.current?.focus();
  }, [badJson]);
  useLayoutEffect(() => {
    const from = before.current;
    before.current = phase.kind;
    if (from === phase.kind) return;
    if (phase.kind === "confirm") refocus(summary.current);
    else if (phase.kind === "unknown") refocus(unknownRef.current);
    else if (phase.kind === "edit" && from === "confirm") refocus(reviewButton.current);
    else if (phase.kind === "edit" && from === "sending") refocus(noticeRef.current);
    else if (phase.kind === "edit" && from === "unknown") refocus(readBack.current);
  }, [phase.kind]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // A new session or tenant: nothing typed for the earlier one stays. Not on the first mount:
  // the form may appear with the first answer of the page, and what is typed then is kept.
  const apiBefore = useRef(api);
  useEffect(() => {
    if (apiBefore.current === api) return;
    apiBefore.current = api;
    epoch.current++;
    sending.current = false; // an earlier session's request in flight never blocks this one
    setText("");
    setPhase({ kind: "edit" });
    setNotice(null);
    setAfterUnknown(false);
  }, [api]);

  function review() {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      setNotice("That is not valid JSON, so nothing was sent.");
      setBadJson((n) => n + 1);
      return;
    }
    setNotice(null);
    setPhase({ kind: "confirm", document, ...count(document) });
  }

  async function send(document: unknown) {
    if (phase.kind !== "confirm") return; // one request per confirmation
    // Two clicks in one tick both see "confirm" (no render between them): the ref is set at once,
    // so the second sends nothing (C5 walk 9; it published two versions).
    if (sending.current) return;
    if (current === undefined) return; // never send blind: what was there is unknown
    const mine = epoch.current;
    sending.current = true;
    setPhase({ ...phase, kind: "sending" });
    setSentFrom(current);
    setAfterUnknown(false);
    onPublished(null);
    try {
      await publishOnce(document, current, mine);
    } finally {
      sending.current = false;
    }
  }

  /** An answer that arrives after unmount or for an earlier session is dropped. */
  const stale = (mine: number) => !alive.current || mine !== epoch.current;

  async function publishOnce(document: unknown, from: number | null, mine: number) {
    try {
      // The version this page shows, so a version published elsewhere since is not replaced
      // unseen (R10-F3): the server refuses with policy_version_conflict.
      const published = await api.publishPolicy(document, from);
      if (!alive.current || mine !== epoch.current) return;
      setText("");
      setNotice(null);
      setPhase({ kind: "edit" });
      onPublished(published);
      await read();
    } catch (err) {
      if (!alive.current || mine !== epoch.current) return;
      if (!isDefiniteRefusal(err)) {
        setNotice(null);
        setPhase({ kind: "unknown" });
        return;
      }
      const { code, detail } = err.problem;
      if (code === "policy_version_conflict") {
        // Another version is active (R10-F3; words C9 8147610563): read it, then say which, and
        // never the bare code. The step stays "sending" until the read answers, so the alert is
        // drawn once and takes the focus.
        const back = await read();
        if (stale(mine)) return;
        setNotice(conflictWords(from, back?.version));
        setPhase({ kind: "edit" });
        return;
      }
      setNotice(
        code === "wrong_principal_kind" || code === "forbidden_scope"
          ? "This account may not publish a policy."
          : code === "invalid_policy"
            ? `Not published: the document was refused${detail === undefined ? "." : `: ${detail}`}`
            : `Not published (${code}).`,
      );
      setPhase({ kind: "edit" });
    }
  }

  if (phase.kind === "unknown") {
    return (
      <section aria-label="Publish a version" className="lr-card section-card">
        <h2 className="lr-card-title">Publish a new version</h2>
        <p role="alert" ref={unknownRef} tabIndex={-1}>
          It may or may not have been published. Read the policy again before sending anything.
        </p>
        <button
          type="button"
          onClick={() => {
            const mine = epoch.current;
            void read().then((ok) => {
              if (!ok || !alive.current || mine !== epoch.current) return;
              setAfterUnknown(true);
              setPhase({ kind: "edit" });
            });
          }}
        >
          Read the policy
        </button>
      </section>
    );
  }
  return (
    <section aria-label="Publish a version" className="lr-card section-card">
      <h2 className="lr-card-title">Publish a new version</h2>
      {/* Label above, the field across the width, as the draft of Preview (C5 walk 9, W9-6). */}
      <label className="policy-preview-draft">
        Policy document (JSON)
        <textarea
          aria-describedby={hintId}
          value={text}
          rows={12}
          disabled={phase.kind !== "edit"}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
      </label>
      {/* C5 walk 9, W9-3; words: C9 8031723750. */}
      <p id={hintId}>
        Start from the current policy: open Preview and choose{" "}
        <strong>Use the current policy</strong>. A document needs <code>schema</code>,{" "}
        <code>default</code> and <code>rules</code>.
      </p>
      {notice !== null && (
        <p role="alert" ref={noticeRef} tabIndex={-1}>
          {notice}
        </p>
      )}
      {current === undefined && (
        <p role="status">The policy has not been read, so a version cannot be published yet.</p>
      )}
      {afterUnknown && phase.kind === "edit" && current !== undefined && (
        <p role="status" ref={readBack} tabIndex={-1}>
          {current === sentFrom
            ? `The policy read back is still ${label(current)}: the publish may still land, so read again before sending the same document.`
            : `The policy read back is now ${label(current)}; it was ${label(sentFrom)} when you sent.`}
        </p>
      )}
      {phase.kind === "edit" ? (
        <button
          type="button"
          ref={reviewButton}
          className={buttonClass("primary")}
          disabled={text.trim() === "" || current === undefined}
          onClick={review}
        >
          Review before publishing
        </button>
      ) : (
        <>
          <p ref={summary} tabIndex={-1}>
            {phase.rules} {phase.rules === 1 ? "rule" : "rules"}, {phase.allows} of them allow
            without asking (ALLOW): no approval is needed for an action an ALLOW rule matches,
            unless a DENY or REQUIRE_APPROVAL rule also matches. A version is published once and
            never edited; a resend would make another version.
          </p>
          <button
            type="button"
            className={buttonClass("primary")}
            disabled={phase.kind === "sending" || current === undefined}
            onClick={() => void send(phase.document)}
          >
            Publish this version
          </button>{" "}
          <button
            type="button"
            className={buttonClass("secondary")}
            disabled={phase.kind === "sending"}
            onClick={() => {
              setPhase({ kind: "edit" });
            }}
          >
            Cancel
          </button>
        </>
      )}
    </section>
  );
}
