# LEV-012 A6.1 — the policy evaluator (`packages/actions-core`)

Spec and tests before code (hard rule 8). Sources: ADR-008 §2.2–§2.4 and §5 (tests 4 and 6),
`packages/contracts/src/api/policy.ts` (the document schema, owned by C3), ADR-006 §2.8 (the
snapshot). This slice is a **pure function**: no database, no clock of its own, no I/O. Wiring it
into propose (reading the active version, writing `policy_version` / `policy_decision`, the
`policy` event) is slice A6.2 and is not specified here.

## 1. Interface

```ts
// packages/actions-core/src/policy.ts
export type PolicyDecision = "ALLOW" | "DENY" | "REQUIRE_APPROVAL";
export type PolicyReason = "no_policy" | "rule" | "default" | "policy_unreadable";

export interface PolicyInput {
  readonly action_type: string; // snapshot.action_type
  readonly estimate: Estimate; // snapshot.estimate
  readonly target: ActionTarget | null; // snapshot.target (adapter output, never a request field)
  readonly now: Date; // the server clock at propose (the database clock in A6.2)
}

export interface PolicyResult {
  readonly decision: PolicyDecision;
  readonly reason: PolicyReason;
  /** Ids of every rule that matched, in document order. Empty unless reason is "rule". */
  readonly matched_rules: readonly string[];
}

/** `document` is the stored JSON of the active version, or `null` when the org has none. */
export function evaluatePolicy(document: unknown, input: PolicyInput): PolicyResult;
```

- The function never throws. Anything it cannot read is `DENY` / `policy_unreadable` (§4).
- It takes the snapshot's own fields, so the decision is about what the approver would see.
- The document is parsed with `PolicyDocument` of `@levyrail/contracts/api`: one schema for write
  and for evaluation. That needs the subpath export of issue #325 (one line in
  `packages/contracts/package.json`, C1's file); it ships with this slice's code PR.

## 2. Decision

1. `document === null` → `REQUIRE_APPROVAL`, reason `no_policy`, no matched rules.
2. The document does not parse, or `input` is not usable (§4) → `DENY`, `policy_unreadable`.
3. Every rule is evaluated (no short circuit; the receipt cites all matches). With the set M of
   matching rules: any `DENY` in M → `DENY`; else any `REQUIRE_APPROVAL` in M →
   `REQUIRE_APPROVAL`; else any `ALLOW` in M → `ALLOW`. Reason `rule`; `matched_rules` = ids of
   **all** of M in document order (not only the winning effect).
4. M empty → the document's `default`, reason `default`.

Rule order never changes the decision.

## 3. Matching a rule

A rule matches when every condition present in `when` matches (AND). No `when`, or an empty
`when`, matches every action. Each condition yields `match`, `no match` or `cannot evaluate`.
**`cannot evaluate` is read against the caller** (ADR-008 §2.3): it counts as `no match` for an
`ALLOW` rule and as `match` for a `DENY` or `REQUIRE_APPROVAL` rule.

### 3.1 `action_type`

A list; one entry matching is enough. An exact entry equals `input.action_type`. `<domain>.*`
matches when the part of `input.action_type` before its first `.` equals `<domain>` exactly
(`cms.*` matches `cms.publish`, not `cmsx.publish`). Always evaluable.

### 3.2 `estimated_cost`

- `input.estimate.state !== "known"`, or its currency differs from the condition's → cannot
  evaluate.
- Otherwise compare as `bigint` (never `number`, hard rule 1): match when
  `amount ≥ gte_micros` (if given) and `amount ≤ lte_micros` (if given). Both bounds inclusive.

### 3.3 `target`

- `input.target === null` → cannot evaluate.
- The condition matches when the target matches **any** entry of `hosts` **or any** entry of
  `url_prefixes` (the two lists together are one list of places; see §6, interpretation 1).
- **Host entry.** Compared with `input.target.host` lower-cased. Exact entry: equal. `*.suffix`:
  the host ends with `.suffix` and has at least one more label (`*.example.org` matches
  `a.example.org` and `a.b.example.org`, not `example.org`, not `badexample.org`).
- **URL prefix entry.** `input.target.url` is parsed with the WHATWG URL parser. If it does not
  parse, has a user name or password, or its scheme is not `http:` / `https:`, the whole target
  condition cannot be evaluated. Otherwise the entry matches when all of:
  - scheme equal;
  - host equal (lower case, as the parser gives it);
  - port equal, where an absent port means the scheme's default (80, 443) on both sides;
  - path: with `P` the entry's path without a trailing `/` (the root is the empty string) and
    `U` the URL's `pathname`, `U === P`, or `U` starts with `P + "/"`. Case-sensitive, compared
    as the parser gives it, with no percent-decoding. So `/v1` matches `/v1` and `/v1/x`, not
    `/v10` and not `/V1`.
  - If `U` contains `%2e`, `%2f` or `%5c` in any letter case, or a backslash, or an empty
    segment (`//`), the URL prefix entries cannot be evaluated for this target (the schema
    refuses the same forms in a prefix, so no prefix could be compared with them safely). The
    query and fragment of the URL play no part.
