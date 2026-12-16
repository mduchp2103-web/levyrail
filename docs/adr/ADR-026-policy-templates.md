# ADR-026 — Policy templates

- Status: **Proposed** (wave 2, policy templates)
- Date: 2026-12-16
- Ticket: wave 2 · hard rules 1, 2, 5, 8, 10 and 16
- Follows: ADR-008 (the versioned policy, `POST /v1/policy/versions`), spec §4.5 and §4.5a,
  ADR-009a (the precedent for a save that names the version it was made from), ADR-025
  (`describePolicy`) and the evaluator of `docs/lev-012/spec-policy-evaluator.md`, which a template
  never changes.
- Changes:
  - one optional field on `POST /v1/policy/versions`, `if_version` (§2.5);
  - one existing problem code used in a new place, `409 version_conflict` (§2.5);
  - one migration (§2.5, owned by C1): the check has to run inside the trigger that assigns the
    version, because that is where the lock is taken.
  - No new table and no receipt meaning. A template is not a new kind of policy: what it publishes
    is an ordinary `levyrail.policy.v1` version.
- Owners of the code that follows (§6): C3 (the catalog and its tests, the spec section), C1 (the
  migration, the database function and the route field), C8 (the screen).

## 1. Context

A new org has no policy, so every action waits for a person (ADR-008 §2.1). Writing a first policy
means writing JSON against rules a person does not see (ADR-025 §1). Templates give a start that a
person can read: "ask before any WordPress post on these sites", "allow small calls to my own API".

A template is also a risk. The test matrix (`docs/lev-001/test-matrix.md`, wave 2) rates it High:
"a template can broaden permissions". Four ways it can:

1. a template's `ALLOW` rule is wider than its name suggests;
2. applying it replaces a stricter policy the person did not look at;
3. applying it over a version someone else published a moment before, which the person never saw;
4. a cost condition is read as a spending limit when it is not (§2.3, third template).

## 2. Decision

### 2.1 A static catalog in the contract package

- The catalog lives in `packages/contracts/src/api/policy-templates.ts`, exported from
  `@levyrail/contracts/api`. It is code, reviewed like code. No table holds templates and no org
  can add one in v1 (§4).
- Each template has:
  - an `id` with a version, `^[a-z0-9-]{1,48}\.v[1-9][0-9]*$` (for example
    `wordpress-ask-first.v1`). A published template never changes; a change is a new version and
    the old one stays in the catalog;
  - a `title`, at most 60 characters, which names a use and **never says what the template allows
    or denies** ("For WordPress posts", not "Safe WordPress publishing");
  - a closed list of typed **parameters** (§2.2);
  - a pure function `render(params) → PolicyDocument`.
- `renderPolicyTemplate(id, params)` returns `{ ok: true, document }` or
  `{ ok: false, errors }`, where each error names the parameter and a closed reason
  (`missing`, `unknown_key`, `out_of_bounds`, `invalid_host`, `duplicate`). It is pure and
  deterministic: no clock, network, tenant data or model. The document it returns passes
  `PolicyDocument` like any other (spec §4.5). A document that does not pass is a bug in the
  template, and the tests of §3.1 catch it before a merge.

### 2.2 Parameters

Two kinds of parameter exist in v1; a third kind needs an amendment of this ADR.

- `hosts`: 1 to 20 **exact** hosts. Each passes the policy's host rule (spec §4.5), is not a
  `*.` pattern and appears once. A wildcard is refused so that an `ALLOW` or `REQUIRE_APPROVAL`
  rule cannot reach hosts the person did not type.
- `cost_cap`: `{ currency, lte_micros }`. `currency` is three upper-case letters (as in a policy),
  `lte_micros` is a canonical integer micro-unit string from `1` to `5000000` (rule 1). The bound
  is 5 units of the chosen currency.

Each template states which parameters it takes. `render` refuses a value outside the bounds. A
refusal is an error, never a clamp, so the document is always what the person typed. Parameters are
strict: an unknown key or a missing parameter is an error.

