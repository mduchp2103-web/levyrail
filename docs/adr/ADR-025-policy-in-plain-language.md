# ADR-025 — The policy in plain language

- Status: **Proposed** (wave 2, plain-language policy view)
- Date: 2026-12-16
- Ticket: wave 2 · hard rules 1, 8 and 10
- Follows: ADR-008 (the versioned policy), the evaluator of `docs/lev-012/spec-policy-evaluator.md`
  and spec §4.5, which this view must never contradict.
- Changes: no API route, schema, table or receipt meaning. It is an ADR because it adds a meaning
  shown to people: sentences that claim to say what the policy does (rule 8).
- Owners of the code that follows:
  - C3: `describePolicy` in `packages/contracts/src/api/policy-text.ts`, exported from
    `@levyrail/contracts/api`, and its tests.
  - C5: the dashboard view that renders its output.

## 1. Context

A policy is a JSON document (spec §4.5): rules with an effect and conditions on the action type,
the estimated cost, the target and a UTC time window. The evaluator reads it with exact rules that
a person does not see in the JSON:

- the most restrictive matching rule wins, whatever the order;
- a condition that cannot be evaluated is read against the caller;
- `*.example.com` does not match `example.com`;
- a URL prefix matches on a path-segment boundary, case-sensitively, and some paths cannot be
  compared with it at all;
- a time window is in UTC, `to` is exclusive, and a window that wraps midnight belongs to the day
  it starts on.

A person who approves a policy should be able to read what it does without reading JSON. A wrong
sentence is worse than none: it would make a person trust a rule that does something else. An
`ALLOW` rule that reads narrower than it is lets actions through with no person.

## 2. Decision

### 2.1 A pure, deterministic function

`describePolicy(document: PolicyDocument | null): PolicyText` turns a parsed document, or no
policy, into structured text.

- It is pure and deterministic: the same document always gives the same output. No model, no
  network, no clock, no tenant data. A language model was rejected (§4): its output cannot be
  tested to say exactly what the evaluator does.
- It takes only a document that `PolicyDocument` parsed, or `null` for an org with no policy.
  Anything else is not described (§2.5).
- It lives in `packages/contracts`, beside the schema it reads, so every client that shows it uses
  this one implementation (a second implementation, for example in Python, is out of scope). No
  API route serves it in v1. A later field on `GET /v1/policy` would be an additive change with
  its own spec section.

### 2.2 What it says

The output is a list of **parts**, never one free string, so a client renders identifiers as code
and never as prose. It has:

1. **A summary line.** "When several rules match, the most restrictive wins: deny, then ask a
   person, then allow. The order of the rules does not matter." When a rule has a cost limit, it
   goes on (F14-15): "A cost limit caps what an action may cost to run, not the amount it moves.
   A refund of any size passes it. For stablecoin payments, set the limits of the wallet."
2. **One sentence per rule, in document order,** each with its `id`, because receipts cite rules by
   id (spec §4.9).
   - The effect comes first: "Deny", "Ask a person before", "Allow without asking".
   - Then each condition the rule names, joined by "and". A rule with no `when`, or with an empty
     `when: {}`, says "every action".
3. **The default line:** "Any action no rule matches: ask a person" (or "deny").

Each condition is said as the evaluator reads it (§3 of the evaluator spec). In "Said as", the
quoted text is what is rendered; anything after the closing quote explains it and is not shown:

| Condition                  | Said as                                                                                                                                                                                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action_type` exact        | "actions of type `wordpress.publish_post`"                                                                                                                                                                                                                                       |
| `action_type` `<domain>.*` | "any action whose type starts with `wordpress.`"                                                                                                                                                                                                                                 |
| `hosts` exact              | "to `example.com` over http or https, on any port and any path"                                                                                                                                                                                                                  |
| `hosts` `*.suffix`         | "to any subdomain of `example.com` (not `example.com` itself) over http or https, on any port and any path"                                                                                                                                                                      |
| `url_prefixes`             | "to `https://api.example.com/v1` or anything below it (`/v1/…`), on port 443; upper and lower case in the path differ, except in the hex of a `%XX` escape; `%31` is read as `1`; the query and the fragment are ignored". The entry is shown without a trailing `/` (§3.3: `P`) |
| `estimated_cost`           | "with an estimated cost of at most 5.00 EUR (5.00 included)", "at least … (… included)", or "from … to … (both included)"                                                                                                                                                        |
| `time_utc`, `from < to`    | "on Mon, Tue from 09:00 UTC until 17:00 UTC (17:00 excluded)"                                                                                                                                                                                                                    |
| `time_utc`, `from > to`    | "starting Fri at 22:00 UTC until 06:00 UTC the next day (06:00 excluded)"; with several days, "starting Mon, Tue at 22:00 UTC, each until 06:00 UTC the next day (06:00 excluded)"                                                                                               |
| a list of several entries  | "one of: …"                                                                                                                                                                                                                                                                      |
| `hosts` and `url_prefixes` | "to one of these places: …" (the two lists are one list)                                                                                                                                                                                                                         |

