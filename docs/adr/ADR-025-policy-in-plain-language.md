# ADR-025 — The policy in plain language

- Status: **Proposed** (wave 2, plain-language policy view)
- Date: 2026-12-16
- Ticket: wave 2 · hard rules 1, 2, 8 and 10
- Follows: ADR-008 (the versioned policy), the evaluator of `docs/lev-012/spec-policy-evaluator.md`
  and spec §4.5, which this view must never contradict.
- Changes: no API route, schema, table or receipt meaning. It is an ADR because it adds a meaning
  shown to people: sentences that claim to say what the policy does (rule 8).
- Owners of the code that follows:
  - C3: `describePolicy` in `packages/contracts/src/api/policy-text.ts`, its tests and the shared
    vectors.
  - C5: the dashboard view that renders its output.

## 1. Context

A policy is a JSON document (spec §4.5): rules with an effect and conditions on the action type,
the estimated cost, the target and a UTC time window. The evaluator reads it with exact rules that
a person does not see in the JSON:

- the most restrictive matching rule wins, whatever the order;
- a condition that cannot be evaluated is read against the caller;
- `*.example.com` does not match `example.com`;
- a URL prefix matches on a path-segment boundary, case-sensitively;
- a time window is in UTC, `to` is exclusive, and a window that wraps midnight belongs to the day
  it starts on.

A person who approves a policy should be able to read what it does without reading JSON. A wrong
sentence is worse than none: it would make a person trust a rule that does something else. An
`ALLOW` rule that reads narrower than it is lets actions through with no person.

## 2. Decision

### 2.1 A pure, deterministic function

`describePolicy(document: PolicyDocument): PolicyText` turns a parsed document into structured
text.

- It is pure and deterministic: the same document always gives the same output. No model, no
  network, no clock, no tenant data. A language model was rejected (§4): its output cannot be
  tested to say exactly what the evaluator does.
- It takes only a document that `PolicyDocument` parsed. Anything else is not described (§2.5).
- It lives in `packages/contracts`, beside the schema it reads, so the dashboard, the SDK and the
  MCP server use one implementation. No API route serves it in v1. A later field on
  `GET /v1/policy` would be an additive change with its own spec section.

### 2.2 What it says

The output is a list of **parts**, never one free string, so a client renders identifiers as code
and never as prose. It has:

1. **A summary line.** "When several rules match, the most restrictive wins: deny, then ask a
   person, then allow. The order of the rules does not matter."
2. **One sentence per rule, in document order,** each with its `id`, because receipts cite rules by
   id (spec §4.9).
   - The effect comes first: "Deny", "Ask a person before", "Allow without asking".
   - Then each condition the rule names, joined by "and". A rule with no `when` says "every action".
3. **The default line:** "Any action no rule matches: ask a person" (or "deny").

Each condition is said as the evaluator reads it:

| Condition                  | Said as                                                                                                                                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action_type` exact        | "actions of type `wordpress.publish_post`"                                                                                                                                                               |
| `action_type` `<domain>.*` | "any `wordpress` action" (the part before the first `.` must be exactly `wordpress`)                                                                                                                     |
| `hosts` exact              | "to `example.com`, on any port"                                                                                                                                                                          |
| `hosts` `*.suffix`         | "to any subdomain of `example.com`, not `example.com` itself"                                                                                                                                            |
| `url_prefixes`             | "to a URL under `https://api.example.com/v1`": the scheme, host and port must be equal, and the path must equal the prefix or continue it after a `/`. Paths are compared with upper and lower case kept |
| `estimated_cost`           | "with an estimated cost of at most 5.00 EUR", "at least …", or "from … to …"; both bounds inclusive                                                                                                      |
| `time_utc`                 | "on Mon, Tue from 22:00 to 06:00 UTC (until 06:00 the next day)"; `to` is exclusive                                                                                                                      |
| a list of several entries  | "one of: …"                                                                                                                                                                                              |
| `hosts` and `url_prefixes` | "to one of these places: …" (the two lists are one list)                                                                                                                                                 |

**Conditions that cannot be evaluated.** A rule with a cost or target condition also carries one
line, by its effect:

- on an `ALLOW` rule: "Not allowed this way when the cost estimate is missing or in another
  currency" (or "when the target is missing or cannot be read");