### 2.3 What a template may contain, and the first catalog

Tested for every template, with each parameter at and just past its bounds (§3.1):

- `default` is `REQUIRE_APPROVAL` or `DENY`. ADR-008 already forbids `ALLOW`.
- Every `ALLOW` rule names one **exact** `action_type`, never `<domain>.*`, and a `target` made
  of a `hosts` parameter. Allowing without a person is always bounded by something the person
  typed.
- No template has an `ALLOW` rule for `cms.*`, `x402.*` or any payment, refund or other
  money-moving type. Those types appear only in `REQUIRE_APPROVAL` rules or fall to the default.
- Rule ids are `tpl-` plus a short name, so a receipt's `matched_rules` (spec §4.9) shows which
  rule came from a template.
- A template says only what the evaluator can enforce. A behaviour the policy cannot express, such
  as "reads only" or "everything except these hosts", is never in a template, a title or a
  parameter name (§3.1 test 3).

The catalog of v1 is three templates. `H` is the `hosts` list as typed, in the order typed.

**`ask-first.v1`**, title "Ask before every action". No parameters.

```jsonc
{ "schema": "levyrail.policy.v1", "default": "REQUIRE_APPROVAL", "rules": [] }
```

It is the behaviour of an org with no policy, made visible and versioned. It is also how a person
returns to it (ADR-008 §2.1: "publish a version with no rules").

**`wordpress-ask-first.v1`**, title "For WordPress posts". Parameter: `hosts`.

```jsonc
{
  "schema": "levyrail.policy.v1",
  "default": "DENY",
  "rules": [
    {
      "id": "tpl-wp-ask",
      "effect": "REQUIRE_APPROVAL",
      "when": { "action_type": ["cms.*"], "target": { "hosts": H } },
    },
  ],
}
```

A `cms.*` action on one of the hosts waits for a person. **Every other action is denied**, a
`cms.*` action on another host included. The policy has no way to say "deny `cms.*` except on
these hosts", so the default does it, and the screen says in one line that the template **denies
every other kind of action** (§2.6, S3). A `cms.*` action with no readable target also waits for a
person (a condition that cannot be evaluated is read against the caller, ADR-008 §2.3).

**`own-api-calls.v1`**, title "For calls to your own APIs". Parameters: `hosts`, `cost_cap` (`C`).

```jsonc
{
  "schema": "levyrail.policy.v1",
  "default": "REQUIRE_APPROVAL",
  "rules": [
    {
      "id": "tpl-api-allow",
      "effect": "ALLOW",
      "when": {
        "action_type": ["http.request"],
        "target": { "hosts": H },
        "estimated_cost": { "currency": C.currency, "lte_micros": C.lte_micros },
      },
    },
  ],
}
```

Two facts the screen and the spec section state in these words, because the policy cannot say
otherwise:

- It allows **any HTTP method** to those hosts, a `POST` or a `DELETE` included. The policy has no
  condition on the method.
- The cost condition reads the **estimate the customer declared** (`basis: customer_estimate`,
  ADR-006 §2.8). It is not a spending limit and not a check of what the call costs. Spending is
  limited by the budget (ADR-004), never by a policy.

### 2.4 Applying a template is publishing a version, with three safeguards

Applying a template is the same `POST /v1/policy/versions`, by the same people (a user of that org
with `policies:write` and a human key or session, ADR-008 §2.1). There is no "apply" route and no
route that renders a template. Tenant scope comes from the credential, as for every publish
(rule 2). The dashboard adds three steps:

1. **The whole document is shown before it is saved,** as `describePolicy` text (ADR-025) of the
   rendered document. The template's title is never presented as a description.
2. **It replaces the current policy, and says so.** The dashboard shows the current version's text
   beside the new one and names each current rule that will no longer exist: "these rules of
   version N go away". It also offers the preview of spec §4.5a ("what would this have decided over
   the last 30 days") on the rendered document. A template is never merged into the current
   document, because a merge can widen a rule without any line showing it (§4).
