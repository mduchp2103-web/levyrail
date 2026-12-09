import { useEffect, useRef, useState } from "react";
import { ApiProblem } from "./api.js";
import { Link } from "./router.js";
import type {
  PolicyPreview as Preview,
  PolicyPreviewApi,
  PreviewPeriod,
} from "./policy-preview.js";

export const PREVIEW_PATH = "/policy/preview";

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

/** The net change in actions that would need a person, in words that cannot be read backwards. */
function changeSentence(change: number): string {
  if (change === 0) return "The number of actions that need approval would not change.";
  const n = Math.abs(change);
  return `${n} ${n === 1 ? "action" : "actions"} would need approval ${
    change > 0 ? "more" : "fewer"
  } under the draft than under the policy that decided them.`;
}

/**
 * Try a draft policy on the past (F5 §2). It reads the org's own stored actions and shows, for each,
 * what was decided then and what the draft would decide. It never publishes; "Publish" stays on the
 * policy screen. One request per click; an answer that belongs to an earlier click, another period
 * or another session is dropped.
 */
export function PolicyPreview({ api }: { api: PolicyPreviewApi }) {
  const [text, setText] = useState("");
  const [period, setPeriod] = useState<PreviewPeriod>(7);
  const [result, setResult] = useState<Result>({ kind: "none" });
  const [notice, setNotice] = useState<string | null>(null);
  const latest = useRef(0);
  useEffect(() => {
    latest.current++; // another api (a new session or tenant): nothing of the earlier one stays
    setResult({ kind: "none" });
    setNotice(null);
    return () => {
      latest.current++; // an answer that arrives after unmount is dropped
    };
  }, [api]);

  async function run() {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      setNotice("That is not valid JSON, so nothing was sent.");
      return;
    }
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
            : code === "wrong_principal_kind" || code === "forbidden_scope"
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
      <h1>Preview a draft policy</h1>
      <p>
        A preview. It changes nothing and does not predict what agents will propose next. It decides
        your recent actions again under the draft; the actions, approvals and budget stay as they
        are. <Link to="/policy">Back to the policy</Link>
      </p>
      <label>
        Draft policy document (JSON, the `document` of api-spec §4.5)
        <textarea
          value={text}
          rows={12}
          disabled={result.kind === "running"}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
      </label>
      <label>
        Look back{" "}
        <select
          value={period}
          disabled={result.kind === "running"}
          onChange={(e) => {
            setPeriod(e.target.value === "30" ? 30 : 7);
          }}
        >
          <option value="7">7 days</option>
          <option value="30">30 days</option>
        </select>
      </label>{" "}
      <button
        type="button"
        disabled={text.trim() === "" || result.kind === "running"}
        onClick={() => void run()}
      >
        Run preview
      </button>
      {notice !== null && <p role="alert">{notice}</p>}
      {result.kind === "running" && <p role="status">Running the preview…</p>}
      {result.kind === "done" && <Answer preview={result.preview} period={result.period} />}
    </section>
  );
}

function Answer({ preview, period }: { preview: Preview; period: PreviewPeriod }) {
  if (preview.data.length === 0) {
    return (
      <p role="status">No actions in the last {period} days, so there is nothing to compare.</p>
    );
  }
  return (
    <div role="region" aria-label={`Preview of the last ${period} days`}>
      <p role="status">
        Last {period} days: {preview.data.length} {preview.data.length === 1 ? "action" : "actions"}
        . {changeSentence(preview.require_approval_net)}
      </p>
      {preview.more && (
        <p>
          More actions exist in this period than the 500 shown, newest first; the counts are for the
          rows shown.
        </p>
      )}
      <table aria-label="Changes by decision">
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
      <table aria-label="Actions">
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
              <td>{r.created_at}</td>
              <td>{r.type}</td>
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