- on a `DENY` or `REQUIRE_APPROVAL` rule: "Also applies when the cost estimate is missing or in
  another currency" (or the target line).

That is the evaluator's "against the caller" rule. Without that line, a person would read a `DENY`
rule on cost as one that never fires for an action with no estimate.

### 2.3 Money and time (rule 1)

- A cost bound is a canonical integer string of micro-units. It is formatted with
  `packages/money` (`toDecimalString` at scale 6), **exactly, never rounded**:
  - trailing zeros are dropped down to two decimals: `5000000` is "5.00";
  - every non-zero digit is kept: `5000001` is "5.000001".

  A rounded bound would move the edge of a rule. The currency is the ISO code as written.

- A time window keeps its `HH:MM` strings and the word "UTC". Converting to the reader's time zone
  is left to the client, which must say it did so; the stored rule stays UTC.

### 2.4 Language

v1 is English. The parts are templates with slots, so a later language adds templates and tests,
not logic. Identifiers (`id`, action types, hosts, prefixes, currency codes) are never translated.

### 2.5 What it never does

- It never describes a document that does not parse. Two cases:
  - **The org has no policy:** "No policy yet: every action asks a person" (ADR-008 §2.1).
  - **The active version cannot be read** (`policy_unreadable`): "The active policy cannot be
    read: every action is denied until a new version is published" (ADR-008 §2.3).
- It never merges, reorders or simplifies rules. Two rules that overlap are two sentences. A
  simplification is a second evaluator that could disagree with the first.
- It never claims the policy is safe, complete or compliant (rule 10). The view says in one line
  that the JSON document is what the server applies, and that this text describes it.
- It renders no HTML. A rule `id` or a host is data: the client renders every part as text, so a
  crafted value cannot inject markup.

### 2.6 Tests (C3; in `packages/contracts` except test 4)

1. **A table of documents and their expected parts**, written by hand. It covers:
   - every condition kind and each effect;
   - the default line;
   - no policy, and an unreadable version;
   - each of the evaluator's edge rules in §1.
2. **Coverage:** for every document the schema accepts, from a seeded generator of valid documents:
   - one sentence per rule, in order;
   - every entry of every list appears in that rule's sentence;
   - every bound appears exactly;
   - no sentence appears without a rule.
3. **Exact money:** bounds at 0, 1 micro-unit, 999999, 10^6 and the largest canonical amount are
   printed without rounding. No `number` is used on an amount.
4. **Agreement with the evaluator:** for each case of the evaluator's own tests (§5 of
   `docs/lev-012/spec-policy-evaluator.md`), the rules the evaluator matched are the ones whose
   sentences name that place, type, cost or time. This test needs both packages, so it lives in
   `tests/contract/` (C3) and imports the evaluator from `@levyrail/actions-core`.
5. **Hostile values:** ids, hosts and prefixes with `<`, `"`, `&` and Unicode lookalikes allowed
   by the schema come out as data parts, unchanged.

## 3. Consequences

- A person can review a policy in words, rule by rule, with the evaluator's edge rules said out
  loud.
- The JSON document stays the source of truth. The text adds no state and changes no decision.
- Every new condition kind in `PolicyDocument` needs a template and its tests in the same PR. A
  coverage test fails on a condition the function does not know.

## 4. Rejected

- **A language model writing the description.** It can say "allows small payments" for a rule
  whose bound is in another currency, and no test can hold it to the evaluator's reading.
- **Rendering server-side as one string in `GET /v1/policy`.** That would add an API meaning in v1
  for no gain. It also loses the parts that keep identifiers as code.
- **Grouping or simplifying the rules.** That is a second evaluator; see §2.5.
- **Showing local time by default.** A rule is UTC. A converted time near midnight or a daylight
  saving change could show a window on the wrong day.

## 5. Plan

- **C3, one PR (`core`: a contract package):** `policy-text.ts`, the tests of §2.6, and an export
  from `@levyrail/contracts`. It can start once this ADR is merged. If `tests/contract` does not yet
  depend on `@levyrail/actions-core`, that PR adds the workspace dependency.
- **C5:** the dashboard view on the policy page and in the policy preview (§4.5a), with the
  one-line note of §2.5.
- **Later, if asked:** the SDK and the MCP server expose `describePolicy`. That needs no ADR,
  since it changes no meaning.
