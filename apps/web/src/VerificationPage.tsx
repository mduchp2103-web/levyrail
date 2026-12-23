import { useCallback, useEffect, useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import { LoadFailed, Loading } from "./PageState.js";
import { Link } from "./router.js";
import { Time } from "./ui/Time.js";
import type { Verdict, Verification, VerificationApi } from "./verification.js";
import "./verification-page.css";

/** Each verdict in words (ADR-032 §3.3). Only `VERIFIED` is a pass; nothing else reads as one. */
const VERDICT: Readonly<Record<Verdict, { label: string; line: string }>> = {
  VERIFIED: {
    label: "Verified",
    line: "The object is there as expected, read at the source, and made or changed at or after the start time.",
  },
  MISMATCH: {
    label: "Mismatch",
    line: "The object is there but differs from what was claimed.",
  },
  NOT_FOUND: {
    label: "Not found",
    line: "The connected read-only account cannot see such an object. It may not exist, or it may not be shared with that account.",
  },
  PENDING: {
    label: "Pending",
    line: "Not decided yet at the source. Send a new verification later.",
  },
  UNVERIFIABLE: {
    label: "Cannot be verified",
    line: "Levyrail cannot say whether this happened. This is not a pass.",
  },
};

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly value: Verification }
  | { readonly kind: "not-found" }
  | { readonly kind: "failed" };

/**
 * The owner's page of one verification, `/v/<id>` (ADR-032 §3.6): private to the org, read from the
 * session. A verification Levyrail only read, never ran: the page says so in the ADR's words.
 */
export function VerificationPage({
  api,
  id,
  now = Date.now(),
}: {
  api: VerificationApi;
  id: string;
  now?: number;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const asked = useRef(0);
  const load = useCallback(() => {
    const n = ++asked.current;
    setState({ kind: "loading" });
    api.getVerification(id).then(
      (value) => {
        if (n === asked.current) setState({ kind: "ready", value });
      },
      (err: unknown) => {
        if (n !== asked.current) return;
        setState(
          isDefiniteRefusal(err) && err.problem.status === 404
            ? { kind: "not-found" }
            : { kind: "failed" },
        );
      },
    );
  }, [api, id]);
  useEffect(() => {
    load();
    return () => {
      asked.current++;
    };
  }, [load]);

  return (
    <>
      <h1>Verification</h1>
      {state.kind === "loading" && <Loading>Loading the verification…</Loading>}
      {state.kind === "not-found" && (
        <p>Not found. The verification does not exist or is not visible to you.</p>
      )}
      {state.kind === "failed" && (
        <LoadFailed onRetry={load}>Could not load the verification.</LoadFailed>
      )}
      {state.kind === "ready" && <Shown v={state.value} now={now} onAgain={load} />}
    </>
  );
}

function Shown({ v, now, onAgain }: { v: Verification; now: number; onAgain: () => void }) {
  const verdict = v.verdict === null ? null : VERDICT[v.verdict];
  const counts = Object.entries(v.counts);
  return (
    <>
      {verdict === null ? (
        <div className="verification-verdict" data-verdict="reading">
          <p>
            <strong>Reading the source.</strong> No verdict yet.
          </p>
          <button type="button" onClick={onAgain}>
            Check again
          </button>
        </div>
      ) : (
        <div className="verification-verdict" data-verdict={v.verdict}>
          <p>
            <strong>{verdict.label}.</strong> {verdict.line}
          </p>
          {v.verdict !== "VERIFIED" && v.code !== null && (
            <p>
              Code: <code>{v.code}</code>
              {v.failed !== null && v.failed !== v.code && (
                <>
                  ; first check that failed: <code>{v.failed}</code>
                </>
              )}
            </p>
          )}
          {v.hint !== undefined && <p>Send an earlier start time.</p>}
        </div>
      )}
      <dl className="verification-facts">
        <dt>Type</dt>
        <dd>
          <code>{v.type}</code>
        </dd>
        <dt>Provider</dt>
        <dd>{v.provider}</dd>
        {v.object_id !== null && (
          <>
            <dt>Object</dt>
            <dd>
              <code>{v.object_id}</code>
              {v.matched_by === "search" && " (found by a search)"}
            </dd>
          </>
        )}
        <dt>Start time</dt>
        <dd>
          <Time at={v.since} now={now} /> (given by the caller)
        </dd>
        <dt>Tier</dt>
        <dd>{v.tier === "lite" ? "Lite" : "Full"}</dd>
        <dt>Asked</dt>
        <dd>
          <Time at={v.created_at} now={now} />
        </dd>
        {v.decided_at !== null && (
          <>
            <dt>Decided</dt>
            <dd>
              <Time at={v.decided_at} now={now} />
            </dd>
          </>
        )}
        {counts.length > 0 && (
          <>
            <dt>Counts</dt>
            <dd>
              {counts.map(([k, n], i) => (
                <span key={k}>
                  {i > 0 && ", "}
                  <code>{k}</code>: {n}
                </span>
              ))}
            </dd>
          </>
        )}
        {v.signature !== null && (
          <>
            <dt>Signature</dt>
            <dd>
              {v.signature === "pending" ? (
                "Pending: the signer runs within seconds."
              ) : (
                <>
                  Signed, key <code>{v.signature.kid}</code>
                </>
              )}
            </dd>
          </>
        )}
        {v.duplicate_of !== null && (
          <>
            <dt>Same as</dt>
            <dd>
              <Link className="go" to={`/v/${v.duplicate_of}`}>
                {v.duplicate_of}
              </Link>
            </dd>
          </>
        )}
        {v.rechecks_of !== null && (
          <>
            <dt>Re-check of</dt>
            <dd>
              <Link className="go" to={`/v/${v.rechecks_of}`}>
                {v.rechecks_of}
              </Link>
            </dd>
          </>
        )}
      </dl>
      <p className="verification-who">Checked by Levyrail. Not run or approved by Levyrail.</p>
    </>
  );
}