The port in a `url_prefixes` sentence is the entry's port, or the scheme's default (80, 443) when
the entry names none.

**Entries the evaluator reads differently.** The evaluator compares an entry as `new URL` reads it
(§3.3), and the schema accepts labels that are all digits, so the sentence says what it compares:

- a `url_prefixes` entry whose host, port or path `new URL` reads differently (beyond the trailing
  `/` and a written default port) is followed by "(read as `https://127.0.0.1/x`)" for
  `https://2130706433/x`, and the path and port are those of the reading. For an entry the schema
  accepts, only the host can be read differently: the path characters it allows are kept as
  written, and a written default port is dropped, which does not change the place;
- a `hosts` entry that no parsed URL can have as its host ends with "; no target can match this
  entry: a URL with this host is read as `127.0.0.1`" (for `2130706433`), "…: a URL with this host
  cannot be parsed" (for `a.256`), or, for a wildcard, "…: a URL with a host under it cannot be
  parsed or is read as another host" (for `*.a.1`);
- a wildcard whose apex ends in a number, where only an IPv4 address written as four numbers can
  be under it (`*.0.1`, `*.1.2.3`, `*.255.255`), ends with "; only IPv4 addresses that end in
  `.0.1` match";
- a `url_prefixes` entry whose path has `;` or `%25`, an escaped control character or escapes that
  are not valid UTF-8 ends with "; no target can match this entry by prefix: this path and every
  path below it have `;`, which cannot be compared", naming each form it holds ("an escaped control
  character", "escapes that are not valid UTF-8"): the evaluator compares none of these target
  paths (L1-2, #2612);
- a `url_prefixes` entry that `new URL` cannot parse (`https://a.256/x`) makes the
  evaluator throw, which reads the whole policy as unreadable (`DENY`). The evaluator evaluates
  every condition of every rule, so this happens whatever the rule's other conditions and the other
  rules say. It is said as "this entry cannot be parsed: when a target that can be read and
  compared reaches it, because no entry before it in this list matches, the whole policy cannot be
  used and the action is denied, whatever the action's type, cost or time, and whatever the other
  rules say"; the "because …" part is left out when the entry is the only place of the target.

**The runtime the text is made on.** The text is not always made where the evaluator runs: the
dashboard (§5) makes it in the person's browser, whose URL parser is neither Node 24's nor the same
in every browser. Parsers that follow the URL Standard read the hosts the schema accepts in the
same way (lower-case ASCII letters, digits and hyphens; a host that ends in a number is an IPv4
address, written in decimal, octal or hex), except for a label with `--` in its third and fourth
places, such as `xn--`, which IDNA reads and where parsers differ: Node 22 refuses `xn--a`, Node 24
accepts it. So:

- an entry whose host has such a label (a `hosts` entry, a wildcard's apex, or the host of a
  `url_prefixes` entry) gets one sentence that holds whatever the parser, and none of the
  sentences above: "; this entry may not be read as written: URL parsers differ on a label with
  `--` in its third and fourth places, such as `xn--`, so it may never match; the policy preview
  shows what the server decides" for a host, and for a URL prefix "… so it may never match, or,
  when a target that can be read and compared reaches it, [because …,] the whole policy cannot be
  used and the action is denied, …; the policy preview shows what the server decides". The policy
  preview is `POST /v1/policy/preview` (§4.5a), which runs the evaluator on the server;
- every other entry gets the sentences above from `new URL` of the runtime the text is made on,
  never from a fixed list, since every such parser gives the same reading.

A test replaces `URL` with a parser that refuses such a label, and one that reads it as another
host, and expects the same text as the runtime's own parser gives. The dashboard (C5) uses
`describePolicy` as it is and adds no reading of its own. Refusing such labels in the schema would
remove the case, but it is a schema change and needs its own ADR.

**Conditions that cannot be evaluated.** A rule with a cost or target condition also carries a
line for each such condition, by its effect. On an `ALLOW` rule:

- cost: "Not allowed this way when the cost estimate is missing or in another currency";
- target: "Not allowed this way when the target is missing or cannot be read: no target, a URL that
  does not parse, a user name or password in the URL, a scheme other than http or https, a target
  host that is not the URL's host and port, or a host name that ends with a dot";
- `url_prefixes`: "Not allowed this way by a URL entry when the target's URL before `?` or `#`, or
  its path, has `;`, a backslash, an encoded `.`, `/`, `\` or `%`, a `%` without two hex digits,
  an escaped control character (`%00` to `%1f`, `%7f`) or escapes that are not valid UTF-8, or
  its path has `//`", followed, when the rule also has `hosts`, by "; the host entries
  still apply".

On a `DENY` or `REQUIRE_APPROVAL` rule the same cases read "Also applies when …". For
`url_prefixes`: "Also applies, on any host, when the target's URL before `?` or `#`, or its path,
has …". When the rule has other conditions, each such line ends with ", if its other conditions
match". These lines follow §3.2 and §3.3 of the evaluator spec, and the tests of §2.6 fix their
exact wording.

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
  - **The org has no policy** (`GET /v1/policy` answers `version: null`): `describePolicy(null)`
    gives "No policy yet: every action asks a person" (ADR-008 §2.1).
  - **The active version cannot be read:** `GET /v1/policy` answers `500 internal` (spec §4.5), so
    a client cannot tell this case from another error and shows its usual error. This ADR adds no
    reason to that answer; saying "every action is denied" there would need a spec change first.
- It never merges, reorders or simplifies rules. Two rules that overlap are two sentences. A
  simplification is a second evaluator that could disagree with the first.
- It never claims the policy is safe, complete or compliant (rule 10). The view says in one line
  that the JSON document is what the server applies, and that this text describes it.
- It renders no HTML. A rule `id` or a host is data: the client renders every part as text, so a
  crafted value cannot inject markup.

### 2.6 Tests (C3; in `packages/contracts` except test 4)

1. **A table of documents and their expected parts**, written by hand. It covers:
   - every condition kind, each effect, and each "cannot be evaluated" line;
   - the default line, and `describePolicy(null)`;
   - each of the evaluator's edge rules in §1, including a `url_prefixes` entry with a trailing
     `/` and a wrapped time window.
2. **Coverage:**
   - The function switches over every condition key with an exhaustive `never` default, so a new
     key in `PolicyDocument` does not compile without a template.
   - A test lists the keys of the `when`, `target` and `estimated_cost` shapes of the schema and
     fails when one has no case in the table of test 1.
   - For every document of a seeded generator of valid documents: one sentence per rule, in
     order, with its effect part; every entry of every list appears in that rule's sentence;
     every bound appears exactly; the "cannot be evaluated" lines appear exactly for the rules
     with a cost or target condition; no sentence appears without a rule.
3. **Exact money:** bounds at 0, 1 micro-unit, 999999, 10^6 and the largest canonical amount are
   printed without rounding.
4. **Agreement with the evaluator:** a reference predicate in the test, written from the parts
   (not from the document), says for each case of the evaluator's own tests (§5 of
   `docs/lev-012/spec-policy-evaluator.md`), and for the entries the evaluator reads differently
   (§2.2), whether the parts of a rule describe that input, including the "cannot be evaluated"
   lines. The rules it selects must be exactly the evaluator's
   `matched_rules`. This test needs both packages, so it lives in `tests/contract/` (C3) and
   imports the evaluator from `@levyrail/actions-core`.
