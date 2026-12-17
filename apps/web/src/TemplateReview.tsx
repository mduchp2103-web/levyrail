import { useCallback, useEffect, useRef, useState } from "react";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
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
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  /** Reads the policy the comparison is made from; `notice` is said above the new comparison. */
  const read = useCallback(
    (notice?: string) => {
      setPhase({ kind: "reading" });
      policy.getPolicy().then(
        (current) => {
          if (alive.current) setPhase({ kind: "review", current, ...(notice ? { notice } : {}) });
        },
        () => {
          if (alive.current) setPhase({ kind: "read_failed" });
        },
      );
    },
    [policy],
  );
  useEffect(() => {
    read();
    preview.previewPolicy(rendered.document, 30).then(
      (p) => {
        if (alive.current) setDraft({ kind: "ready", preview: p });
      },
      (e: unknown) => {
        if (!alive.current) return;
        const words =
          e instanceof ApiProblem && isDefiniteRefusal(e)
            ? `The preview was refused: ${e.problem.title ?? e.problem.code} (${e.problem.status}).`
            : "The preview could not be read.";
        setDraft({ kind: "refused", words });
      },
    );
  }, [read, preview, rendered.document]);
  // Each step moves focus to what it says (AC-S9).
  useEffect(() => {
    said.current?.focus();
  }, [phase.kind]);

  const send = async (current: PolicyVersion) => {
    const ifVersion = current.version;
    setPhase({ kind: "sending", current });
    const hash = await documentHash(rendered.document);
    try {
      const done = await save.putPolicy(ifVersion, rendered.document);
      if (alive.current)
        setPhase({
          kind: "done",
          words: `Saved as version ${done.version}. It applies to new actions only; actions already decided keep their version.`,
        });
    } catch (e) {
      if (!alive.current) return;
      if (
        e instanceof ApiProblem &&
        e.problem.status === 409 &&
        e.problem.code === "policy_version_conflict"
      ) {
        read("The policy changed since you opened this. Nothing was saved.");
        return;
      }
      if (isDefiniteRefusal(e)) {
        setPhase({ kind: "done", words: refusalWords(e) });
        return;
      }
      // Unknown outcome: never resent; the policy read back decides (ADR-026 §2.5).
      policy.getPolicy().then(
        (back) => {
          if (!alive.current) return;
          if (isThisSave(back, ifVersion, hash) && back.version !== null)
            setPhase({
              kind: "done",
              words: `Saved as version ${back.version}. It applies to new actions only; actions already decided keep their version.`,
            });
          else
            setPhase({
              kind: "review",
              current: back,
              notice: "Not saved, or another change came after. The current policy is shown below.",
            });
        },
        () => {
          if (alive.current)
            setPhase({
              kind: "done",
              words:
                "It is not known whether this was saved. Open the policy page to see the current version before you try again.",
            });
        },
      );
    }
  };

  if (phase.kind === "reading") return <p role="status">Reading the current policy…</p>;
  if (phase.kind === "read_failed")
    return (
      <p role="alert" ref={said as React.RefObject<HTMLParagraphElement>} tabIndex={-1}>
        The current policy could not be read, so nothing can be compared or saved.
      </p>
    );
  if (phase.kind === "done")
    return (
      <p role="status" ref={said as React.RefObject<HTMLParagraphElement>} tabIndex={-1}>
        {phase.words}
      </p>
    );

  const { current } = phase;
  const away = rulesThatGoAway(current, rendered.document);
  return (
    <section aria-labelledby="template-review">
      <h2 id="template-review" ref={said as React.RefObject<HTMLHeadingElement>} tabIndex={-1}>
        Review: {rendered.template.title}
      </h2>
      {phase.kind === "review" && phase.notice !== undefined && <p role="alert">{phase.notice}</p>}
      <h3>The new policy</h3>
      <TextOf text={describe(rendered.document)} />
      {rendered.template.id === "wordpress-ask-first.v1" && (
        <p>Every other kind of action is denied.</p>
      )}
      <h3>{current.version === null ? "Now" : `Now: version ${current.version}`}</h3>
      {current.version === null ? (
        <p>No policy yet: every action waits for a person.</p>
      ) : (
        <TextOf text={describe(current.document)} />
      )}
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
      {draft.kind === "loading" && <p role="status">Reading the preview…</p>}
      {draft.kind === "refused" && <p>{draft.words}</p>}
      {draft.kind === "ready" && (
        <>
          <ul>
            {draft.preview.totals.map((t, i) => (
              <li key={i}>
                {t.count} decided {t.then} then, {t.draft} under the new policy
              </li>
            ))}
          </ul>
          <p>Change in actions that wait for a person: {draft.preview.require_approval_net}</p>
        </>
      )}
      <p>A new version applies to new actions only; actions already decided keep their version.</p>
      <button type="button" disabled={phase.kind === "sending"} onClick={() => void send(current)}>
        {phase.kind === "sending" ? "Saving…" : `Save as the new policy`}
      </button>
      <button type="button" disabled={phase.kind === "sending"} onClick={onBack}>
        Change the template
      </button>
    </section>
  );
}
