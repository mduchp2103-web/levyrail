import { useEffect, useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import type { PolicyPublishApi, PublishedPolicy } from "./policy.js";

type Phase =
  | { readonly kind: "edit" }
  | {
      readonly kind: "confirm" | "sending";
      readonly document: unknown;
      readonly rules: number;
      readonly allows: number;
    }
  | { readonly kind: "unknown" };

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
}: {
  api: PolicyPublishApi;
  read: () => Promise<boolean>;
  onPublished: (published: PublishedPolicy) => void;
}) {
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "edit" });
  const [notice, setNotice] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function review() {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      setNotice("That is not valid JSON, so nothing was sent.");
      return;
    }
    setNotice(null);
    setPhase({ kind: "confirm", document, ...count(document) });
  }

  async function send(document: unknown) {
    if (phase.kind !== "confirm") return; // one request per confirmation
    setPhase({ ...phase, kind: "sending" });
    try {
      const published = await api.publishPolicy(document);
      if (!alive.current) return;
      setText("");
      setNotice(null);
      setPhase({ kind: "edit" });
      onPublished(published);
      await read();
    } catch (err) {
      if (!alive.current) return;
      if (!isDefiniteRefusal(err)) {
        setNotice(null);
        setPhase({ kind: "unknown" });
        return;
      }
      const { code, detail } = err.problem;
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
      <section aria-label="Publish a version">
        <h2>Publish a new version</h2>
        <p role="alert">
          It may or may not have been published. Read the policy again before sending anything.
        </p>
        <button
          type="button"
          onClick={() => {
            void read().then((ok) => {
              if (ok && alive.current) setPhase({ kind: "edit" });
            });
          }}
        >
          Read the policy
        </button>
      </section>
    );
  }
  return (
    <section aria-label="Publish a version">
      <h2>Publish a new version</h2>
      <label>
        Policy document (JSON, the `document` of api-spec §4.5)
        <textarea
          value={text}
          rows={12}
          disabled={phase.kind !== "edit"}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
      </label>
      {notice !== null && <p role="alert">{notice}</p>}
      {phase.kind === "edit" ? (
        <button type="button" disabled={text.trim() === ""} onClick={review}>
          Review before publishing
        </button>
      ) : (
        <>
          <p>
            {phase.rules} {phase.rules === 1 ? "rule" : "rules"}, {phase.allows} of them ALLOW: no
            approval is needed for an action an ALLOW rule matches, unless a DENY or
            REQUIRE_APPROVAL rule also matches. A version is published once and never edited; a
            resend would make another version.
          </p>
          <button
            type="button"
            disabled={phase.kind === "sending"}
            onClick={() => void send(phase.document)}
          >
            Publish this version
          </button>{" "}
          <button
            type="button"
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
