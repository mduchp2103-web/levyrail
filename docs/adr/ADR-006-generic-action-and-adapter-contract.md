# ADR-006 — Generic actions and the adapter contract

- Status: **Accepted** (Brief 34 A0, founder approval of 29/11/2026)
- Amendment A1 (§7, a check of the action's own target, `http.request` only; findings F12-1 and
  F12-2): **Accepted** (maintainer approval of 26/12/2026, levyrail-ops #5 8091841592 and
  8092487152).
- Date: 2026-11-29
- Ticket: LEV-012 · F-IDs: F01, F02, F04, F05
- Amends: ADR-001 §4 (`actions.type`, the CMS columns of `actions`), ADR-001 §5 (fingerprint of
  an action), ADR-001 §7 (snapshot schema for other action types), ADR-001 §8 and ADR-001c §3
  (which checks a verifier may run), `docs/lev-002/api-spec.md` §2.2 and §4.1 (propose and
  receipt for other action types; the public shapes belong to C3, LEV-014)
- Read with: ADR-007 (execution modes), ADR-008 (policy and kill switch)

## 1. Context

`main` knows one action: `cms.publish_post`, executed by Levyrail on WordPress.

- `actions.type` is checked by the database against a list with that one value (0013).
- Every action must reference a workflow, a CMS site, a post id, a draft version and a draft
  digest (all `NOT NULL`).
- The worker calls `CmsReader` / `CmsWriter` (`packages/contracts/src/cms-ports.ts`) directly.
- The approval snapshot is `levyrail.cms_publish.v1` (ADR-001 §7).

The beta (docs/BETA_SCOPE.md v2) opens Levyrail to any agent that can make an HTTP call. The
customer's agent executes the action itself (ADR-007); Levyrail decides, holds the budget,
records, verifies where it can, and issues the receipt. The core must therefore carry an action
it knows nothing about, without weakening anything that holds for WordPress today.

## 2. Decision

### 2.1 Action types

1. An action type is `<domain>.<verb>`, matching
   `^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$`. Examples: `cms.publish_post`,
   `http.request`, `social.post`, `custom.send_invoice_email`.
2. **The core does not know adapter names.** The database checks only the format. The list of
   types that can be proposed lives in the adapter registry in code
   (`packages/actions-core`, §2.2). No SQL, trigger or constraint names an action type.
3. A type without a registered adapter is refused at propose with `422 unknown_action_type`.
   The `custom` domain is always registered: any `custom.<verb>` resolves to the built-in
   `custom` adapter (delegated only, no capability beyond self-report, §2.3).
4. Adding an adapter is a code change in C1's area. It never needs a migration.

### 2.2 The adapter interface

An adapter is the only code that understands a payload. It lives behind this interface
(`packages/actions-core`; names are final, exact TypeScript in the A4 spec):