- Host entries are still evaluated when the URL entries cannot be; the condition is
  `match` if any entry matches, else `cannot evaluate` if any entry could not be evaluated,
  else `no match`.

### 3.4 `time_utc`

From `input.now` in UTC: day of week and minutes of the day `m` (seconds dropped). With
`from < to`: match when today is in `days` and `from ≤ m < to`. With `from > to` (the window
wraps midnight): match when today is in `days` and `m ≥ from`, or **yesterday** is in `days` and
`m < to` (the window belongs to the day it starts on). `to` is exclusive. Always evaluable; an
invalid `now` is §4.

## 4. Fail closed

`DENY`, reason `policy_unreadable`, no matched rules, when:

- the document is not `null` and `PolicyDocument.safeParse` fails (unknown schema name, unknown
  key, wrong type, over 100 rules, …);
- `input.now` is not a valid date, `input.action_type` is not a string matching the action-type
  pattern, or `input.estimate` is not one of the two estimate shapes;
- any exception inside the evaluation (caught at the top; the function still returns).

Never `ALLOW`, never another version, never `REQUIRE_APPROVAL` in these cases.

## 5. Tests (`packages/actions-core/test/policy.test.ts`, written before the code)

ADR-008 §5 tests 4 and 6. Pure tests; tenants do not exist at this level (A6.2 has the
two-tenant tests).

1. No document → `REQUIRE_APPROVAL` / `no_policy`.
2. Each condition alone, matching and not; all four combined; a rule without `when`.
3. Precedence in every order of three rules (6 permutations) and every pair: `DENY` >
   `REQUIRE_APPROVAL` > `ALLOW`; `matched_rules` lists all matches in document order.
4. No match → `default` (both values), reason `default`.
5. Against the caller, for each of: estimate `not_applicable`, other currency, `target: null`,
   unparseable URL, URL with user info — the `ALLOW` rule does not match (falls to default),
   the same condition on a `DENY` rule and on a `REQUIRE_APPROVAL` rule does match.
6. Cost bounds: equal to `lte`, one above; equal to `gte`, one below; amounts above 2^53 (bigint).
7. Hosts: exact, wildcard one and two labels deep, apex not matched, `badexample.org` not
   matched, upper-case host in the target.
8. URL prefixes: segment boundary (`/v1` vs `/v10`), trailing slash on either side, root prefix,
   default and explicit ports (`:443` equals none on https; `:8443` differs), scheme differs,
   case of path, query and fragment ignored, encoded dot/slash/backslash and `//` in the target
   → cannot evaluate (ALLOW falls through, DENY matches).
9. `hosts` and `url_prefixes` in one condition: either one matching is enough.
10. Time: `from` inclusive, `to` exclusive, day not listed, window across midnight on its start
    day and on the following day before `to`, seconds ignored, UTC regardless of the process
    time zone.
11. Unreadable: other schema name, unknown key, `default: "ALLOW"`, an `ALLOW` rule without
    `action_type`, 101 rules, a string, an array, `undefined` → `DENY` / `policy_unreadable`.
    Invalid `now`, malformed `action_type`, malformed estimate → the same. Nothing throws.
12. Property check over a fixed pseudo-random set: shuffling the rules never changes the
    decision.

## 6. Interpretations of the ADR (for C3 and C4 to confirm or correct)

The ADR leaves these open; the choices below are what this spec implements. None changes the
ADR's text. If one is wrong, say so on the PR of this file before the code PR.

1. **`hosts` and `url_prefixes` together are ORed.** ADR-008 §2.3 says "target (host or URL
   prefix)" and "a list inside a condition is ORed". A rule that needs both a host and a path
   writes only the URL prefix (which contains the host).
2. **`matched_rules` lists every matching rule,** not only those of the winning effect, so a
   receipt shows that an `ALLOW` rule matched but a `DENY` rule won.
3. **A wrapped time window belongs to the day it starts on** (§3.4), and `to` is exclusive.
4. **A target URL in a form the prefix schema refuses is "cannot evaluate"** for URL prefixes
   (§3.3), rather than normalised: nothing is decoded or repaired on either side.
5. **Port:** an absent port equals the scheme's default.
