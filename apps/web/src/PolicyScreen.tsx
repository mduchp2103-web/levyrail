import { useCallback, useEffect, useRef, useState } from "react";
import { formatMicros } from "./money.js";
import type { PolicyApi, PolicyRule, PolicyVersion } from "./policy.js";

type Loaded =
  | { readonly kind: "loading" | "failed" }
  | { readonly kind: "ready"; readonly value: PolicyVersion };

/**
 * The active policy, read only (docs/lev-005/screen-policy.md). Every sentence is one the API (or
 * the spec) gives. A read that fails says only that: a generic 500 can be an outage as well as an
 * unreadable stored version, so the screen never claims what decides while it cannot read.
 */
const clock = () => new Date();

export function PolicyScreen({ api, now = clock }: { api: PolicyApi; now?: () => Date }) {
  const [state, setState] = useState<Loaded>({ kind: "loading" });
  const [readAt, setReadAt] = useState<string | null>(null);
  const latest = useRef(0);
  const read = useCallback(() => {
    const mine = ++latest.current;
    setState({ kind: "loading" });
    api.getPolicy().then(
      (value) => {
        if (mine !== latest.current) return;
        setReadAt(now().toISOString());
        setState({ kind: "ready", value });
      },
      () => {
        if (mine === latest.current) setState({ kind: "failed" });
      },
    );
  }, [api, now]);
  useEffect(() => {
    read();
    return () => {
      latest.current++; // an answer that arrives after unmount is dropped
    };
  }, [read]);

  return (
    <section>
      <h1>Policy</h1>
      {state.kind === "loading" && <p role="status">Loading the policy…</p>}
      {state.kind === "failed" && (
        <p role="alert">
          Could not read the policy.{" "}
          <button type="button" onClick={read}>
            Try again
          </button>
        </p>
      )}
      {state.kind === "ready" && <Version policy={state.value} readAt={readAt} />}
    </section>
  );
}

function Version({ policy, readAt }: { policy: PolicyVersion; readAt: string | null }) {
  if (policy.version === null) {
    return <p>No policy has been published. Every action needs a person's approval.</p>;
  }
  const { document } = policy;
  return (
    <>
      <p>
        Version {policy.version}, published {policy.created_at} (UTC). Hash{" "}
        <code>{policy.document_hash}</code>.{" "}
        {readAt !== null && `Read at ${readAt} (UTC): this is the answer as of that read.`}
      </p>
      <p>
        A policy is read when an action is proposed. A new version never changes the decision of an
        action already proposed.
      </p>
      <p>When no rule matches: {document.default}</p>
      <p>
        When several rules match, the most restrictive effect wins (DENY over REQUIRE_APPROVAL over
        ALLOW), whatever the order. A condition that cannot be checked (no estimate, another
        currency, no target) never makes an ALLOW rule match and always makes a DENY or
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
