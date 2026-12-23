import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { ApiProblem } from "./api.js";
import { refocus } from "./focus.js";
import type { PolicyApi } from "./policy.js";
import { EmptyState } from "./EmptyState.js";
import { SANDBOX } from "./SandboxNote.js";
import type {
  PolicyPreview as Preview,
  PolicyPreviewApi,
  PreviewPeriod,
} from "./policy-preview.js";
import { PolicyTabs } from "./PolicyTabs.js";
import { absoluteUtc } from "./ui/Time.js";
import "./policy-preview.css";

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
/** A strict UTC instant `absoluteUtc()` can write for people; anything else shows as given. */
const isInstant = (t: string) => INSTANT.test(t) && !Number.isNaN(Date.parse(t));

export { PREVIEW_PATH } from "./policy-preview.js";

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const DECISION: Readonly<Record<string, string>> = {
  ALLOW: "Allow",
  DENY: "Deny",
  REQUIRE_APPROVAL: "Needs approval",
  unreadable: "Unreadable",
};
const word = (decision: string) => DECISION[decision] ?? decision;

type Result =
  | { readonly kind: "none" | "running" }
  | { readonly kind: "done"; readonly preview: Preview; readonly period: PreviewPeriod };

/** The change in actions that would need a person, in words that cannot be read backwards. */
function changeSentence(change: number): string {
  if (change === 0) return "The number of actions that need approval would not change.";
  const n = Math.abs(change);
  return change > 0
    ? `${n} more ${n === 1 ? "action" : "actions"} would need approval under the draft than under the policy that decided them.`
    : `${n} fewer ${n === 1 ? "action" : "actions"} would need approval under the draft than under the policy that decided them.`;
}

/**
 * Try a draft policy on the past (F5 §2). It reads the org's own stored actions and shows, for each,
 * what was decided then and what the draft would decide. It never publishes; "Publish" stays on the
 * policy screen. One request per click; an answer that belongs to an earlier click, another period
 * or another session is dropped.
 */
export function PolicyPreview({
  api,
}: {
  api: PolicyPreviewApi & {
    /** Present: the screen offers to start from the policy now in force. */
    getPolicy?: PolicyApi["getPolicy"];
  };
}) {
  const [text, setText] = useState("");
  const [period, setPeriod] = useState<PreviewPeriod>(7);
  const [result, setResult] = useState<Result>({ kind: "none" });
  const [notice, setNotice] = useState<string | null>(null);
  // Keyboard focus (WCAG 2.4.3): the Run button is disabled while the preview runs, which drops
  // its focus. The answer, or what went wrong, takes it back, which also has it read out.
  const runButton = useRef<HTMLButtonElement>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const answerRef = useRef<HTMLParagraphElement>(null);
  const ran = useRef(false);
  useLayoutEffect(() => {
    if (result.kind === "running") ran.current = true;
    else if (ran.current) {
      ran.current = false;
      refocus(
        result.kind === "done" ? answerRef.current : (noticeRef.current ?? runButton.current),
      );
    }
  }, [result]);
  const [reading, setReading] = useState("");
  /** Counts the previews and what is on screen: an answer from an earlier one is dropped. */
  const latest = useRef(0);
  /** Counts the reads of the current policy: only a change to the text or the session drops one. */
  const readSeq = useRef(0);
  // A layout effect (#1337): it runs in the commit that puts the buttons on the page, so no press
  // can start a read before it; a passive effect could run after one and drop it as stale.
  useLayoutEffect(() => {
    latest.current++; // another api (a new session or tenant): nothing of the earlier one stays
    readSeq.current++;
    setResult({ kind: "none" });
    setNotice(null);
    setReading("");
    return () => {
      latest.current++; // an answer that arrives after unmount is dropped
      readSeq.current++;
    };
  }, [api]);

  /** A result belongs to the text and the period it was run with: any change removes it. */
  function dropResult() {
    latest.current++;
    setResult({ kind: "none" });
  }
  /** The text changed (typed, or a click that sends nothing): a read still on its way is stale. */
  function clear() {
    dropResult();
    readSeq.current++;
    setReading("");
  }

  /**
   * Start from the policy in force. The answer is dropped if the person typed, ran a preview, or
   * the session changed meanwhile (`clear()`, `run()` and the api effect advance `readSeq`), so
   * nothing typed is ever overwritten. A period change does not matter to the text, so it does not
   * drop the read. A result on screen stays until the text really is replaced.
   */
  async function useCurrent() {
    if (api.getPolicy === undefined) return;
    const mine = ++readSeq.current;
    setNotice(null);
    setReading("Reading the current policy…");
    try {
      const policy = await api.getPolicy();
      if (mine !== readSeq.current) return;
      if (policy.version === null) {
        setReading("");
        setNotice("No policy has been published yet, so there is nothing to copy.");
        return;
      }
      dropResult();
      setText(JSON.stringify(policy.document, null, 2));
      setReading(`Version ${String(policy.version)} is in the draft box.`);
    } catch {
      if (mine !== readSeq.current) return;
      setReading("");
      setNotice("The current policy could not be read.");
    }
  }

  async function run() {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      clear();
      setNotice("That is not valid JSON, so nothing was sent.");
      return;
    }
    if (!isObject(document)) {
      clear();
      setNotice("The draft must be a JSON object, so nothing was sent.");
      return;
    }
    readSeq.current++; // a read still on its way must not replace the text this preview used
    setReading("");
    const mine = ++latest.current;
    const asked = period;
    setNotice(null);
    setResult({ kind: "running" });
    try {
      const preview = await api.previewPolicy(document, asked);
      if (mine !== latest.current) return;
      setResult({ kind: "done", preview, period: asked });
    } catch (err) {
      if (mine !== latest.current) return;
      setResult({ kind: "none" });
      if (err instanceof ApiProblem) {
        const { code, detail } = err.problem;
        setNotice(
          code === "invalid_policy"
            ? `The draft was refused${detail === undefined ? "." : `: ${detail}`}`
            : code === "validation_error"
              ? "The draft must be a JSON object with the policy document."
              : code === "wrong_principal_kind"
                ? "This account may not run a preview."
                : code === "rate_limited"
                  ? "Too many previews for now. Try again later."
                  : `The preview could not be run (${code}).`,
        );
      } else {
        setNotice("The preview could not be run. Nothing was changed.");
      }
    }
  }

  return (
    <section aria-label="Policy preview">
      <h1>Policies</h1>
      <PolicyTabs />
      <h2>Preview a draft policy</h2>
      <p>
        A preview. It changes nothing and does not predict what agents will propose next. It decides
        your recent actions again under the draft; the actions, approvals and budget stay as they
        are. Each action is decided again as of the time it was created; a rule with a time window
        can differ by a few milliseconds at its edge.
      </p>
      <label className="policy-preview-draft">
        Draft policy (JSON, the same document you publish)
        <textarea
          value={text}
          rows={12}
          disabled={result.kind === "running"}
          onChange={(e) => {
            clear();
            setText(e.target.value);
          }}
        />
      </label>
      {api.getPolicy !== undefined && (
        <p>
          <button
            type="button"
            disabled={result.kind === "running"}
            onClick={() => void useCurrent()}
          >
            Use the current policy
          </button>
        </p>
      )}
      <label>
        Look back{" "}
        <select
          value={period}
          disabled={result.kind === "running"}
          onChange={(e) => {
            dropResult();
            setPeriod(e.target.value === "30" ? 30 : 7);
          }}
        >
          <option value="7">7 days</option>
          <option value="30">30 days</option>
        </select>
      </label>{" "}
      <button
        type="button"
        ref={runButton}
        disabled={text.trim() === "" || result.kind === "running"}
        onClick={() => void run()}
      >
        Run preview
      </button>
      {notice !== null && (
        <p role="alert" ref={noticeRef} tabIndex={-1}>
          {notice}
        </p>
      )}
      <p role="status">{result.kind === "running" ? "Running the preview…" : reading}</p>
      {result.kind === "done" && (
        <Answer preview={result.preview} period={result.period} focusRef={answerRef} />
      )}
    </section>
  );
}