5. **Hostile values:** the schema allows no `<`, `"` or non-ASCII in ids, hosts, action types or
   prefixes. A prefix path with `&`, `'`, `;`, `=`, `@` and `%XX` escapes comes out as one data
   part, unchanged and not decoded.

Not using `number` on an amount is a review item (docs/review-checklist.md), not a test.

## 3. Consequences

- A person can review a policy in words, rule by rule, with the evaluator's edge rules said out
  loud.
- The JSON document stays the source of truth. The text adds no state and changes no decision.
- Every new condition kind in `PolicyDocument` needs a template and its tests in the same PR: the
  exhaustive switch does not compile without it, and the key test of §2.6 fails.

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
  from `@levyrail/contracts/api` (not the root index). `policy-text.ts` imports the schema types
  with `import type`, so a client bundle does not pull in zod. It can start once this ADR is
  merged. If `tests/contract` does not yet depend on `@levyrail/actions-core`, that PR adds the
  workspace dependency.
- **C5:** the dashboard view on the policy page and in the policy preview (§4.5a), with the
  one-line note of §2.5. `apps/web` then adds `@levyrail/contracts` to its dependencies (a
  `package.json` change in that PR).
- **Later, if asked:** the SDK and the MCP server expose `describePolicy`. That needs no ADR,
  since it changes no meaning.