3. **The save is bound to what was shown.** The save sends `if_version` (§2.5): the version the
   screen read when it built the comparison of step 2. A policy published since then makes the
   save fail with nothing written.

No field records which template a version came from. The document is the record, and its rule ids
show the template (§2.3). A later `template_id` column would need its own ADR.

### 2.5 `if_version`: a publish names the version it was made from

The shape is the one of ADR-009a, for the same reason: two people can open the same screen, and
the second save must not silently replace what the first one did.

- `POST /v1/policy/versions` gains an **optional** field `if_version`: an integer ≥ 1 ("publish
  only if the org's active version is still this one"), or `null` ("publish only if the org has no
  policy"). Absent, the route behaves as today, so no existing client changes (additive, spec
  §1.9). The dashboard always sends it, for a template and for any other publish.
- **A mismatch** answers `409 version_conflict` (not retryable) and changes nothing: no row and no
  version number used. The cases:
  - an integer that is not the active version;
  - an integer for an org that has no policy;
  - `null` for an org that has a policy.

  The problem names no value of the stored policy. The client reads `GET /v1/policy` and the
  person decides again. The server never merges two saves.

- **The check is in the database, inside the trigger that assigns the version.** Today
  `stamp_policy` (migration 0031) increments the org's row in `policy_heads` and holds its lock
  until the commit. A check made by the route before the insert would read the version before that
  lock and two publishes made from one version could both pass. The migration (C1) makes the
  trigger read the caller's `if_version` from a transaction-local setting, compare it with the
  head it has just locked and stamped (`NEW.version − 1`, `0` meaning no policy) and raise
  `version_conflict`, which rolls back the increment. The exact mechanism is C1's; the behaviour is
  not. Absent setting means no check. The route sets it only from its own validated field, never
  from a header or from a client string.
- **Order of refusals.** Credential and scope first (an agent key is `403 wrong_principal_kind`,
  as today), then the body shape (`if_version` that is not an integer ≥ 1 or `null`:
  `400 validation_failed`), then the document (`422 invalid_policy`), then the version
  (`409 version_conflict`). A bad document is therefore a `422` whatever the version.
- **A lost answer.** The publish is never resent by itself (hard rule 5, spec §1.8; the screen
  already works so). The dashboard reads the policy again. The save applied if the active version
  is the one sent plus `1` **and** its `document_hash` is the hash of the document it sent (the
  same JCS and SHA-256 as the server, over the rendered document, which is deterministic). Anything
  else means it did not, or another version came after; the person sees the current policy either
  way. A resend that is made by hand carries the same `if_version`, so it cannot publish twice.
