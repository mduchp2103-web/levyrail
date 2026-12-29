import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { absoluteUtc } from "./ui/Time.js";
import { refocus } from "./focus.js";
import { formatMicros } from "./money.js";
import { PREVIEW_PATH } from "./PolicyPreview.js";
import { PolicyTabs } from "./PolicyTabs.js";
import { PublishPolicy } from "./PublishPolicy.js";
import { Link } from "./router.js";
import { EmptyState } from "./EmptyState.js";
import type {
  PolicyApi,
  PolicyPublishApi,
  PolicyRule,
  PolicyVersion,
  PublishedPolicy,
} from "./policy.js";
import { Loading, LoadFailed } from "./PageState.js";

type Loaded =
  | { readonly kind: "loading" | "failed" }
  | { readonly kind: "ready"; readonly value: PolicyVersion };

/**
 * The active policy, read only (docs/lev-005/screen-policy.md). Every sentence is one the API (or
 * the spec) gives. A read that fails says only that: a generic 500 can be an outage as well as an
 * unreadable stored version, so the screen never claims what decides while it cannot read.
 */
const clock = () => new Date();

/**
 * The engine's effect after plain words, so a person reads what happens first and the term the
 * document uses second (C5 walk 9, W9-7; C9 8031723750). An unknown effect shows as it is.
 */
const EFFECT_WORDS: Readonly<Record<string, string>> = {
  ALLOW: "allow without asking",
  DENY: "refuse",
  REQUIRE_APPROVAL: "ask a person",
};
export const effectWords = (effect: string): string =>
  Object.hasOwn(EFFECT_WORDS, effect) ? `${EFFECT_WORDS[effect] ?? effect} (${effect})` : effect;

export function PolicyScreen({
  api,
  publish,
  now = clock,
}: {
  api: PolicyApi;
  /** Absent: the screen is read-only. */
  publish?: PolicyPublishApi;
  now?: () => Date;
}) {
  const [state, setState] = useState<Loaded>({ kind: "loading" });
  const [readAt, setReadAt] = useState<string | null>(null);
  const [published, setPublished] = useState<PublishedPolicy | null>(null);
  // Until the first read has an answer, nothing is shown below it: what it brings would push it
  // down (layout shift). A later read keeps the page as it is.
  const [settled, setSettled] = useState(false);
  const latest = useRef(0);
  // The Publish button is gone once a version is published: the answer takes the focus.
  const publishedRef = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (published !== null) refocus(publishedRef.current);
  }, [published]);
  /** Resolves with the policy read when this read's answer is the one now shown, else `null`. */
  const read = useCallback((): Promise<PolicyVersion | null> => {
    const mine = ++latest.current;
    setState({ kind: "loading" });
    return api.getPolicy().then(
      (value) => {
        if (mine !== latest.current) return null;
        setReadAt(now().toISOString());
        setState({ kind: "ready", value });
        setSettled(true);
        return value;
      },
      () => {
        if (mine === latest.current) {
          setState({ kind: "failed" });
          setSettled(true);
        }
        return null;
      },
    );
  }, [api, now]);
  useEffect(() => {
    setPublished(null); // a new session or tenant: nothing of the earlier one stays
    setSettled(false);
    void read();
    return () => {
      latest.current++; // an answer that arrives after unmount is dropped
    };
  }, [read]);

  return (
    <section>
      <h1>Policies</h1>
      <PolicyTabs />
      {/* Web v3: the policy in force in one card of the kit (ops #5 8101556059). */}
      {/* Right after the tabs (policy-tabs.test), above its card. */}
      <h2>Policy in force</h2>
      <div className="lr-card">
        <div className="lr-card-body">
          {state.kind === "loading" && <Loading>Loading the policy…</Loading>}
          {state.kind === "failed" && (
            <LoadFailed onRetry={() => void read()}>Could not read the policy.</LoadFailed>
          )}
          {published !== null && (
            <Published
              published={published}
              held={state.kind === "ready" ? state.value : null}
              focusRef={publishedRef}
            />
          )}
          {state.kind === "ready" && <Version policy={state.value} readAt={readAt} />}
          {publish !== undefined && settled && (
            <p>
              <Link className="go" to={PREVIEW_PATH}>
                Preview a draft on your past actions
              </Link>
            </p>
          )}
        </div>
      </div>
      {publish !== undefined && settled && (
        <PublishPolicy
          api={publish}
          read={read}
          onPublished={setPublished}
          current={state.kind === "ready" ? state.value.version : undefined}
        />
      )}
    </section>
  );
}

