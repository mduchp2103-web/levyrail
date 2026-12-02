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
export function PolicyScreen({ api }: { api: PolicyApi }) {
  const [state, setState] = useState<Loaded>({ kind: "loading" });
  const latest = useRef(0);
  const read = useCallback(() => {
    const mine = ++latest.current;
    setState({ kind: "loading" });
    api.getPolicy().then(
      (value) => {
        if (mine === latest.current) setState({ kind: "ready", value });
      },
      () => {
        if (mine === latest.current) setState({ kind: "failed" });
      },
    );
  }, [api]);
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
      {state.kind === "ready" && <Version policy={state.value} />}
    </section>
  );
}

function Version({ policy }: { policy: PolicyVersion }) {
  if (policy.version === null) {
    return <p>No policy has been published. Every action needs a person's approval.</p>;
  }
  const { document } = policy;
  return (
    <>
      <p>
        Version {policy.version}, published {policy.created_at} (UTC). Hash{" "}
        <code>{policy.document_hash}</code>.
      </p>
      <p>
        A policy is read when an action is proposed. A new version never changes the decision of an
        action already proposed.
      </p>
      <p>When no rule matches: {document.default}</p>
      <p>
        When several rules match, the most restrictive effect wins (DENY over REQUIRE_APPROVAL over
        ALLOW), whatever the order. Rules in the order of the document:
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
  ALLOW: "ALLOW: runs with no approval when it matches",
  REQUIRE_APPROVAL: "REQUIRE_APPROVAL: a person decides",
  DENY: "DENY: refused",
};

/** An amount as the API sent it (integer micro-units), exact; text that is not one stays as sent. */
function amount(micros: string, currency: string): string {
  const shown = formatMicros(micros);
  return shown === null ? `${micros} micro-units of ${currency}` : `${shown} ${currency}`;
}

function Rule({ rule }: { rule: PolicyRule }) {
  const when = rule.when ?? {};
  const cost = when.estimated_cost;
  const lines: string[] = [];
  if (when.action_type !== undefined) lines.push(`action type: ${when.action_type.join(", ")}`);
  if (cost?.lte_micros !== undefined)
    lines.push(`estimated cost at most ${amount(cost.lte_micros, cost.currency)}`);
  if (cost?.gte_micros !== undefined)
    lines.push(`estimated cost at least ${amount(cost.gte_micros, cost.currency)}`);
  if (when.target?.hosts !== undefined) lines.push(`host: ${when.target.hosts.join(", ")}`);
  if (when.target?.url_prefixes !== undefined)
    lines.push(`URL prefix: ${when.target.url_prefixes.join(", ")}`);
  if (when.time_utc !== undefined)
    lines.push(
      `UTC, on ${when.time_utc.days.join(", ")}, from ${when.time_utc.from} up to ${when.time_utc.to}`,
    );
  return (
    <>
      <strong>{rule.id}</strong> — {EFFECT[rule.effect]}
      {lines.length === 0 ? (
        <p>When: every action.</p>
      ) : (
        <ul>
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
    </>
  );
}
