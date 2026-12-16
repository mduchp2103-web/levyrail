# ADR-026 — Policy templates

- Status: **Proposed** (wave 2, policy templates)
- Date: 2026-12-16
- Ticket: wave 2 · hard rules 2, 8 and 10
- Follows: ADR-008 (the versioned policy, `POST /v1/policy/versions`), spec §4.5 and §4.5a,
  ADR-025 (`describePolicy`), and the evaluator of `docs/lev-012/spec-policy-evaluator.md`, which a
  template never changes.
- Changes:
  - one optional field on `POST /v1/policy/versions`, `expected_version` (§2.4);
  - one new problem code, `409 policy_changed`.
  - No table, migration or receipt meaning. A template is not a new kind of policy: what it
    publishes is an ordinary `levyrail.policy.v1` version.
- Owners of the code that follows (§5): C3 (the catalog and its tests, the spec section), C1 (the
  `expected_version` check in the publish route and its database function), C5 (the dashboard).

## 1. Context

A new org has no policy, so every action waits for a person (ADR-008 §2.1). Writing a first policy
means writing JSON against rules a person does not see (ADR-025 §1). Templates give a safe start:
"ask before any WordPress post on these sites", "allow small HTTP reads of these hosts".

A template is also a risk. The test matrix (`docs/lev-001/test-matrix.md`, wave 2) rates it High:
"a template can broaden permissions". Three ways it can:

1. a template's `ALLOW` rule is wider than its name suggests;
2. applying it replaces a stricter policy the person did not look at;
3. applying it over a version someone else published a moment before, which the person never saw.

## 2. Decision

### 2.1 A static catalog in the contract package

- The catalog lives in `packages/contracts/src/api/policy-templates.ts`, exported from
  `@levyrail/contracts/api`. It is code, reviewed like code. No table holds templates and no org
  can add one in v1 (§4).
- Each template has:
  - an `id` with a version, `^[a-z0-9-]{1,48}\.v[1-9][0-9]*$` (for example
    `wordpress-ask-first.v1`). A published template never changes; a change is a new version;
  - a `title`, at most 60 characters, which names a use and **never states what the template
    allows or denies** ("For WordPress posts", not "Safe WordPress publishing");
  - a closed list of typed **parameters** (§2.2);
  - a pure function `render(params) → PolicyDocument`.
- `renderPolicyTemplate(id, params)` returns `{ ok: true, document }` or
  `{ ok: false, errors }`. It is pure and deterministic: no clock, network, tenant data or model.
  The document it returns passes `PolicyDocument` like any other (spec §4.5). A failure to pass is
  a bug in the template, and the tests of §2.6 catch it before a merge.

### 2.2 Parameters

- A parameter is one of: `hosts` (1 to 20 host entries, each by the policy's host rules of spec
  §4.5), `cost_cap` (`{ currency, lte_micros }`, an integer micro-unit string above 0, rule 1),
  `time_window` (`{ days, from, to }` by spec §4.5) or `action_types` (chosen from a list the
  template names, never free text).
- Each template states the bounds of each parameter, and `render` refuses a value outside them:
  for example a `cost_cap` of at most 5 USD (`5000000` micros) for an `ALLOW` rule. A refusal is
  an error, never a clamp, so the document is always what the person typed.
- Parameters are strict: an unknown key or a missing parameter is an error.

### 2.3 What a template may contain

Tested for every template in the catalog, with each parameter at its bounds:

- `default` is `REQUIRE_APPROVAL` or `DENY`. ADR-008 already forbids `ALLOW`.
- Every `ALLOW` rule names an **exact** `action_type`, never a `<domain>.*`. It also names a
  `target` from a `hosts` parameter or a `cost` condition from a `cost_cap` parameter, or both.
  Allowing without a person is always bounded by something the person typed.
- No template allows `cms.*`, `x402.*` or a payment, refund or other money-moving type without a
  person. Those types appear only in `REQUIRE_APPROVAL` and `DENY` rules.
- Rule ids start with `tpl-` and the template's short name, so a receipt's `matched_rules`
  (spec §4.9) shows which rule came from a template.

The first catalog is three templates. Their exact rules go in the spec section (§5):

- `ask-first.v1`: no rules and `default: REQUIRE_APPROVAL`. It is the no-policy behaviour, made
  visible and versioned.