function Answer({
  preview,
  period,
  focusRef,
}: {
  preview: Preview;
  period: PreviewPeriod;
  focusRef: RefObject<HTMLParagraphElement | null>;
}) {
  if (preview.data.length === 0) {
    return (
      <EmptyState>
        <p role="status" ref={focusRef} tabIndex={-1}>
          No actions in the last {period} days, so there is nothing to compare.
        </p>
      </EmptyState>
    );
  }
  return (
    <div role="region" aria-label={`Preview of the last ${period} days`}>
      <p role="status" ref={focusRef} tabIndex={-1}>
        Last {period} days: {preview.data.length} {preview.data.length === 1 ? "action" : "actions"}
        . {changeSentence(preview.require_approval_net)}
      </p>
      {preview.more && (
        <p>
          More actions exist in this period than the 500 shown, newest first; the counts are for the
          rows shown.
        </p>
      )}
      <table tabIndex={0} aria-label="Changes by decision">
        <thead>
          <tr>
            <th scope="col">Decided then</th>
            <th scope="col">Under the draft</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {preview.totals.map((t) => (
            <tr key={`${t.then}>${t.draft}`}>
              <td>{word(t.then)}</td>
              <td>{word(t.draft)}</td>
              <td>{t.count}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {preview.data.some((r) => r.sandbox) && (
        <p>
          Rows marked {SANDBOX} were proposed with a sandbox key. The draft policy is applied to
          them like any other action.
        </p>
      )}
      <table tabIndex={0} aria-label="Actions">
        <thead>
          <tr>
            <th scope="col">Time (UTC)</th>
            <th scope="col">Action type</th>
            <th scope="col">Decided then</th>
            <th scope="col">Under the draft</th>
            <th scope="col">Draft rules matched</th>
          </tr>
        </thead>
        <tbody>
          {preview.data.map((r) => (
            <tr key={r.action_id}>
              <td>
                {isInstant(r.created_at) ? (
                  <time dateTime={r.created_at}>{absoluteUtc(r.created_at)}</time>
                ) : (
                  r.created_at
                )}
              </td>
              <td>
                {r.type}
                {r.sandbox && ` · ${SANDBOX}`}
              </td>
              <td>{word(r.decision_then)}</td>
              <td>{word(r.decision_draft)}</td>
              <td>{r.matched_rule_ids.length === 0 ? "none" : r.matched_rule_ids.join(", ")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
