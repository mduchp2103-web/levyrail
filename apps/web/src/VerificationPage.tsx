import { useCallback, useEffect, useId, useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import { LoadFailed, Loading } from "./PageState.js";
import { Link } from "./router.js";
import { Icon, type IconName } from "./ui/Icon.js";
import { PageHeader } from "./ui/PageHeader.js";
import { Time } from "./ui/Time.js";
import type { Verdict, Verification, VerificationApi } from "./verification.js";
import { EvidencePackButton } from "./EvidencePackButton.js";
import type { PackApi } from "./evidence-pack.js";
import type { VerificationSignatureApi } from "./verification-check.js";
import { VerificationSignatureLine } from "./VerificationSignatureLine.js";
import type { VerificationPublicationApi } from "./verification-publication.js";
import { VerificationPublicLink } from "./VerificationPublicLink.js";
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

/** Only `VERIFIED` carries the pass mark; every verdict that is not a pass carries the alert. */
const MARK: Readonly<Record<Verdict, IconName | null>> = {
  VERIFIED: "verified",
  MISMATCH: "triangle-alert",
  NOT_FOUND: "triangle-alert",
  PENDING: null,
  UNVERIFIABLE: "triangle-alert",
};

/** What differed, for a `MISMATCH` (the closed list of §3.3). */
const DIFFERED: Readonly<Record<string, string>> = {
  title: "the title",
  status: "the status",
  text: "the text",
  properties: "the properties",
  wrong_parent: "the parent it is under",
  author: "the author",
  amount: "the amount",
  currency: "the currency",
};

/** Why, for the other verdicts' codes (§3.3); a code with no words yet is shown as it is. */
const WHY: Readonly<Record<string, string>> = {
  item_not_found: "the item was not found",
  page_not_found: "the page was not found",
  reported_not_in_channel: "the reported message is not in that channel",
  reported_not_in_payment: "the reported item is not in that payment",
  pending: "the provider still reports it as pending",
  not_published: "it is scheduled and not published yet",
  provider_unavailable: "the provider did not answer",
  object_older_than_token: "the object is older than the start time",
  same_second_as_token: "the object's time is in the same second as the start time",
  ambiguous: "more than one object matched",
  payload_gone: "what was claimed is no longer kept, so it was not compared",
  no_credential: "no connected account could read it",
  credential_can_write: "the connected account can write, and only a read-only account is used",
  scope_missing: "the connected account lacks the permission to read it",
  account_mismatch: "the object belongs to another account",
};

/** Counts the judges report, in words; a count with no words yet is shown as its key. */
const COUNTED: Readonly<Record<string, string>> = {
  properties_checked: "properties checked",
};

function Reason({ verdict, code }: { verdict: Verdict; code: string }) {
  const words = verdict === "MISMATCH" ? DIFFERED[code] : WHY[code];
  if (words === undefined)
    return (
      <p>
        Code: <code>{code}</code>
      </p>
    );
  return <p>{verdict === "MISMATCH" ? `What differed: ${words}.` : `Why: ${words}.`}</p>;
}

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly value: Verification }
  | { readonly kind: "not-found" }
  | { readonly kind: "failed" };

/**
 * The owner's page of one verification, `/v/<id>` (ADR-032 §3.6): private to the org, read from the
 * session. A verification Levyrail only read, never ran: the page says so in the ADR's words.
 */
/**
 * How long to wait before each quiet re-read while the signature is still pending, in ms. The
 * signer runs within seconds of the verdict (ADR-032 §3.6); after the last wait the page stops
 * and offers "Check again".
 */
export const SIGN_WAITS: readonly number[] = [2_000, 3_000, 5_000, 10_000, 20_000];