function Version({ policy, readAt }: { policy: PolicyVersion; readAt: string | null }) {
  if (policy.version === null) {
    return (
      <EmptyState>
        <p>No policy has been published. Every action needs a person&apos;s approval.</p>
      </EmptyState>
    );
  }
  const { document } = policy;
  return (
    <>
      {document.rules.length === 0 && <NoRules fallback={document.default} />}
      <p>
        Version {policy.version}, published <UtcTime at={policy.created_at} />. Hash{" "}
        <code title={policy.document_hash}>{policy.document_hash.slice(0, 12)}…</code>.
        {readAt !== null && (
          <>
            {" "}
            Read at <UtcTime at={readAt} />: this is the answer as of that read.
          </>
        )}
      </p>
      <p>
        A policy is read when an action is proposed. A new version never changes the decision of an
        action already proposed.
      </p>
      <p>When no rule matches: {effectWords(document.default)}</p>
      {document.rules.length > 0 && (
        <>
          <p>
            When several rules match, the most restrictive effect wins (DENY over REQUIRE_APPROVAL
            over ALLOW), whatever the order. A condition that cannot be checked (no estimate,
            another currency, no target) never makes an ALLOW rule match and always makes a DENY or
            REQUIRE_APPROVAL rule match. Rules in the order of the document:
          </p>
          <ul>
            {document.rules.map((rule) => (
              <li key={rule.id} data-rule={rule.id}>
                <Rule rule={rule} />
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/**
 * A policy with no rules (a fresh workspace's is one: sign-up publishes `REQUIRE_APPROVAL` with
 * none) says in words what every action gets, and shows no empty list of rules. An effect this
 * page does not know is named as sent, never read as one it knows.
 */
const NO_RULES: Readonly<Record<string, readonly [string, string]>> = {
  REQUIRE_APPROVAL: [
    "Ask before every action.",
    "This policy has no rules, so every action needs a person's approval.",
  ],
  DENY: ["Refuse every action.", "This policy has no rules, so every action is refused."],
  ALLOW: [
    "Allow every action without asking.",
    "This policy has no rules, so no action waits for a person. Budgets and the kill switch still apply.",
  ],
};

function NoRules({ fallback }: { fallback: string }) {
  const words = Object.hasOwn(NO_RULES, fallback) ? NO_RULES[fallback] : undefined;
  if (words === undefined)
    return <p data-policy-summary="">This policy has no rules: every action gets {fallback}.</p>;
  return (
    <p data-policy-summary="">
      <strong>{words[0]}</strong> {words[1]}
    </p>
  );
}

const EFFECT: Record<PolicyRule["effect"], string> = {
  ALLOW:
    "ALLOW: no approval is needed when it matches, unless a DENY or REQUIRE_APPROVAL rule also matches",
  REQUIRE_APPROVAL: "REQUIRE_APPROVAL: a person decides",
  DENY: "DENY: refused",
};

/** An amount as the API sent it (integer micro-units), exact; text that is not one stays as sent. */
function amount(micros: string, currency: string): string {
  const shown = formatMicros(micros);
  return shown === null ? `${micros} micro-units of ${currency}` : `${shown} ${currency}`;
}

const KNOWN = new Set(["action_type", "estimated_cost", "target", "time_utc"]);

function Rule({ rule }: { rule: PolicyRule }) {
  const when = rule.when ?? {};
  const cost = when.estimated_cost;
  const lines: string[] = [];
  // A key this page does not know, at any level, is listed: never read as "no condition".
  const unknown = (found: string) => lines.push(`a condition this page cannot show: ${found}`);
  const extra = (inner: object, known: readonly string[], name: string) => {
    for (const key of Object.keys(inner)) if (!known.includes(key)) unknown(`${name}.${key}`);
  };
  if (when.action_type !== undefined) lines.push(`action type: ${when.action_type.join(", ")}`);
  if (cost !== undefined) {
    if (cost.lte_micros !== undefined)
      lines.push(`estimated cost at most ${amount(cost.lte_micros, cost.currency)}`);
    if (cost.gte_micros !== undefined)
      lines.push(`estimated cost at least ${amount(cost.gte_micros, cost.currency)}`);
    if (cost.lte_micros === undefined && cost.gte_micros === undefined) unknown("estimated_cost");
    extra(cost, ["currency", "lte_micros", "gte_micros"], "estimated_cost");
  }
  if (when.target !== undefined) {
    if (when.target.hosts !== undefined) lines.push(`host: ${when.target.hosts.join(", ")}`);
    if (when.target.url_prefixes !== undefined)
      lines.push(`URL prefix: ${when.target.url_prefixes.join(", ")}`);
    if (when.target.hosts === undefined && when.target.url_prefixes === undefined)
      unknown("target");
    extra(when.target, ["hosts", "url_prefixes"], "target");
  }
  if (when.time_utc !== undefined) {
    const { days, from, to } = when.time_utc;
    // `days` names the day the window starts; `to` is exclusive (api-spec §4.5).
    lines.push(
      `UTC, starting on ${days.join(", ")} at ${from}, until ${to}${to < from ? " the next day" : ""}`,
    );
    extra(when.time_utc, ["days", "from", "to"], "time_utc");
  }
  for (const key of Object.keys(when)) if (!KNOWN.has(key)) unknown(key);
  return (
    <>
      <strong>{rule.id}</strong> — {EFFECT[rule.effect]}
      {lines.length === 0 ? (
        <p>When: every action.</p>
      ) : (
        <ul>
          {lines.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
    </>
  );
}

/** What the publish answered next to what a read then returned: a difference is never hidden. */
function Published({
  published,
  held,
  focusRef,
}: {
  published: PublishedPolicy;
  held: PolicyVersion | null;
  focusRef: RefObject<HTMLParagraphElement | null>;
}) {
  return (
    <p role="status" ref={focusRef} tabIndex={-1}>
      Published: the server answered version {published.version} (hash{" "}
      <code>{published.document_hash}</code>).
      {held === null
        ? " The policy could not be read back yet."
        : held.version === published.version && held.document_hash === published.document_hash
          ? ""
          : ` The policy read back (${held.version === null ? "no policy" : `version ${held.version}, hash ${held.document_hash}`}) differs from the answer to the publish (version ${published.version}); what is shown below is what the server holds.`}
    </p>
  );
}

/** An instant for people ("2 Dec 2026, 09:30 UTC"), the exact one in `dateTime`. */
function UtcTime({ at }: { at: string }) {
  return <time dateTime={at}>{absoluteUtc(at)}</time>;
}