- `wordpress-ask-first.v1`: ask a person before `cms.*` on the hosts given, deny `cms.*`
  elsewhere.
- `own-api-calls.v1`: allow `http.request` only to the hosts given and under the cost cap given;
  ask for everything else. Its title is "For calls to your own APIs". The policy has no condition
  on the HTTP method, so this allows any method to those hosts, and the spec section says so in
  those words.

A template says only what the evaluator can enforce. A behaviour the policy cannot express, such as
"reads only", is never in a template, its title or its parameters (§2.6 test 3).

### 2.4 Applying a template is publishing a version, with three safeguards

Applying a template is the same `POST /v1/policy/versions`, by the same people (a user of that org
with `policies:write` and a human key or session, ADR-008 §2.1). There is no "apply" route. Tenant
scope comes from the credential, as for every publish (rule 2). The dashboard adds three steps:

1. **The whole document is shown before it is saved,** as `describePolicy` text (ADR-025) of the
   rendered document. The template's title is never presented as a description.
2. **It replaces the current policy, and says so.** The dashboard shows the current version's text
   beside the new one. It names each current rule that will no longer exist: "these rules of
   version N go away". The dashboard also offers the preview of spec §4.5a ("what would this have
   decided over the last 30 days") on the rendered document. A template is never merged into the
   current document, because a merge can widen a rule without any line showing it (§4).
3. **The save is bound to what was shown.** `POST /v1/policy/versions` gains an optional field
   `expected_version`: an integer, or `null` for "the org has no policy". When it is present and
   the org's active version at commit is another, the publish is refused with
   `409 policy_changed`, `{ "active_version": <n or null> }`, and nothing is written. The check
   runs in the publish transaction, under the lock that assigns the version (ADR-008 §2.1). Absent,
   the route behaves as today, so existing clients are unchanged. The dashboard always sends it,
   for a template and for any other save.

No field records which template a version came from. The document is the record, and its rule ids
show the template (§2.3). A later `template_id` column would need its own ADR.

### 2.5 What it never does

- It never sets or changes a policy without a person's save (no default template for new orgs,
  no template applied at sign-up).
- It never re-decides actions already decided (ADR-008 §2.4).
- Template text makes no tax, compliance or security claim (rule 10). No title says "safe",
  "compliant", "secure" or "recommended".

### 2.6 Tests

1. **The catalog.** For each template, `render` at each parameter bound and just past it: the
   document passes `PolicyDocument`, the past-bound value is an error, and §2.3's rules hold.
2. **Determinism.** The same parameters give the same `document_hash` (JCS + SHA-256) every time.
3. **Behaviour, through the real evaluator** (`packages/actions-core`). For each template, a table
   of actions, both inside and outside the given hosts, cap and window. Each gives the decision
   the spec section states for it. A `cms.*` or money-moving type is never `ALLOW`.
4. **`expected_version`** (C1, with two tenants and two sites, rule 16):
   - it matches the active version: the publish succeeds;
   - another version was published in between: `409 policy_changed`, with nothing written and no
     event;
   - `null` while the org has a policy: `409`;
   - absent: today's behaviour;
   - org A's `expected_version` never reads org B's version;
   - two publishes in parallel with the same `expected_version`: exactly one succeeds.
5. **Authority.** An agent key, another org's user and an agency user on a client org are refused
   exactly as for any publish today. The existing tests are listed by name in the C1 PR, so no new
   path skips them.

## 3. Consequences

- A first policy is a choice among a few readable starts, and what is saved is always shown.
- The catalog changes only by a reviewed PR. An org cannot keep its own templates in v1.
- One more problem code (`policy_changed`) for clients that send `expected_version`.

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

## 5. Plan

- **C3, spec PR (docs):** spec §4.5b with the catalog's exact rules and the `expected_version` field
  and `409 policy_changed` (status `planned`), and the OpenAPI entry. This ADR's acceptance comes
  first.
- **C3, code PR (`core`: contract package):** `policy-templates.ts` and tests 1 to 3. Test 3 needs
  `@levyrail/actions-core` in `tests/contract`, as ADR-025's plan notes.
- **C1 (`core`):** `expected_version` in the route and the database function, with test 4. No
  migration if the existing publish function takes one more argument. If it needs one, C1 writes
  it.
- **C5:** the dashboard flow of §2.4. It starts once the code PR and C1's PR are on `main`.
