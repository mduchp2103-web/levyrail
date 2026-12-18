import { useCallback, useEffect, useRef, useState } from "react";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
import { Loading, LoadFailed } from "./PageState.js";
import { buttonClass } from "./ui/Button.js";
import { Card } from "./ui/Card.js";
import type { RenderedTemplate } from "./PolicyTemplates.js";
import type { PolicyApi, PolicyVersion } from "./policy.js";
import type { PolicyPreview, PolicyPreviewApi } from "./policy-preview.js";
import {
  type Describe,
  documentHash,
  isThisSave,
  type PolicyLine,
  type PolicySaveApi,
  type PolicyText,
  rulesThatGoAway,
} from "./policy-save.js";

/** A line of `describePolicy` parts: identifiers as code, the rest as text (ADR-025 §2.2). */
function Line({ line }: { line: PolicyLine }) {
  return (
    <>
      {line.map((p, i) =>
        p.kind === "code" ? <code key={i}>{p.value}</code> : <span key={i}>{p.value}</span>,
      )}
    </>
  );
}
function TextOf({ text }: { text: PolicyText }) {
  if (text.kind === "no_policy")
    return (
      <p>
        <Line line={text.line} />
      </p>
    );
  return (
    <>
      <p>
        <Line line={text.summary} />
      </p>
      <ul>
        {text.rules.map((r) => (
          <li key={r.id}>
            <Line line={r.sentence} />
            {r.notes.map((n, i) => (
              <p key={i}>
                <Line line={n} />
              </p>
            ))}
          </li>
        ))}
      </ul>
      <p>
        <Line line={text.default} />
      </p>
    </>
  );
}

type Preview =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly preview: PolicyPreview }
  | { readonly kind: "refused"; readonly words: string };

type Phase =
  | { readonly kind: "reading" }
  | { readonly kind: "read_failed" }
  | { readonly kind: "review"; readonly current: PolicyVersion; readonly notice?: string }
  | { readonly kind: "sending"; readonly current: PolicyVersion }
  | { readonly kind: "done"; readonly words: string };

const refusalWords = (e: ApiProblem) =>
  `Not saved: ${e.problem.title ?? e.problem.code} (${e.problem.status}).`;

type Total = PolicyPreview["totals"][number];
/** The decision words of the rules above, in the past for what happened and "would" for the draft. */
const THEN: Readonly<Record<Total["then"], string>> = {
  ALLOW: "allowed",
  DENY: "refused",
  REQUIRE_APPROVAL: "asked a person",
};
const WOULD: Readonly<Record<Total["draft"], string>> = {
  ALLOW: "would allow",
  DENY: "would refuse",
  REQUIRE_APPROVAL: "would ask a person",
  // The draft could not decide on what was stored for that action: said so, never guessed.
  unreadable: "could not be read",
};
/** "4 actions: allowed then, would ask a person under the new policy" (C12's V4 on #1541). */
export function totalLine(t: Total): string {
  const n = t.count === 1 ? "1 action" : `${String(t.count)} actions`;
  return `${n}: ${THEN[t.then]} then, ${WOULD[t.draft]} under the new policy`;
}

/**
 * The review and save of a policy template (ADR-026 §2.4–2.6, AC-S3 to AC-S9). Everything is shown
 * before the save can be pressed; the save sends the version the comparison was read from, once,
 * and is never resent. Not mounted until `PUT /v1/policy` and `describePolicy` are on main.
 */