- `policy_changed` is **not** reused. It is the retryable `409` of propose (the problem table of the spec: "the org's
  policy changed while the action was being proposed; send the request again"); a publish that fails this way
  fails again when sent again.

### 2.6 What the screen must do (C8), as acceptance cases

The cases are in §3.4. In short, the screen:

- shows only the three titles and what each needs, no claim about safety;
- shows `render` errors per parameter, and cannot save while there is one;
- shows the new document as `describePolicy` text, the current text beside it, the rules that go
  away, and the 30-day preview, before the save is possible;
- sends `if_version` from the version it read for that comparison;
- never saves again by itself, and never hides a conflict.

### 2.7 What it never does

- It never sets or changes a policy without a person's save: no default template for a new org and
  no template applied at sign-up or by an agent. An agent key cannot publish (ADR-008 §2.1).
- It never re-decides actions already decided (ADR-008 §2.4). The screen says that a new version
  applies to new actions only.
- Template text makes no tax, compliance or security claim (rule 10). No title or sentence says
  "safe", "compliant", "secure", "recommended" or "best practice".

## 3. Acceptance cases

A test names the case it covers (`AC-…`). Every database or route test uses two orgs and, where an
action is involved, two sites per org (rules 2 and 16).

### 3.1 The catalog (C3, `packages/contracts`)

- **AC-C1.** For each template, `render` at each parameter bound and just past it: the document
  passes `PolicyDocument`; a value past a bound is an error; nothing is clamped.
  - `hosts`: 1 and 20 entries pass; 0 and 21 fail; a duplicate (`duplicate`), `*.example.com`,
    `Example.com`, a URL, a host with a port and `""` fail (`invalid_host`).
  - `cost_cap`: `"1"` and `"5000000"` pass; `"0"`, `"5000001"`, `"05"`, `"1e6"`, `" 1"`, `1` (a
    number) and a currency `"usd"` or `"US"` fail.
  - A missing parameter is `missing`; an extra key is `unknown_key`, also for `ask-first.v1`.
- **AC-C2.** §2.3 holds for every template and every value: `default` is not `ALLOW`; every `ALLOW`
  rule has one exact `action_type` and a `hosts` target; no `ALLOW` rule names `cms.*`, `x402.*`,
  or any type that moves money; every rule id starts with `tpl-`.
- **AC-C3, determinism.** The same parameters give the same document and the same `document_hash`
  (JCS + SHA-256) in two runs and in two processes.
- **AC-C4, titles.** No title or error text contains `safe`, `secure`, `compliant`, `recommended`
  or `best practice` (case-insensitive), and no title is longer than 60 characters.
- **AC-C5, the id.** An unknown id and an id that does not match the pattern are errors, not a
  default template.

### 3.2 Behaviour through the real evaluator (C3, `packages/actions-core` in `tests/contract`)

Each row is one action evaluated against the rendered document. `matched` lists rule ids.

`ask-first.v1`:

| Action                                                | Decision           | matched |
| ----------------------------------------------------- | ------------------ | ------- |
| any type, any target, any estimate (at least 5 cases) | `REQUIRE_APPROVAL` | none    |

`wordpress-ask-first.v1` with `H = ["blog.example.com"]`:

| Action                                                      | Decision           | matched      |
| ----------------------------------------------------------- | ------------------ | ------------ |
| `cms.publish_post`, target host `blog.example.com`          | `REQUIRE_APPROVAL` | `tpl-wp-ask` |
| `cms.publish_post`, target host `other.example.com`         | `DENY` (default)   | none         |
| `cms.publish_post`, target host `x.blog.example.com`        | `DENY` (default)   | none         |
| `cms.publish_post`, target host `blog.example.com.evil.net` | `DENY` (default)   | none         |
| `cms.publish_post`, no target                               | `REQUIRE_APPROVAL` | `tpl-wp-ask` |
| `http.request`, target host `blog.example.com`              | `DENY` (default)   | none         |
| `x402.payment`, any target                                  | `DENY` (default)   | none         |

`own-api-calls.v1` with `H = ["api.example.com"]` and `C = { USD, "500000" }`:

| Action                                                           | Decision                               | matched         |
| ---------------------------------------------------------------- | -------------------------------------- | --------------- |
| `http.request`, host `api.example.com`, estimate `250000` USD    | `ALLOW`                                | `tpl-api-allow` |
| the same, estimate `500000` USD (the cap is inclusive)           | `ALLOW`                                | `tpl-api-allow` |
| the same, estimate `500001` USD                                  | `REQUIRE_APPROVAL` (default)           | none            |
| the same, estimate `250000` EUR                                  | `REQUIRE_APPROVAL` (default)           | none            |
| the same, estimate `not_applicable`                              | `REQUIRE_APPROVAL` (default)           | none            |
| `http.request`, host `other.example.com`, estimate `1` USD       | `REQUIRE_APPROVAL` (default)           | none            |
| `http.request`, host `sub.api.example.com`, estimate `1` USD     | `REQUIRE_APPROVAL` (default)           | none            |
| `http.request`, host `api.example.com.evil.net`, `1` USD         | `REQUIRE_APPROVAL` (default)           | none            |
| `http.request`, no target, estimate `1` USD                      | `REQUIRE_APPROVAL` (default)           | none            |
| `cms.publish_post`, host `api.example.com`, estimate `1` USD     | `REQUIRE_APPROVAL` (default)           | none            |
| `x402.payment`, host `api.example.com`, estimate `1` USD         | `REQUIRE_APPROVAL` (default)           | none            |
| `http.request`, host `api.example.com`, method `DELETE`, `1` USD | `ALLOW`, and the spec section says why | `tpl-api-allow` |

For every template, no table row yields `ALLOW` for a `cms.*` or money-moving type (AC-C2, checked
here by behaviour as well as by shape). The last row pins the sentence of §2.3 about the method: it
fails if a later evaluator change makes the template narrower or wider without a new version.

### 3.3 Publishing with `if_version` (C1, database and route)

Org A and org B each hold a policy (A at version 3, B at version 5) unless a case says otherwise.

- **AC-V1.** Org with no policy, `if_version: null`: `201`, version `1`.
- **AC-V2.** A at 3, `if_version: 3`: `201`, version `4`; the head of A is `4`.
- **AC-V3.** A at 3, `if_version: 2`: `409 version_conflict`. No row exists for version `4`, and
  the next publish gets `4` (no version number is used by the refusal).
- **AC-V4.** Org with no policy, `if_version: 1`: `409`. A at 3, `if_version: null`: `409`.
- **AC-V5.** `if_version` absent: as today, for an org with a policy and one without. The existing
  publish tests pass unedited.
- **AC-V6.** `if_version` that is `0`, `-1`, `1.5`, `"3"`, `true`, `[]` or `{}`: `400
validation_failed`, nothing written.
- **AC-V7.** A publishes with `if_version: 5` (B's version): `409`, and the answer is the same as
  in AC-V3 (the problem holds no value of B). B's head and rows are unchanged. A publishes with `3` and succeeds,
  whatever B holds.
- **AC-V8, parallel.** Two publishes of A with `if_version: 3` at the same time: exactly one `201`
  (version `4`) and one `409`; A has exactly one new row and head `4`. Two first publishes of an
  org with no policy, both `null`: one `201`, one `409`.
- **AC-V9, order.** An invalid document with a stale `if_version`: `422 invalid_policy`. A valid
  document with a stale version: `409`. A valid document with a malformed `if_version`: `400`.
- **AC-V10, no value.** The `409` body holds the problem members of any other `version_conflict`
  and no policy version, hash or document, of this org or any other.
- **AC-V11, authority.** An agent key, with and without `if_version`: `403 wrong_principal_kind`.
  A user of org B for org A's policy, and an agency user on a client org: refused exactly as a
  publish is today (the existing tests are listed by name in the C1 PR, so no new path skips them).
- **AC-V12, the setting.** The transaction-local setting does not leak: a publish that sets it,
  followed on the same pooled connection by one that does not, performs no check on the second.
  Setting it to anything but the route's two forms (an integer ≥ 1, or the marker for `null`) is a
  refusal, never "no check".
- **AC-V13, lost answer.** After a `201` whose answer is dropped, a hand resend with the same
  `if_version` is `409`, and `GET /v1/policy` shows version sent + 1 with the hash of the document
  sent.

### 3.4 The screen (C8)

- **AC-S1, chooser.** Three entries, each with its title and the parameters it needs. No
  description claims safety, and `own-api-calls.v1` shows its two lines of §2.3 before the form
  asks for a host.
- **AC-S2, form.** `render` errors appear per parameter, in words, with the bound (for example "at
  most 20 hosts"). The review step cannot be reached while any error stands. No value is clamped.
- **AC-S3, review.** The step shows, before any save is possible: the `describePolicy` text of the
  new document; the text of the current version (or "No policy yet: every action waits for a
  person"); the list "these rules of version N go away" with their ids, or "No rules go away";
  the 30-day preview (spec §4.5a) with its `totals` and `require_approval_net`; and, for
  `wordpress-ask-first.v1`, the line "Every other kind of action is denied". The preview's own
  refusals (`403 session_required`, `422 invalid_policy`, a failed read) are shown as such and
  never as "nothing would change".
- **AC-S4, save.** The request carries `if_version` equal to the version the review's comparison
  was read from (`null` for no policy). One request per click.
- **AC-S5, conflict.** `409 version_conflict`: "The policy changed since you opened this. Nothing
  was saved." The screen reads the policy again and returns to the review with the new comparison.
  It never retries.
- **AC-S6, unknown outcome.** A network error, timeout or `5xx`: no resend. The screen reads the
  policy and says "saved as version N" only by the rule of §2.5 (version sent + 1 and the hash of
  the document sent); otherwise "not saved, or another change came after", with the current policy.
- **AC-S7, success.** "Saved as version N. It applies to new actions only; actions already decided
  keep their version."
- **AC-S8, no right to save.** A role without `policies:write` can read the chooser and the review
  but sees no save control; if the server refuses anyway, its refusal is shown as given.
- **AC-S9, accessibility.** Each step moves keyboard focus to what it shows (as `PublishPolicy`
  does today) and every state above is reachable by keyboard.

## 4. Rejected

- **Templates in a table, writable by orgs.** Needs a migration, RLS, a two-tenant test and an
  authority model for sharing. It is not needed to start safely. Later, with its own ADR.
- **Merging a template into the current policy.** "Most restrictive wins" means an added `ALLOW`
  rule can let through actions that no current rule names, and the merged document reads like the
  old one plus a few lines. Replacing the document, with both versions shown, is clearer.
- **A server route that renders templates.** The rendering is pure and lives in the contract
  package, like `describePolicy`. A route adds an API meaning without adding safety, because the
  publish route checks the document either way.
- **Generating a template from a sentence with a model.** As in ADR-025 §4: its output cannot be
  tested to say exactly what the evaluator does.
- **A "deny `cms.*` elsewhere" rule.** The policy has no negation of a condition. The default does
  the work (§2.3), and the screen says so.
- **A wildcard host, a time window or free action types as parameters.** Each makes an `ALLOW`
  or `REQUIRE_APPROVAL` rule wider than a person can see at a glance. A later template that needs
  one amends this ADR.
- **Making `if_version` required.** The route is in the v1 freeze (`apps/api/openapi.v1.frozen.json`); a required field would
  break every client that publishes today. A person's client opts in.
- **Checking the version in the route.** It reads before the lock the trigger takes (§2.5).

## 5. Consequences

- A first policy is a choice among a few readable starts, and what is saved is always shown.
- The catalog changes only by a reviewed PR. An org cannot keep its own templates in v1.
- A migration is needed for a feature that adds no table, because the lock that makes the check
  true is in an existing trigger. Every publish, with or without `if_version`, runs the changed
  trigger, so its tests are the existing publish tests plus §3.3.
- Clients that never send `if_version` keep today's behaviour, including the race.

## 6. Plan

- **C3, spec PR (docs):** spec §4.5b with the catalog's exact documents (§2.3), the `if_version`
  field and `409 version_conflict` on this route (status `planned`), and the OpenAPI entry. This
  ADR's acceptance comes first.
- **C3, code PR (`core`: contract package):** `policy-templates.ts` and tests AC-C1 to AC-C5 and §3.2.
  The behaviour table needs `@levyrail/actions-core` in `tests/contract`, as ADR-025's plan notes.
- **C1 (`core`, migration, so C4 is the gate):** the migration of §2.5, the database function,
  the route field and tests AC-V1 to AC-V13. Written in two PRs, layers split as the working
  agreement asks: migration and database function, then the route.
- **C8:** the screen of §2.6 and AC-S1 to AC-S9. It starts when the contract PR and the route PR
  are on `main`; until then it can build against §2.3 and §3.4.