| Member                    | Kind                  | Contract                                                                                                                                                                                                                                                    |
| ------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `types`                   | data                  | The exact types, or the one domain, the adapter serves.                                                                                                                                                                                                     |
| `modes`                   | data                  | The execution modes it supports (ADR-007): `managed`, `delegated` or both.                                                                                                                                                                                  |
| `capabilities`            | data                  | The table of §2.3. Fixed per adapter and mode, never per request.                                                                                                                                                                                           |
| `prepare(payload)`        | pure                  | Validates and normalises the payload. Returns the canonical payload, the snapshot schema id and the **target** (`{ host, url }` or none). No I/O.                                                                                                           |
| `estimate(prepared)`      | no mutating call      | Returns the cost estimate that the budget hold uses: `known` (integer micro-units, currency, `basis`: `server_cap` when the adapter computes a bound, `customer_estimate` when it is the customer's declared figure) or `not_applicable` with a fixed note. |
| `execute(ctx)`            | managed only          | Makes **exactly one** mutating call and never retries it. Returns `succeeded`, `failed` (certainly not applied) or `unknown` (may have been applied). Same rule as `CmsWriter.publishPost` (rule 5).                                                        |
| `observe_result(ctx)`     | read-only             | An independent read of the effect by Levyrail. Returns `present` (with evidence and, if any, the `external_action_id`), `not_seen` or `inconclusive`. `not_seen` never proves that nothing was written (ADR-001c §1).                                       |
| `verification_plan(snap)` | pure                  | The verifier checks to run for this snapshot (§2.6). Empty when the adapter cannot verify.                                                                                                                                                                  |
| `report_cost(ctx)`        | after a managed write | The cost of the execution as Levyrail measured it (provider id, provider request id, usage or amount), or `not_applicable`. In delegated mode the customer reports cost through the result report (ADR-007 §2.6); this method is not called.                |

Rules for every adapter:

- **Tenant.** Every call receives the org and the target from the stored action, never from a
  request body. Secrets are named by `credential_ref` and resolved on the server (rules 2, 16).
  For a managed WordPress site (issue #130 item 1, migration 0104) the credential is the site's
  own sealed row (`cms_site_secrets`), bound to its org, its site and the host of its `base_url`,
  and decrypted on the server; it is resolved by site, never by a name. `credential_ref` then
  names only the environment fallback (`LEVYRAIL_CRED_<ref>`), which is used only with
  `LEVYRAIL_ENV=development` and only for a site that has **no** sealed row. On staging and in
  production a site without a sealed row has no credential: the adapter
  answers `credential_not_found` and nothing is sent, also when the variable is set (amended, accepted by
  the maintainer, 31/12/2026). A row that exists and does not open fails the action and nothing is
  sent: the fallback is never used in its place.
- **No transaction is open during any adapter call** that touches the network (ADR-001c §2).
- **Bounded network.** Every outbound read goes through the bounded fetch (timeout, body cap,
  redirect limit, private / loopback / link-local / metadata addresses refused; ADR-001 §8,
  ADR-001c §4) and through a queue with a concurrency limit.
- **Fixed error codes.** Adapters return codes from a closed list; provider text is never
  copied into a stored row or an API answer.

### 2.3 Capabilities

`capabilities` is `{ execute, observe, verify, report_cost }`, each a boolean:

| Capability    | Meaning                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------- |
| `execute`     | Levyrail can perform the action itself (`execute` exists). Required for `managed`.             |
| `observe`     | Levyrail can read the effect back (`observe_result` exists).                                   |
| `verify`      | A verification plan exists whose checks can end in `VERIFIED` with stored evidence (rule 6).   |
| `report_cost` | Levyrail can measure the cost itself. `false` means the receipt shows only what was self-told. |

Adapters of the beta:

| Adapter                        | Modes               | execute | observe         | verify          | report_cost |
| ------------------------------ | ------------------- | ------- | --------------- | --------------- | ----------- |
| `cms.publish_post` (WordPress) | managed (demo only) | yes     | yes             | yes             | no ¹        |
| `http.request`                 | delegated           | no      | if a check is ² | if a check is ² | no          |
| `custom.*`                     | delegated           | no      | no              | no              | no          |

¹ A publish has no per-post fee; the receipt line stays `not_applicable` / `no_per_publish_fee`.
² When the proposal declares a verification check (§2.6); otherwise the result is self-reported.

A capability that is `false` is shown as such on the receipt (ADR-007 §2.7): a self-reported
outcome is never displayed as observed or verified.

### 2.4 WordPress is adapter #1: wrapped, not rewritten

- `packages/cms-wordpress` keeps its code, ports and tests. A thin adapter
  (`cms.publish_post`) maps: `prepare` → the existing normalisation and
  `levyrail.cms_publish.v1` snapshot; `estimate` → `not_applicable`; `execute` →
  `CmsWriter.publishPost`; `observe_result` → `CmsReader.readPost` (the reconcile read);
  `verification_plan` → `rest_readback` + `public_url`.
- The worker calls the registry instead of the WordPress package. Phases, claim fencing, lease
  expiry and the reconcile schedule (ADR-001a, ADR-001c) are unchanged.
- **Behaviour and tests of LEV-002 and LEV-003 stay as they are.** No existing test file is
  edited (rule 9); the wrapping PR is green on the unchanged suite or it is wrong.
- `publish_attempts` stays the attempt record of this adapter. A generic attempt table for a
  second managed adapter is not built now: the beta has one managed adapter, and in delegated
  mode the attempt record is the execution token (ADR-007 §2.3).

### 2.5 Canonical identifiers

These names are used in the database, the API, events and the receipt. No column is renamed.

| Identifier           | What it is                                                                                                                                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action_id`          | `actions.id` (UUIDv7). Joins policy decision, hold, approval, token, report, verification, cost and receipt.                                                                                                            |
| tenant               | `org_id` = the **client** org (ADR-001 §2). The API's `client_id` is the same value. The agency is the parent org. Columns stay `org_id`; there is no `tenant_id` column.                                               |
| `budget_id`          | `budgets.id`.                                                                                                                                                                                                           |
| `policy_version`     | The integer version of the org's policy that decided the action, or null when no policy existed (ADR-008 §2.2).                                                                                                         |
| `provider_id`        | The external system that was called or charged, `^[a-z0-9][a-z0-9._-]{0,62}$` (`anthropic`, `wordpress`, `openai`, …). The existing `provider` columns hold this value.                                                 |
| `external_action_id` | The id the external system gave the effect (post id, message id, …): text, 1–255 characters, optional. Told by the adapter, or by the customer in delegated mode. Information, never a key and never proof of anything. |
| `receipt_id`         | `rcpt_<action_id>`. One receipt per action; a receipt is a projection read in one snapshot, not a stored row. The random `public_id` of a published receipt (LEV-005 spec §3.2) is a different thing and is unchanged.  |

### 2.6 Verification checks

- `verification_results.check` is checked by format (`^[a-z][a-z0-9_]{0,63}$`); the list of
  checks is a registry in code, like action types. Beta checks: `rest_readback`, `public_url`
  (both existing), `http_check` (generic: an anonymous GET of a declared public URL with
  declared expectations) — their exact evidence shapes are in the LEV-013 spec.
- **What is verified is what was approved.** A delegated proposal that wants verification
  declares the check and its expectations in the payload. They are part of the snapshot, so the
  approver sees them and they cannot change after approval (rule 4).
- The rules of ADR-001c §3 apply to every check: `VERIFIED` only when every planned check
  passes and every evidence row is stored; `FAILED` only on positive evidence of a wrong
  result; anything else is `UNKNOWN`. An empty plan never produces `VERIFIED`: verification
  stays `NOT_CHECKED`.

### 2.7 Actions that have no CMS site or draft

`actions` gains one core discriminator, `target_kind`, which names the **shape of the target
binding**, not an adapter:

| `target_kind` | `site_id`, `post_id`, `draft_version`, `source_draft_digest` | `workflow_id` |
| ------------- | ------------------------------------------------------------ | ------------- |
| `cms_post`    | all `NOT NULL` (as today)                                    | `NOT NULL`    |
| `generic`     | all `NULL`                                                   | optional      |

- The four CMS columns and `workflow_id` become nullable; a `CHECK` enforces the table above.
- **Existing rows stay valid without being touched.** `target_kind` is added with the constant
  default `cms_post`, so PostgreSQL fills old rows from the catalogue: no row is rewritten, no
  row trigger fires, no `UPDATE` runs. **The default stays** (corrected with migration 0024):
  existing inserts keep producing a `cms_post` row, and because a `cms_post` row must carry all
  CMS columns, a generic row still has to say `generic`.
- `actions_one_open_per_post` (one open action per site and post) is unchanged and keeps
  applying to `cms_post` rows.
- A `generic` action's target is not a column. It is the `target` object inside the snapshot,
  produced by the adapter's `prepare`, and that is what policy conditions read (ADR-008 §2.3).
- **Append-only is not broken.** `action_events`, `action_snapshots`, `approvals` and
  `publish_attempts` get no change to existing rows. New nullable columns on these tables are
  catalogue-only additions. `guard_actions` keeps refusing every update except the state
  columns written by the event trigger.
- `workflows` is unchanged: it stays the WordPress run (site + draft). A generic action needs
  no workflow in the beta.

### 2.8 Snapshot and digest for a generic payload (rule 4)

- `cms_post` actions keep `levyrail.cms_publish.v1` byte for byte; stored hashes stay valid.
- `generic` actions use **`levyrail.action.v1`**:

  ```jsonc
  {
    "schema": "levyrail.action.v1",
    "action_type": "http.request",
    "execution_mode": "delegated",
    "org_id": "…",
    "client_id": "…", // = org_id
    "agent_id": "…",
    "payload_schema": "levyrail.http_request.v1", // named by the adapter
    "payload": {/* canonical payload from prepare(), verification checks included */},
    "target": { "host": "api.example.com", "url": "https://api.example.com/v1/orders" }, // or null
    "estimate": {
      "state": "known",
      "amount_micros": "250000",
      "currency": "USD",
      "basis": "customer_estimate",
    },
    "expires_at": "…",
  }
  ```

- **Digest** = SHA-256 of the RFC 8785 (JCS) serialisation, lowercase hex — the existing
  `jcsSha256`. The version is the `schema` string, stored in `actions.snapshot_schema`. A change
  to the fields or to the normalisation is a new schema id (`…v2`), never a silent change; old
  actions keep the schema they were hashed with.
- **Canonical payload rules** (enforced by the core before the adapter sees the payload):
  JSON objects, arrays, strings, booleans and null; numbers only as integers within
  ±(2^53 − 1), anything else as a string (amounts of money are always strings, rule 1); every
  string and key valid Unicode with at most 64 combining marks in a row (28/12/2026), normalised
  to NFC; no duplicate key after normalisation; depth
  at most 16; canonical size at most 64 KiB. A violation is `422`, never a best-effort repair.
  No string or key of the built snapshot holds U+0000, which PostgreSQL cannot store (W2-2): it
  is checked after the adapter (an adapter may refuse it first with its own code) and before
  anything is written, and is `422 invalid_payload` too.
- The estimate is inside the snapshot: an approver approves the cost figure too, and a
  different estimate is a different proposal.
- The server computes the hash; a client never has to. Approve sends back the hash that was
  displayed, as today.
- **Fingerprint** (ADR-001 §5) of a generic propose: `jcsSha256` of
  `{ type, execution_mode, payload, estimate }` after the same normalisation; ids, `expires_at`
  and timestamps excluded. Same key and fingerprint → the existing action; same key and another
  fingerprint → `409 idempotency_key_mismatch`.

## 3. Rejected

- **Keep the type list in the database** (extend the `CHECK` per adapter): every adapter would
  need a migration and the core would know adapter names.
- **A free-form type with no registry:** nothing would validate a payload, and the snapshot
  would hash whatever arrived.
- **Rewrite the WordPress path on a new generic executor:** it would discard the reviewed
  recovery behaviour of LEV-003 for no gain in the beta.
- **A separate `generic_actions` table:** two state machines, two event logs and two receipts
  to keep equal; every invariant would need proving twice.
- **Rename `org_id` to `tenant_id`:** touches every table, policy and test for a word.
- **Hash the raw request body:** not stable across clients and encodings; rule 4 needs one
  canonical form.

## 4. Effect on the hard rules

| Rule                  | Effect                                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 (money)             | Estimates are integer micro-unit strings in the snapshot; no number type for money in a payload.                                                   |
| 2, 16 (tenant)        | Adapters get org and target from the stored action. No new table here; ADR-007 and ADR-008 tables follow the RLS pattern.                          |
| 3 (events)            | Unchanged. Adding nullable columns does not touch existing rows.                                                                                   |
| 4 (approval binding)  | Extended to any payload: `levyrail.action.v1`, JCS, versioned schema id; estimate, target and verification checks are inside the hash.             |
| 5 (no resend)         | Stated in the interface: `execute` is one call, `unknown` is a result, recovery is `observe_result` (read-only).                                   |
| 6 (verified)          | `VERIFIED` only from a verification plan with stored evidence; an empty plan stays `NOT_CHECKED`; capabilities that are missing are shown as such. |
| 7 (cost values)       | `estimate` names its basis; a customer's figure is never shown as a server cap.                                                                    |
| 8 (ADR before change) | This ADR. The public shapes follow in C3's API spec before code.                                                                                   |
| 9 (tests)             | LEV-002/003 tests are not edited.                                                                                                                  |

## 5. Acceptance tests

Real PostgreSQL, two tenants and two sites wherever tenant data is touched.

1. **Old rows.** A database migrated from 0023 with `cms.publish_post` actions in every state:
   after 0024 each row has `target_kind = 'cms_post'`, the same snapshot hash, and the whole
   LEV-002/003 suite passes unchanged.
2. **Format only.** The database accepts `social.post` and `custom.x` and refuses `Publish`,
   `cms.` and `a.b.c`; no constraint lists type names.
3. **Shape.** A `generic` row with a `site_id`, or a `cms_post` row without one, is refused.
4. **Registry.** Propose with an unregistered type → `422 unknown_action_type`, nothing written;
   `custom.anything` is accepted in delegated mode and refused in managed mode.
5. **Digest.** The same payload with different key order, and with NFC versus NFD strings, gives
   the same hash; a changed value, target, estimate, verification check or `expires_at` gives
   another hash. A float, a duplicate key after NFC, depth 17 and 64 KiB + 1 are each `422`.
6. **Binding.** An approval of hash H does not authorise a snapshot with hash H′ (existing
   deferred trigger, now for a generic action).
7. **Wrapping.** With `wordpress-fake`: the timeout case of LEV-003 through the registry still
   ends with a write counter of 1.
8. **Capabilities.** A `custom.*` action never reaches `VERIFIED` and its receipt never shows an
   evidence level above self-reported.
9. **Tenant.** An adapter call for tenant A's action never receives tenant B's site, target or
   credential reference (two tenants, two sites).

## 6. Expected migration (0024, shared with ADR-007 and ADR-008)

- `actions`: drop `actions_type_known`, add the format check; add `target_kind`
  (`cms_post` | `generic`, constant default `cms_post`, kept);
  make `workflow_id`, `site_id`, `post_id`, `draft_version`, `source_draft_digest` nullable; add
  the shape check of §2.7; update `guard_actions` and `check_refs_same_org` use for the nullable
  references (NULL-safe, checklist item from escape #161).
- `verification_results`: replace the check-name list with the format check. The rule of 0015
  that `VERIFIED` needs a passing `rest_readback` and `public_url` row is **not** changed by
  0024; turning it into the verification plan of §2.6 is LEV-013's migration. Until then a new
  check name cannot produce `VERIFIED` (fail closed).
- No change to `action_snapshots`, `approvals`, `publish_attempts`, `workflows`, `cms_*`.
- Reversible only before generic rows exist; after that it is forward-only, like every
  migration here.

## 7. Amendment A1 (accepted 26/12/2026): a check of the action's own target

- Status: **Accepted**. The maintainer approved the four points of levyrail-ops #5 8091638379
  (8091841592), and by name the exact host name of item 1 and the end of public pages of item 6
  (8092487152). Raised by the Fable audit, round 2, row 12
  (findings F12-1 and F12-2, levyrail-ops #2 8091324696); the rule put to the maintainer is
  levyrail-ops #5 8091638379.
- Amends: §2.3 (footnote ²), §2.6 and §4 (rule 6) of this ADR, and ADR-007 §2.4 item 1, **for
  `http.request` only**. The connector adapters (ADR-019, ADR-037, the F1 spec) read the
  provider's own object, named by the approved snapshot, with the org's read-only key. Their
  check is not chosen by the agent, so they are not changed here.

### 7.1 Why

- **F12-1.** For `http.request` the agent writes `verification.url` and `expect` itself. `prepare`
  asks only for a public DNS name and a status of 200 to 299. The URL has no relation to
  `payload.url`, and body expectations are optional. A pass of any static page then makes the
  action `VERIFIED` / `verified`, with a publishable receipt. That claims a verification the read
  cannot give (hard rule 6). §2.6 says the approver sees the check, but the chat message does not
  show it (`packages/notify/src/message.ts`).
- **F12-2.** The same check is the observation of ADR-007 §2.4 item 1. A token that expired
  unused, or one revoked by the kill switch, leaves the action `UNKNOWN`. A pass of that read
  then makes it `SUCCEEDED` (source `reconcile`) and `VERIFIED`, so an action nobody ran can be
  "verified". A late result report does not stop this: it is stored, and it queues the same
  observation (ADR-007 §2.5).

### 7.2 Decision

1. **An eligible check.** The `http_check` of an `http.request` is eligible when both hold:
   - **The host name matches.** The host name (`URL.hostname`, without the port) of
     `verification.url` equals that of `url`. Both are canonical `href`s from `prepare`: lower
     case, IDN as punycode. They are compared after removing one trailing dot. The compare is
     exact: `www.example.com` is not `example.com`. The port is not compared: whoever controls a
     host name controls each of its ports, so a port adds no binding. A check of `url` itself is
     allowed, since Levyrail only sends an anonymous `GET` of it.
   - **The content is named.** `expect` declares `body_contains`, `body_sha256` or both. A
     status alone does not say what was read.

   A `url` on an IP address, `localhost` or a single-label host can never have an eligible
   check, because `verification.url` must be a public DNS name. Such an action is
   self-reported only.

2. **An ineligible check is accepted, not refused.**
   - `prepare` accepts it under today's rules (the shape, the public DNS name, the status range),
     so a working integration does not break and the API has no new error. It stays in the
     payload and the snapshot hash (rule 4), and the approver sees it (item 4).
   - Its **stored plan is empty**. `planned_checks` is written at propose and never rewritten
     (migration 0034). So verification stays `NOT_CHECKED`, `evidence_level` stays
     `self_reported` (no observation is queued with an empty plan), and the receipt is not
     publishable.
   - The reason is shown in `verification.check_ineligible`, one of `check_not_on_target` or
     `check_status_only`. It is computed from the snapshot by the rule in force; it is null when
     no check is declared, when the check is eligible, and when the content is erased. It is
     additive and optional, absent on an older answer and read as null. It is not part of the
     signed payload (ADR-018), so no signature changes.
   - The receipt contract's rule "a generic action plans the `http_check` its snapshot declares"
     becomes:
     - no check declared: `[]`;
     - an eligible check declared: `["http_check"]`;
     - an ineligible check declared: `[]` for an action proposed under this rule, or
       `["http_check"]` for one proposed before it;
     - `check_ineligible` is non-null exactly when a declared check is not eligible and the
       content is not erased.
3. **Leaving `UNKNOWN`, `http.request` only (amends ADR-007 §2.4 item 1).**
   - An observation may make the action `SUCCEEDED` only when a result report with outcome
     `unknown` was accepted **while its token was live**: `execution_reports.late = false`. That
     is, the agent said it called and could not tell the outcome. Said the other way: once the
     execution went `UNKNOWN` by `token_expired` or `token_revoked`, no observation makes it
     `SUCCEEDED`, whatever is reported later. The database refuses that transition (C1's
     migration).
   - In every other case a `present` read changes nothing: the token expired with no report, a
     late report (`late = true`, which also covers a token revoked by the kill switch, since
     `late` is true once `revoked_at` is set), or a token that was revoked. The read is stored as
     an `action_observations` row with result `present` and its evidence. No further reconcile
     job is scheduled, so `manual_check_required` is true and a person decides (`confirmed_executed`
     or `confirmed_not_written`, ADR-007 §2.4 item 2, unchanged). Verification does not run on it,
     and `evidence_level` is `self_reported`.
   - A token that was never used does not prove that nothing ran, since a delegated agent can
     call its target without it. That is why the read informs and does not decide.
   - The stored observation is not on the receipt yet. Showing it to the person who decides is an
     additive field for January (C3 contract, C1 builder).
4. **The approver sees the check.** Every surface that asks a person to approve an
   `http.request` shows the check URL and each declared expectation: the dashboard, the e-mail
   and every chat message (Slack, Telegram, Teams, Discord). For an ineligible check it adds
   "This check cannot verify the action: <reason>." A surface that cannot show the check offers no
   approval buttons.
5. **Words.** Each sentence that claims more than this is corrected by its owner before the
   deploy, and C9 reads the changes:
   - `apps/web/src/evidence.ts` ("Levyrail saw the outcome of its own call");
   - the verified badge;
   - the pack summary ("Levyrail read the result itself", `apps/worker/src/evidence-pack-summary.ts`);
   - `docs/integrations/quickstart.md` and the SDK READMEs: their example checks `www.example.com`
     for an action on `api.example.com`, which is now ineligible;
   - the public pages of `infra/landing` (C6): the home page FAQ ("an independent read of the
     result at the source, for example a public page you named") and `how-it-works` ("Levyrail
     reads a public HTTPS page you name") say "a page on the action's own site", and claim no
     more than §7.3 allows.

   For an `http.request`, `verified` says what was read: "Levyrail read <host> and found the
   declared content". It never says that Levyrail made the call or saw it being made.

6. **Older actions.** Events are append-only (rule 3), so nothing recorded is rewritten.
   - `planned_checks` stays as stored. The worker runs a check only when the plan computed now
     from the snapshot equals the stored one (`apps/worker/src/verify/run.ts`,
     `apps/worker/src/observe.ts`). An action proposed earlier with an ineligible check is
     therefore no longer read, and stays as it is.
   - The receipt builder keeps showing the stored plan; showing `[]` would break every older
     `VERIFIED` receipt against the contract. `check_ineligible` can stand beside
     `planned_checks: ["http_check"]` and a recorded `VERIFIED`.
   - Public eligibility (API spec §6.6, read again at every public read) adds that a generic
     action's `http_check` must be eligible. An older `VERIFIED` `http.request` with an
     ineligible check then stops being public: its page and badge are the generic `404`. Its
     private receipt, the dashboard, the counts, and the packs and signatures already issued keep
     the recorded verification.

### 7.3 What it does not close

Same host with `body_contains` still passes on content that was there before the action (for
example a short common string on the home page). The rule removes the unrelated page and the
status-only read, and it stops an unproven `UNKNOWN` from becoming verified. It does not prove that
this request made the content. Binding the read to the time and the object of the action is
January work. Until then the public words of item 5 claim only what was read.

### 7.4 Effect on the hard rules

- **Rule 4:** unchanged. The check stays inside the hash, and eligibility is computed from the
  snapshot.
- **Rule 5:** unchanged. Nothing is resent. Item 3 removes ways out of `UNKNOWN` and adds none.
- **Rule 6:** narrowed for `http.request`: `VERIFIED` needs a read of the action's own host with a
  content expectation. §7.3 states what remains.
- **Rules 2 and 16:** unchanged. Eligibility reads only the action's own snapshot.

### 7.5 Acceptance tests (red before, green after)

Real PostgreSQL, two orgs and two sites.

1. **Another host.** An `http.request` whose `verification.url` is on another host: `201`, stored
   plan `[]`, `NOT_CHECKED`, `check_ineligible: check_not_on_target`. The worker never reads that
   URL, and the receipt is not publishable.
2. **Status only.** The same host with a status-only `expect`: as 1, with `check_status_only`.
3. **Eligible.** The same host with `body_contains`: plan `["http_check"]`, and a pass is
   `VERIFIED` / `verified`, as today.
4. **Expired, revoked or late.** A delegated `http.request` with an always-passing eligible check
   stays `UNKNOWN` with `manual_check_required` in each of these cases: its token expires unused;
   its token expires and a late report follows; the kill switch revokes it, with or without a
   report afterwards. An `action_observations` row with result `present` is stored. C10's two
   tests are the base.
5. **Live `unknown` report.** A report of `unknown` while the token was live, then a `present`
   read: `SUCCEEDED` by `reconcile`, then verified, as today.
6. **Chat message.** The chat message of an `http.request` shows the check URL and expectations,
   and the sentence of item 4 for an ineligible check.
7. **Older action.** An older `VERIFIED` action with an off-target check: its public receipt is the
   generic `404`. Its private receipt is valid against the contract and shows the stored plan,
   the recorded verification and `check_ineligible`.
8. **Connector unchanged.** A connector adapter (a Stripe refund) still leaves `UNKNOWN` by
   observation after an expiry.

### 7.6 Owners and gates

- **C3** (gate C14): this text, the API spec (§4.11, §6.6), the contract field and the refine of
  item 2, and the quickstart.
- **C1** (gate C4): `prepare` and `verification_plan`, the reconcile rule of item 3 (function and
  migration), public eligibility, and the receipt builder's field.
- **C5 with C2** (gate C14 for C2's part): the approval surfaces of item 4.
- **The owners of the words, and C16 and C11 for the SDK READMEs** (C9 reads): item 5.