export function TemplateReview({
  rendered,
  policy,
  save,
  preview,
  describe,
  onBack,
}: {
  rendered: RenderedTemplate;
  policy: PolicyApi;
  save: PolicySaveApi;
  preview: PolicyPreviewApi;
  describe: Describe;
  onBack: () => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: "reading" });
  const [draft, setDraft] = useState<Preview>({ kind: "loading" });
  const said = useRef<HTMLElement>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  /**
   * Counts the inputs this screen was made for (policy, preview, document) and unmounts: an answer
   * that belongs to an earlier one is dropped (as `PublishPolicy` does on a tenant switch).
   */
  const epoch = useRef(0);
  /**
   * True from the click until the PUT has settled, whatever the inputs do meanwhile: while it holds,
   * no second save can start (hard rule 5), even from a comparison read again under new inputs.
   */
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);

  /** Reads the policy the comparison is made from; `notice` is said above the new comparison. */
  const read = useCallback(
    (mine: number, notice?: string) => {
      setPhase({ kind: "reading" });
      policy.getPolicy().then(
        (current) => {
          if (mine === epoch.current)
            setPhase({ kind: "review", current, ...(notice ? { notice } : {}) });
        },
        () => {
          if (mine === epoch.current) setPhase({ kind: "read_failed" });
        },
      );
    },
    [policy],
  );
  useEffect(() => {
    const mine = ++epoch.current;
    setDraft({ kind: "loading" });
    read(mine);
    preview.previewPolicy(rendered.document, 30).then(
      (p) => {
        if (mine === epoch.current) setDraft({ kind: "ready", preview: p });
      },
      (e: unknown) => {
        if (mine !== epoch.current) return;
        const words =
          e instanceof ApiProblem && isDefiniteRefusal(e)
            ? `The preview was refused: ${e.problem.title ?? e.problem.code} (${e.problem.status}).`
            : "The preview could not be read.";
        setDraft({ kind: "refused", words });
      },
    );
    return () => {
      epoch.current++;
    };
  }, [read, preview, rendered.document]);
  // Each step moves focus to what it says (AC-S9); a notice above a new comparison first. Sending
  // keeps the focus where it is: the button stays, disabled.
  useEffect(() => {
    if (phase.kind === "sending") return;
    (noticeRef.current ?? said.current)?.focus();
    // The phase object, not its kind: sending → reading → review can land in one render.
  }, [phase]);

  const done = (mine: number, words: string) => {
    if (mine === epoch.current) setPhase({ kind: "done", words });
  };
  const saved = (version: number) =>
    `Saved as version ${version}. It applies to new actions only; actions already decided keep their version.`;

  const send = async (current: PolicyVersion) => {
    // Taken at the click, before any await: a second click finds it held.
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    const mine = epoch.current;
    const ifVersion = current.version;
    const document = rendered.document;
    let hash: string;
    try {
      hash = await documentHash(document);
    } catch {
      inFlight.current = false;
      setBusy(false);
      done(mine, "Not sent: this browser could not prepare the document. Nothing was saved.");
      return;
    }
    if (mine !== epoch.current) {
      inFlight.current = false;
      setBusy(false);
      return;
    }
    setPhase({ kind: "sending", current });
    try {
      const answer = await save.putPolicy(ifVersion, document);
      done(mine, saved(answer.version));
    } catch (e) {
      if (
        e instanceof ApiProblem &&
        e.problem.status === 409 &&
        e.problem.code === "policy_version_conflict"
      ) {
        if (mine === epoch.current)
          read(mine, "The policy changed since you opened this. Nothing was saved.");
        return;
      }
      if (isDefiniteRefusal(e)) {
        done(mine, refusalWords(e));
        return;
      }
      // Unknown outcome: never resent; the policy read back decides (ADR-026 §2.5).
      try {
        const back = await policy.getPolicy();
        if (mine !== epoch.current) return;
        if (isThisSave(back, ifVersion, hash) && back.version !== null)
          done(mine, saved(back.version));
        else
          setPhase({
            kind: "review",
            current: back,
            notice: "Not saved, or another change came after. The current policy is shown below.",
          });
      } catch {
        done(
          mine,
          "It is not known whether this was saved. Open the policy page to see the current version before you try again.",
        );
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  if (phase.kind === "reading") return <Loading>Reading the current policy…</Loading>;
  if (phase.kind === "read_failed")
    return (
      <>
        <div ref={said as React.RefObject<HTMLDivElement>} tabIndex={-1}>
          <LoadFailed
            onRetry={() => {
              read(epoch.current);
            }}
          >
            Could not read the current policy, so nothing can be compared or saved.
          </LoadFailed>
        </div>
        <button type="button" onClick={onBack}>
          Change the template
        </button>
      </>
    );
  if (phase.kind === "done")
    return (
      <>
        <p role="status" ref={said as React.RefObject<HTMLParagraphElement>} tabIndex={-1}>
          {phase.words}
        </p>
        <button type="button" onClick={onBack}>
          Back to the templates
        </button>
      </>
    );

  const { current } = phase;
  const away = rulesThatGoAway(current, rendered.document);
  return (
    <section aria-labelledby="template-review">
      <h2 id="template-review" ref={said as React.RefObject<HTMLHeadingElement>} tabIndex={-1}>
        Review: {rendered.template.title}
      </h2>
      {phase.kind === "review" && phase.notice !== undefined && (
        <p role="alert" ref={noticeRef} tabIndex={-1}>
          {phase.notice}
        </p>
      )}
      {/* Side by side from 960 px, so the change reads as a comparison (C12's N1 on #1541). */}
      <div className="template-compare">
        <Card title="The new policy" headingLevel={3}>
          <TextOf text={describe(rendered.document)} />
          {rendered.template.id === "wordpress-ask-first.v1" && (
            <p>Every other kind of action is denied.</p>
          )}
        </Card>
        <Card
          title={current.version === null ? "Now" : `Now: version ${current.version}`}
          headingLevel={3}
        >
          {current.version === null ? (
            <p>No policy yet: every action waits for a person.</p>
          ) : (
            <TextOf text={describe(current.document)} />
          )}
        </Card>
      </div>
      <h3>What goes away</h3>
      {away.length === 0 ? (
        <p>No rules go away.</p>
      ) : (
        <>
          <p>These rules of version {current.version} go away:</p>
          <ul>
            {away.map((id) => (
              <li key={id}>
                <code>{id}</code>
              </li>
            ))}
          </ul>
        </>
      )}
      <h3>The last 30 days under the new policy</h3>
      {draft.kind === "loading" && <Loading>Reading the preview…</Loading>}
      {draft.kind === "refused" && <p>{draft.words}</p>}
      {draft.kind === "ready" && (
        <>
          <ul>
            {draft.preview.totals.map((t, i) => (
              <li key={i}>{totalLine(t)}</li>
            ))}
          </ul>
          <p>Change in actions that wait for a person: {draft.preview.require_approval_net}</p>
        </>
      )}
      <p>A new version applies to new actions only; actions already decided keep their version.</p>
      {/* AC-S3: no save before the preview has answered, whatever it said. */}
      <div className="template-actions">
        <button
          type="button"
          className={buttonClass("primary")}
          disabled={busy || draft.kind === "loading"}
          onClick={() => void send(current)}
        >
          {busy ? "Saving…" : "Save as the new policy"}
        </button>
        <button type="button" className={buttonClass("secondary")} disabled={busy} onClick={onBack}>
          Change the template
        </button>
      </div>
    </section>
  );
}