export function VerificationPage({
  api,
  id,
  now = Date.now(),
  signWaits = SIGN_WAITS,
  pack,
  signatureCheck,
  publication,
}: {
  api: VerificationApi;
  /** The evidence pack download (ADR-034 §4.1, planned): only when its build flag is on. */
  pack?: PackApi | undefined;
  /** The browser's check of the signature; none (no issuer in this build): no line. */
  signatureCheck?: VerificationSignatureApi | undefined;
  id: string;
  now?: number;
  signWaits?: readonly number[];
  /** The publication routes (App.tsx gives them); absent, as in a test, no public link is offered. */
  publication?: VerificationPublicationApi | undefined;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const asked = useRef(0);
  const [tries, setTries] = useState(0);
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
    setTries(0);
    load();
    return () => {
      asked.current++;
    };
  }, [load]);

  // While the signature is pending, read again quietly: no loading state, and a failed read
  // leaves the page as it is. A new read from "Check again" starts the waits over.
  const pending = state.kind === "ready" && state.value.signature === "pending";
  const wait = pending ? signWaits[tries] : undefined;
  useEffect(() => {
    if (wait === undefined) return;
    const n = asked.current;
    const timer = setTimeout(() => {
      api.getVerification(id).then(
        (value) => {
          if (n !== asked.current) return;
          setState({ kind: "ready", value });
          setTries((t) => t + 1);
        },
        () => {
          if (n === asked.current) setTries(signWaits.length);
        },
      );
    }, wait);
    return () => {
      clearTimeout(timer);
    };
  }, [wait, tries, api, id, signWaits.length]);
  // The pressed "Check again" goes away while the page reads; the body keeps the focus (C7 nit).
  const body = useRef<HTMLDivElement>(null);
  const again = useCallback(() => {
    body.current?.focus();
    setTries(0);
    load();
  }, [load]);

  return (
    <>
      <PageHeader
        title="Verification"
        description={
          state.kind === "ready"
            ? [state.value.type, state.value.object_id].filter((x) => x !== null).join(" · ")
            : undefined
        }
      />
      <div ref={body} tabIndex={-1} className="verification-body">
        {state.kind === "loading" && <Loading>Loading the verification…</Loading>}
        {state.kind === "not-found" && (
          <p>Not found. The verification does not exist or is not visible to you.</p>
        )}
        {state.kind === "failed" && (
          <LoadFailed onRetry={again}>Could not load the verification.</LoadFailed>
        )}
        {state.kind === "ready" && (
          <Shown
            v={state.value}
            now={now}
            onAgain={again}
            signing={wait !== undefined}
            check={signatureCheck}
            id={id}
            publication={publication}
            pack={pack}
          />
        )}
      </div>
    </>
  );
}

function Shown({
  v,
  now,
  onAgain,
  signing,
  check,
  id,
  publication,
  pack,
}: {
  v: Verification;
  now: number;
  onAgain: () => void;
  /** The page is still reading again by itself for the signature. */
  signing: boolean;
  check: VerificationSignatureApi | undefined;
  /** The id the owner asked for (`/v/<id>`): the JWS must be this record's (C13). */
  id: string;
  publication: VerificationPublicationApi | undefined;
  pack: PackApi | undefined;
}) {
  const yourselfId = useId();
  const verdict = v.verdict === null ? null : VERDICT[v.verdict];
  // Only a finished check that passed and is signed can be made public; nothing else offers it.
  const publishable =
    v.state === "done" &&
    v.verdict === "VERIFIED" &&
    v.signature !== null &&
    v.signature !== "pending";
  const counts = Object.entries(v.counts);
  // The browser's check of the signature, once finished: a warning changes the key's words.
  const [signatureWarning, setSignatureWarning] = useState(false);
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
            {v.verdict !== null && MARK[v.verdict] !== null && (
              <span className="verification-mark">
                <Icon name={MARK[v.verdict] ?? "verified"} />
              </span>
            )}
            <strong>{verdict.label}.</strong> {verdict.line}
          </p>
          {v.verdict !== null && v.verdict !== "VERIFIED" && v.code !== null && (
            <Reason verdict={v.verdict} code={v.code} />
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
                  {COUNTED[k] === undefined ? (
                    <>
                      <code>{k}</code>: {n}
                    </>
                  ) : (
                    `${n} ${COUNTED[k]}`
                  )}
                </span>
              ))}
            </dd>
          </>
        )}
        {v.signature !== null && (
          <>
            <dt>Signature</dt>
            <dd>
              {/* One region, mounted while the value changes, so "signed" is announced (C7 nit). */}
              <span role="status">
                {v.signature === "pending" ? (
                  signing ? (
                    "Not signed yet. This page checks again by itself."
                  ) : (
                    "Not signed yet."
                  )
                ) : (
                  <>
                    {/* F16-20: never "Signed" beside its own failed check. */}
                    {signatureWarning ? "Signature recorded" : "Signed"}, key{" "}
                    <code>{v.signature.kid}</code>
                  </>
                )}
              </span>
              {v.signature !== "pending" && check !== undefined && (
                <>
                  {" "}
                  <VerificationSignatureLine
                    check={check}
                    jws={v.signature.jws}
                    id={id}
                    shown={v}
                    onWarning={setSignatureWarning}
                  />
                </>
              )}
              {v.signature === "pending" && !signing && (
                <>
                  {" "}
                  <button type="button" onClick={onAgain}>
                    Check again
                  </button>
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
      {/* R7-12i (C12 8145280173): the order of /r since R7-12d, the pack after the facts, offered
          once there is a verdict to prove. */}
      {pack !== undefined && v.verdict !== null && (
        <section aria-labelledby={yourselfId}>
          <h2 id={yourselfId}>Check it yourself</h2>
          <EvidencePackButton pack={pack} target={{ kind: "verification", id }} />
        </section>
      )}
      {publication !== undefined && publishable && (
        <VerificationPublicLink
          key={v.verification_id}
          api={publication}
          verificationId={v.verification_id}
        />
      )}
    </>
  );
}
