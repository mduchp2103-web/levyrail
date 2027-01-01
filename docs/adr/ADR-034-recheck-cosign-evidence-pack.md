# ADR-034 — Re-checks at 7 and 30 days, confirmations by agency and client, and the evidence pack

- Status: **Accepted** on 23/12/2026 (levyrail-ops #4, 7987562826); §8 records the maintainer's
  decisions, one of which changes §2.4. §9 (the client's channel) is accepted by the
  maintainer, 31/12/2026. Proposed on 23/12/2026. This is pre-debut must-haves 5, 6 and 7
  (levyrail-ops #4, 7886360251).
- Date: 2026-12-23
- Ticket: pre-Product-Hunt items 5 (re-check), 6 (co-signed receipts) and 7 (evidence pack) · hard
  rules 2, 3, 5, 6, 7, 10 and 16
- Builds on:
  - ADR-032 (verify only): a re-check **is** a verification;
  - ADR-018 and ADR-018a (signed receipts, the signer) and ADR-023 (anchoring);
  - ADR-005 §12 and ADR-017 (an agency's clients are child orgs of its account org);
  - ADR-031 and api-spec §6.6 (publication and the public receipt).
- Depends on must-have 4's ADR (dual anchoring: the RFC 3161 timestamp on the day's root, its owner
  to be named). This ADR only gives the timestamp token its place in the pack (§4).
- Amends, once accepted (§7): ADR-032 §3.3, §3.4, §3.6 and §3.9; ADR-018 §2 (a third payload
  schema); ADR-018a §2.5 (two builders); ADR-023 §2.1 and §4.1 (a third leaf source); api-spec §6.6
  (the pack's public route); ADR-017 §2.2 (the new routes' rows).
- Amended: 24/12/2026, §4.2: the exact form of `manifest.json` (four meaning codes added for the
  files §4.2 lists without one) and of the `levyrail.evidence_pack.v1` payload, a third signed
  list, `private_withheld`, and the verifier's steps and results. No route changes; the manifest
  store (C1, §7 item 3) holds three audience values.
- Owners:
  - **C3:** this spec, the contracts, the OpenAPI, the pack's manifest format, the verifiers' checks
    of the new schemas, and the SDK, MCP and n8n methods;
  - **C1:** the tables, RLS and database functions, the re-check scheduler, the signer jobs and the
    pack builder (all in the worker);
  - **C2:** the routes (C3 writes their spec);
  - **C5/C8:** the receipt page's history and confirmation parts, and the client's link page;
  - **C13:** gates the signing, timestamp and anchoring claims, and writes no product code.
- Amended (accepted by the maintainer, 31/12/2026): §3.2, `target_host` on the client's link page,
  for `cms.publish_post`.
- Signing amendment (§7 item 2, 25/12/2026): ADR-018's header lists `levyrail.confirmation.v1`
  and `levyrail.evidence_pack.v1`; ADR-018a §2.5 their builders, queues and stores; ADR-023 §2.1
  the confirmation leaf and §4.1 `levyrail.verification_anchor.v1` and
  `levyrail.confirmation_anchor.v1`. Here: §3.2's answers, the token's form, the client's
  withdrawal and the read path; the tests in §6 items 11 to 13.
- Amended (accepted by the maintainer, 31/12/2026): §3.2 and §6 item 11, the agency's confirmation
  names the receipt version the person saw.

## 1. Context

Three must-haves extend one receipt over time and to more readers:

- **5, re-check:** "Re-check after 7 days (30 days follows). Detects a removed post, edited content
  or a reversed refund. The original receipt never changes; a re-check is a new linked record."
- **6, co-signed receipts:** "the agency and its client confirm on the proof page."
- **7, evidence pack:** "receipt, eIDAS token, inclusion proof, snapshot at check time, re-check
  history. Checkable with the EU DSS validator."

What exists today:

- A receipt is read once, when the action is verified. Nothing reads it again.
- Nobody but Levyrail signs anything about it.
- A reader can fetch a public receipt and check its signature and anchor with the open verifiers,
  one file at a time.
- **Clients:** an agency's clients are child orgs (`kind = 'seller'`) of one account org
  (ADR-005 §12, ADR-017 §1). A receipt belongs to the client org. A person of the agency is the
  account org's holder (`holder_person_id`, ADR-017 §2.5), or, once ADR-017a adds them, has a
  `users` row in the account org; either way they have a row in each client org they work on.
  (Amended 25/12/2026: no `users` row exists in an account org today, ADR-017 §2.1.)

## 2. Re-checks (must-have 5)

### 2.1 A re-check is a verification

A re-check reuses ADR-032's machinery: one new `verifications` row, with the same verdicts, judge,
evidence store and anchor, and its own `levyrail.verification_receipt.v1`. Nothing about the
original changes: not its row, its verdict, its receipt or its JWS bytes.

**Eligible originals** (read at the due time):

| Original                                                                        | `expected` from                     | `since`, and `since_by` on the receipt                 | Object id given to the judge                                                 |
| ------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| A **delegated action**, latest verification `VERIFIED` through `connector_read` | the action's `action_snapshots` row | the execution token's issue time; `since_by: "token"`  | the id the agent reported (`execution_reports`), as the original read got it |
| A **verification**, `VERIFIED`, tier `full`                                     | the first verification's `payload`  | the first verification's `since`; `since_by: "caller"` | the first verification's `object.id`                                         |

**Not re-checked in this version:**

- **Managed actions** (the WordPress `cms.publish_post` demo). They have no execution token, and
  their checks are `rest_readback` and `public_url`, not a connector judge. Re-checking them needs
  its own read and verdict table. That is a follow-up amendment, after the managed adapter's owner
  (C1) states the read; §8 asks whether it is wanted before the debut.
- **Lite verifications.** Their payload is gone after the verdict (ADR-032 §3.5). The caller may
  send a new verification.
- **Reverse types** (`notion.archive_page`, `slack.delete_message`, `shopify.unpublish_*`): ADR-032
  §3.2 makes them `type_not_verifiable`.
- **Originals undone through Levyrail** (ADR-020): the undo is the org's own change, not drift.
- **Originals of an erased org:** the scheduler stops before reading when the org's erasure marker
  exists (ADR-010 §2.1).

### 2.2 The same object, or a replacement

A re-check must read the **same** object, not merely one that matches.

1. The judge gets the object id the original read got (the table above). For Notion that is the
   page id the agent reported, so `canonicalId()` reads it as it did the first time.
2. After the judge passes, the worker compares the re-check's evidence `object_id` with the
   original's. They differ when the object was deleted and made again: Notion's evidence id is
   `<id>@<created_time>`, and a Shopify item found by handle has a new id. Then the verdict is
   `MISMATCH` with the new code **`object_replaced`** (an amendment of ADR-032 §3.3: a `MISMATCH`
   code).
3. For "found by key" types the judge still searches by the key. Step 2 is what catches a
   replacement.

### 2.3 The row: amendments of ADR-032 §3.6 and §3.9

- **The link, two columns** (rule 2 needs a foreign key for each):
  - `rechecks_action_id` and `rechecks_verification_id`, each nullable with a same-org composite
    foreign key;
  - a check that at most one is set;
  - `recheck_due`: `7d` or `30d`, set exactly when one of the two is set.
- **The receipt:**
  - `rechecks_of` stays (a UUID or `null`);
  - `rechecks_kind` is added (`action`, `verification` or `null`);
  - `recheck_due` is added (`7d`, `30d` or `null`);
  - `since_by` takes `"token"` as well as `"caller"`.
- **The fields a scheduler-made row has:**
  - `org_id`: the original's;
  - `agent_id`: the original's agent, so that agent's key may `GET` it under spec §1.4. It is
    `null` when the original was made by a person;
  - `api_key_id` and `created_by_user_id`: `null`;
  - `idempotency_key`: `recheck:<kind>:<original id>:<due>`;
  - `tier: "lite"` (its `PENDING` is final, §2.5), `wait: "async"`, `external: null`;
  - `expected_sha256`: computed as ADR-032 §3.5 from the payload of the table in §2.1;
  - `payload`: copied from the original's source, then cleared with the verdict, as ADR-032 §3.5
    says.
- **Unique keys:** `(rechecks_action_id, recheck_due)` and `(rechecks_verification_id,
recheck_due)`, so each due time runs once.
- **Duplicates:** ADR-032 §3.4 already leaves a verification's own `rechecks_of` chain out. Siblings
  are left out too: the 7-day and 30-day re-checks of one original never mark each other
  `duplicate_of`.
- **Evidence:** it goes in `verification_checks` (ADR-032 §3.9), so the "used once" key of F1 §4a.3
  never fires.

### 2.4 When

- **Due times:** 7 and 30 days after the original's verdict time. That is `decided_at` for a
  verification, or the `checked_at` of the action's latest `VERIFIED` verification.
- **Which plans (§8 point 1, as decided):** the 7-day re-check runs for every plan. The 30-day
  re-check runs only for an org whose plan has the entitlement `recheck_30d`, which only paid plans
  have. It is checked when the scheduler writes the row: an org without it gets no 30-day row and
  no `recheck_skipped` event. Nothing is charged for it yet; the entitlement only gates it.
  A plan change between the two due times counts at the 30-day due time: the row follows the
  plan the org has when the scheduler would write it.
- **The scheduler** (C1) runs every 5 minutes. For each original past a due time with no row for
  it, it writes the re-check's row, its event and its job in one transaction (rule 3). It writes at
  most `LEVYRAIL_RECHECK_RATE` rows per run (default 200), oldest due first.
- **Late, never early.**
  - A re-check may run up to 24 hours late. The receipt's `checked_at` says when it really read.
  - Past 24 hours, the scheduler writes no read. It writes a `verify_only.recheck_skipped` event on
    the original's ledger with the reason, and the history (§2.6) shows "Re-check after 7 days: not
    run".
  - If a late 7-day re-check would run after the 30-day due time, it is skipped the same way and
    only the 30-day one runs.
- **Each due time runs once,** by the unique keys of §2.3. A re-check that ends without drift
  (§2.5) is not run again.
- **"Re-checks on"** is read at the due time, from the org's setting. Whether it is on by default is
  a maintainer decision (§8).
- **Rule 7:** re-checks are reads with a declared cost of `0`, and do not count on the org's quota
  (ADR-032 §3.8).

### 2.5 Drift: an explicit list

A re-check has **drifted** when its verdict and code are on this list:

| What happened at the source                                                                 | Verdict and code                                                                                           |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| The object was removed, or the account lost access                                          | `NOT_FOUND`: `item_not_found`, `page_not_found`, `reported_not_in_channel`, `reported_not_in_payment`      |
| The object was deleted and made again                                                       | `MISMATCH`: `object_replaced` (§2.2)                                                                       |
| A compared field was edited                                                                 | `MISMATCH`: `title`, `text`, `properties`, `author`, `amount`, `currency`, `wrong_parent`                  |
| The status changed (a product unpublished, a Notion page moved to trash, a refund reversed) | `MISMATCH`: `status`                                                                                       |
| A Shopify article was unpublished                                                           | `PENDING`: `not_published`. On a re-check this is drift, not "not decided yet": the original was published |
| A refund that was settled now reads as pending                                              | `PENDING`: `pending`                                                                                       |

Every other result is **not drift**:

- **`VERIFIED`** means "still as verified, for the fields the first check compared". The judges
  compare only their planned fields: Notion's title and properties, Shopify's title and status, a
  refund's amount, currency and status. An edit outside those fields is not seen, and the text
  never says "unchanged".
- **Any other code is `recheck_failed`**: `provider_unavailable`, `read_failed`, no credential,
  `payload_gone`, and the rest of ADR-032's `UNVERIFIABLE` row. Such a re-check says only that the
  re-check could not read the source.

What a drifted re-check sets:

- **The webhook:** `verify_only.completed` carries `drifted: true`, or `recheck_failed: true`
  (ADR-032 §3.5, amended to add `recheck_failed`). It is sent once per re-check.
- **The dashboard** shows it (C5/C8).
- **The words:** "changed since it was verified", and never "the agent lied". An edit by a person
  is drift too.
- **No re-check ever "fixes" anything.** It writes nothing at the source (rule 5).

### 2.6 What the owner sees

The original's private receipt page gains a **history**, below the original and never in its place:

```
Verified 2026-12-23 09:14 UTC  (this receipt)
Re-checked after 7 days, 2026-12-30 09:20 UTC: still as verified (the fields first checked)
Re-checked after 30 days, 2027-01-22 09:15 UTC: changed since it was verified (the title differs)
```

- Each line links the re-check's own receipt, whose signature a reader checks separately.
- The list itself is Levyrail's, from its links. No signature covers the list. The page says so in
  one line: "Each re-check is signed on its own; the list is Levyrail's."
- **Public pages show no re-checks in this version.** A re-check is a verification receipt, and
  ADR-032 §3.6a (amended 25/12/2026) keeps a re-check off public pages: only a verification that
  is not a re-check may be published.
- **Publication:** drift does not change an action's publication. Eligibility (api-spec §6.6) is
  about the original's own checks, and the original is unchanged.

## 3. Confirmations by agency and client (must-have 6)

### 3.1 What a confirmation is, and what it is not

A **confirmation** is a person's statement, recorded and signed by Levyrail: "I have seen this
receipt, and I confirm it as the agency" or "… as the client".

- **It is not a signature by that person,** in any legal sense, and not an eIDAS signature. The
  person holds no key; Levyrail records and signs. The product says "confirmed", never "signed by",
  "approved" or anything with a legal, tax or compliance meaning (rule 10).
- **It adds no verification.** The verdict comes only from the source read (rule 6). An unverified
  receipt cannot be confirmed (§3.2).
- **The word "co-signed"** stays as the feature's name in plans. A real co-signature by the
  person's own key (a passkey) is a maintainer decision (§8).

### 3.2 Who confirms

**What can be confirmed:** an action receipt or a verification receipt that is `VERIFIED` and
signed. Anything else is `409 not_confirmable`.

The two roles come from the receipt's org, which is always a client org (§1):

- **As the agency:** a person (one `person_id`) who, both read at each call (amended 25/12/2026):
  - is the **account org's** holder (`organizations.holder_person_id` of the client org's parent,
    ADR-017 §2.5), or has a `users` row there with `removed_at IS NULL` (ADR-017a), and
  - has a `users` row in the client org with the role `approver` or above (ADR-017 §2.2) and
    `removed_at IS NULL`.

  One database function, `confirmation_agency_person`, decides this; every route and function of
  this section calls it. The client's own staff, who are neither, cannot confirm as the agency. A
  person who stops being the holder, or is removed from the account org, loses this at the next
  call, even with the client row kept.

- **As the client:** through a link e-mailed to the client org's confirmation address (below). It
  needs no account and no login.
  - The client is never named in a request. It is the receipt's own org, so a receipt of client A
    can never be sent to client B (rules 2 and 16).

**The new routes and their minimum roles** (each a new row of ADR-017 §2.2; every write session
only, with CSRF; the session's org must be the receipt's org):

| Route                                                                                                                                 | Minimum role                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `POST /v1/actions/{id}/confirmations`, `POST /v1/verifications/{id}/confirmations` (`{ "as": "agency" }`, or `{ "withdraws": <id> }`) | `approver`, and the agency (above)                            |
| `POST /v1/actions/{id}/confirmation-requests`, `POST /v1/verifications/{id}/confirmation-requests`                                    | `approver`, and the agency (above)                            |
| `PUT /v1/client-org/confirmation-email` (`{ "email" }`) and `POST /v1/client-org/confirmation-email/check` (`{ "code" }`)             | `admin`, and the agency (above)                               |
| `GET /v1/actions/{id}/evidence-pack`, `GET /v1/verifications/{id}/evidence-pack`                                                      | `viewer` ("every `GET`"); `snapshot/` needs `approver` (§4.1) |
| `GET /v1/actions/{id}/confirmations`, `GET /v1/verifications/{id}/confirmations` (amended 25/12/2026)                                 | `viewer` ("every `GET`"), or a key with `receipts:read`       |

A role just below each minimum gets `403 insufficient_role` (test 11).

**The answers the routes give** (amended 25/12/2026, the signing amendment; the contract is
`packages/contracts/src/api/confirmations.ts`):

| Case                                                                                                                                                  | Answer                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| A person with the client-org role who is not the agency (above)                                                                                       | `403 not_agency_member`                    |
| `{ "as": "agency" }`, or a request while the client has no active confirmation, on a receipt that is not `VERIFIED` and signed                        | `409 not_confirmable`                      |
| `{ "as": "agency" }` while an agency confirmation of the receipt is active                                                                            | `409 already_confirmed`                    |
| `withdraws` names no active agency confirmation of this receipt                                                                                       | `409 not_withdrawable`                     |
| `{ "as": "agency", "receipt_version": <n> }` when the receipt's current version is not `n` (amended 31/12/2026)                                       | `409 receipt_version_changed`              |
| `{ "as": "agency" }` for a version confirmed ten times, or in a client org with 1,000 agency confirmations, in the last 24 hours (amended 28/12/2026) | `429 rate_limited`                         |
| A request while the client org has no checked address                                                                                                 | `409 confirmation_email_unchecked`         |
| A request while one is open for the receipt                                                                                                           | `409 confirmation_request_open`            |
| More than 20 requests per org in an hour                                                                                                              | `429 rate_limited`                         |
| A `PUT` of the address over 5 code e-mails per client org, or 3 per address, in an hour                                                               | `429 rate_limited`                         |
| A wrong code, a code after 30 minutes, or a sixth attempt (`check`)                                                                                   | `409 code_invalid`, the same body for each |

- **Order of the checks** (spec §6.3b: credential → lock → `session_changed` → CSRF → limits →
  scope → role → body → route): `insufficient_role`, then `not_agency_member`, both before the
  body and before the receipt is read, so neither tells whether it exists; then the body; then, in
  the route, the generic `404` and the `409`s.
- `not_agency_member` is a `403` without `required_role`, since no role of the client org fixes it
  (as `not_account_holder`, spec §6.3a).
- `code_invalid` is a `409`, not a `422`, because one body serves the three cases, so it never tells
  a wrong code from an expired or exhausted one.
- **At most ten agency confirmations of one version, and 1,000 of one client org, in 24 hours**
  (amended 28/12/2026): each row is signed and is a leaf of the daily anchor, whose size limit all
  orgs share. A withdrawal is never refused for it. `Retry-After` is 86400: late, but never early.
- **At most one active confirmation per receipt and side,** in any version. A withdrawal is never
  refused for the receipt's state: `not_confirmable` gates only what would confirm (§3.3, "Who may
  withdraw").

**The version the agency saw** (accepted by the maintainer, 31/12/2026). An agency confirmation
names the version the receipt has when the call is made (§3.3). An approver who opened
version 2 can therefore confirm version 3, signed while the page stayed open, and the signed row
says version 3 although nobody looked at it. The client's link has no such gap: its request stores
the version, and the click confirms that one.

- **The request gains one field**, `receipt_version`, the version the person saw:
  `{ "as": "agency", "receipt_version": 2 }`. It is an integer from 1 to 2147483647.
  - **It is optional.** Without it the route behaves as it does today.
  - **The dashboard is the only Levyrail client that calls this route** (a session with CSRF, §3.2
    above). It sends the version it shows, taken from the same response as the receipt on the
    screen, not from a fresh read at the click. The SDKs, MCP and n8n only read confirmations and
    gain no method.
  - **The field belongs to `{ "as": "agency" }` only.** With `{ "withdraws": <id> }` it is
    `400 validation_failed`, and a withdrawal is never compared with a version: it stays allowed
    once the receipt has moved on (§3.3, "Who may withdraw").
  - **A value that is not an integer from 1 to 2147483647** (the range of the stored version),
    `null` included, is `400 validation_failed`, and nothing is written.
- **The answer.** A version that differs from the latest signed version, the one the row would
  store, is `409 receipt_version_changed`, with `current_receipt_version` (an integer) in the body.
  - Nothing is written: no confirmation row, no event, no job.
  - The refused call counts toward neither limit of the answers table above (they count rows).
  - The number tells the caller nothing new: the session's org is the receipt's org, which the
    route has already shown to exist, and an `approver` can already read the version.
  - For a verification, the only version is 1 (§3.3): `1` passes, and any other value gives the
    same `409` with `current_receipt_version: 1`.
  - **It is not retryable.** The client reloads the receipt and shows it, and the person clicks
    again. It never sends the returned number back by itself, because that would confirm a version
    nobody looked at, which is the gap this amendment closes.
- **Where it is decided:** in the database function that writes the row, in the same transaction and
  from the same read of the receipt's version that the row stores. The route does not read the
  version first, so the signing of a later version cannot give a row of a version other than the
  one asked for (rule 3). A re-signature of the same version after a key's revocation (§3.3,
  ADR-018a §2.7) does not change the version and never gives this `409`.
- **Order of the checks:** the body is checked as before; then, in the function, `not_confirmable`,
  then `already_confirmed`, then `receipt_version_changed`, then `rate_limited` (the count of ten
  is of the current version). The first two do not depend on the version, so no answer of a caller
  who sends no field changes, and `insufficient_role` and `not_agency_member` still come before the
  body and before any of them.
- **What does not change:** the signed payload already holds `receipt_version` and
  `receipt_payload_sha256` (§3.3). No schema, no signature, no verifier and no table changes.
- **What does change** (each part its own PR):
  - **The function** (a migration). It takes the version as a new
    argument, returns a new outcome word and the current version (every refusal returns `NULL` for
    it today), and its TypeScript wrapper's list of refusals and its result type change. As a new
    signature it has its own `REVOKE ALL … FROM PUBLIC` and `GRANT EXECUTE` to the API role, as the
    present one does (it is `SECURITY DEFINER`). The new argument has **no `DEFAULT`**: with one, an
    old instance's four-argument call would match both forms and could be refused as not unique.
    The wrapper always passes it, `NULL` when the field is absent. The present form stays for as
    long as a running API instance can still call it, and becomes a call of the new form with
    `NULL`, so there are not two copies of the body; a later migration drops it. A test proves that
    the four-argument call still works after the migration.
  - **The contract and the spec.** The closed lists take the new code: `PROBLEMS`,
    `problem.json` and the strict `Problem` schema, with `current_receipt_version` allowed only on
    this code, as `required_role` is on its own; the spec's problem table (§6.6j) gets the row, and
    so does the answers table above.
  - **The route** passes the field through. **The dashboard** sends the version it
    shows, and after the `409` reloads and sends nothing until a new click. With no signed version
    on the screen it offers no confirm button, so it never omits the field.
  - **The order of the roll-out:** the function, then the contract and the route, then the
    dashboard, and the dashboard only once the API that accepts the field is live: the request is
    strict today, so a dashboard that sends the field to an older API gets `400 validation_failed`
    on every confirmation. A roll-back of the API needs the dashboard rolled back first.
- The field stays optional in this version; it can be made required only after a release in which the
  dashboard sends it.

**The client's address.** `confirmation_email`, one per client org, in a table of its own
(`client_confirmation_emails`, amended 25/12/2026) with the code's HMAC. The app role cannot read
it: only functions reach it, so neither the address nor the HMAC is readable outside the `admin`
rule, and no confirmation builder can copy it.

- **It is checked first.** `PUT` stores the address as unchecked and e-mails a 6-digit code. The
  code is stored only as its HMAC, expires in 30 minutes and allows 5 attempts; the `check` route
  takes it. Only a checked address can receive a request.
- **Who sees it:** `admin`s. It is not shown to `viewer`s or `approver`s.
- **A `PUT` of the same address** (amended 25/12/2026), the same after the sign-in's
  normalisation (ADR-005 §2.1 step 3):
  - **when it is checked,** changes nothing: it sends no code, voids nothing, and keeps the check
    and its time (`set_client_confirmation_email` answers `unchanged`). So the check's time moves
    only with the address; an address changed away and back still moves it;
  - **when it is not checked,** sends a new code, which replaces the old one and starts its 30
    minutes and 5 attempts again. Otherwise an address whose code expired could never be checked.
- **The code e-mails are limited:** at most 5 per client org an hour, and 3 per address an hour
  across all orgs, each in its own buckets (not the sign-in's, so that no `admin` can use up a
  stranger's sign-in e-mails). Above that, `429 rate_limited`. The route counts it with
  `rate_limit_hit` (ADR-005 §2.5), after the role and the membership and before the function is
  called, so a refused `viewer` uses up nothing; a `PUT` that ends `unchanged` counts too.
- **A change voids** every open request. Each check of an address is recorded with its time
  (`confirmation_email_checked_at`), so a withdrawal can tell whether the address changed after the
  confirmation it withdraws.

**The request:**

1. An agency person sends a confirmation request with an empty body.
   - The request row, its event and the e-mail's outbox row commit together (rule 3). The row holds
     no token yet.
   - There is at most one open request per receipt, and at most 20 requests per org per hour.
2. Levyrail e-mails the address a single-use link, valid 7 days. The link carries a 128-bit random
   token, stored only as its hash.
   - **The worker makes the token when it sends** (amended 25/12/2026). In a transaction of its
     own it stores the hash with the send attempt, **before** the mail call (rule 5); the token is
     never in the database.
   - **An unknown outcome is never sent again.** The request then stays open until it expires, not
     voided, since a token that may have arrived must still work; meanwhile
     `409 confirmation_request_open` blocks the agency. A send that provably sent nothing is tried
     again, up to five attempts. Apart from a change of the address (above), only these void a
     request (amended 25/12/2026): a provable permanent failure (the provider refused the address,
     or a fifth attempt that provably sent nothing), or, before anything is sent, a locked client
     org (`org_locked`) or a client org with no agency any more (no name to show). The agency can then ask again.
   - **Its form:** the 16 random bytes in base64url without padding, 22 characters. The stored hash
     is the SHA-256 of those 22 ASCII characters, so the API hashes what the page sends and C1's
     functions compare hashes only.
   - **The token is in the URL fragment** (`<app>/confirm#<token>`), which browsers never send to a
     server. So it is in no access log of Render, Cloudflare or the API. The page reads the fragment
     and sends the token in a `POST` body, for both the view and the click.
3. **The view** (`POST /public/confirmations/view`, `{ "token" }`) returns the receipt and the page
   shows one button, "Confirm as the client" (or, by step 5, "Withdraw the confirmation"). Opening the link never confirms, so a mail scanner
   changes nothing.
   - The page is served with `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, and loads
     nothing from another origin.
   - Both routes are rate-limited per IP.
4. **The click** (`POST /public/confirmations/confirm`, `{ "token" }`) records the confirmation, or
   by step 5 the withdrawal, and consumes the token in one transaction, with its event. The answer
   is `{ "as": "client", "withdrawn", "confirmed_at" }`: like every answer of the link page, it
   carries no id.
   - A foreign, used, expired or voided token, or a receipt that gained a new version after the
     request, is the same generic `404`.
5. **The client's withdrawal** (amended 25/12/2026) uses the same route, mail and link; no other
   route sends one.
   - The view adds `client_confirmed_version`: the receipt version of the receipt's active client
     confirmation, in any version, or `null`. When it is set, the page names that version and shows
     one button, "Withdraw the confirmation", in place of "Confirm as the client".
   - The click keeps `{ "token" }` alone. `confirmation_confirm` reads the same state in its
     transaction: with an active client confirmation it writes its withdrawal; with none, a
     confirmation of the current version, which needs the receipt `VERIFIED` and signed. Never
     both. A body cannot choose, so a link can never withdraw what its client org did not confirm.
   - To confirm a newer version, the client withdraws the older confirmation through one link and
     confirms through the next.
6. **No session, no RLS tenant.** The two link routes reach the database only through two narrow
   `SECURITY DEFINER` functions keyed by the token's hash (C1):
   - `confirmation_view(token_hash)` returns only the allowlist below;
   - `confirmation_confirm(token_hash)` writes the confirmation or the withdrawal and consumes the
     token.

   The API role gains no cross-tenant `SELECT`. A wrong hash returns no row and touches no other
   org's rows.

7. **The events** (amended 25/12/2026) go to their own append-only table, `confirmation_events`,
   never to `action_events`: a confirmation must not move a receipt's version (its
   `basis_event_seq`), since `receipt_payload_sha256` binds the version confirmed.

**How a receipt lists its confirmations** (amended 25/12/2026):

- `GET /v1/actions/{id}/confirmations` and `GET /v1/verifications/{id}/confirmations`, `viewer`
  and above, and any key with `receipts:read` ("every `GET`"), under the receipt's own visibility
  (spec §1.4), as §4.1: another agent's key, a foreign org or no such id is the generic `404`. The
  answer holds every row, oldest
  first, each with its signatures (one per `kid`, `[]` while pending; a re-signing under ADR-018a
  §2.7 adds one) and their `levyrail.confirmation_anchor.v1` entries (ADR-023 §4.1), and the
  latest state of each confirmation by `confirmation_id`: `active` until a
  withdrawal names it, then `withdrawn`.
- It names no person: an agency row says "Confirmed by the agency", never who. The address is never
  in it.
- The public receipt (`GET /public/receipts/{public_id}`, a published action receipt) gains the same
  list as `confirmations`, since publishing shows them (§4.1). A verification's public page (ADR-032 §3.6a)
  does not show it yet; that needs its own amendment.
- **A public receipt that does not show its host** (a connector receipt with no `target`;
  `host_private`, ADR-037 §4, is one) lists each confirmation's `as`, `confirmed_at` and state
  only, with no JWS and no anchor entry: a confirmation's JWS holds `receipt_payload_sha256`, a
  hash of the payload that names the owner's host. Its public pack has
  no `confirmations/` file for the same reason.

**What the link page shows,** its own allowlist, since the link page is not the public page and the
receipt need not be published:

- `type`, the verdict, each check's `check`, `result` and `checked_at`;
- the receipt's signature status;
- these lines are of the version the click acts on: the confirmed one when
  `client_confirmed_version` is set, else the current one. Either way it is `VERIFIED` and signed;
- the agency's display name;
- `client_confirmed_version` (step 5);
- `target_host` (31/12/2026), for a receipt of type `cms.publish_post` only: the site the
  post was published on, so that the client sees which of their sites the link is about.
  - It is `target.host` of the signed payload of the version shown, never read again from the site's
    settings: a site that moved later still reads as it was signed.
  - It is plain text, never a link. The path, the post's id and its title are not shown.
  - It is absent when the payload names no host, and for every other type. A connector's host is
    either the provider's own, which tells no two receipts apart, or the owner's shop, which
    ADR-037 §4 keeps off a page unless the owner chooses otherwise. A verification's payload names
    no host (ADR-032 §3.6).
  - No second time is added. The page may show the latest `checked_at` of the checks it already has
    as the time of the check; that one is signed. Two posts on one site are told apart by it.

**The agency's display name** (amended 26/12/2026), in the e-mail and on the page: the name the
agency chose for this client's reports (`report_branding`), else "An agency that uses Levyrail", as
long as the client org has an agency. The account's name is never shown: sign-up makes it from the
person's e-mail address, and the client is a third party to that person.
A name that reads like a link, an address or a phone number, or that shows no visible character, is
withheld in both places and reads "An agency that uses Levyrail" too.

It never shows the payload, cost, policy, ids of users, agents or keys, or the address.

### 3.3 The record, its signature, and what "confirmed by the client" means

**The rows:**

- **`receipt_confirmations`** (C1), under RLS. It is append-only by a trigger that refuses
  `UPDATE` and `DELETE`, apart from the erasure path, as for the other ledgers. It holds:
  - `org_id`;
  - `action_id` and `verification_id`, each nullable, each with an `(org_id, id)` composite foreign
    key, and a check that exactly one is set;
  - `receipt_version` (an integer; `1` for a verification) and `receipt_payload_sha256`;
  - `as` (`agency` or `client`), `confirmed_at`;
  - `withdraws`: a same-org foreign key to `receipt_confirmations`, with a check that it names a
    confirmation (not a withdrawal) of the same receipt;
  - the agency user's id, or the request id.
- **The same form** holds for the request rows, `confirmation_signatures` and the confirmation leaf
  table: each has `org_id` and a same-org composite foreign key to its parent.
- **The address** stays on the request row only, not in the append-only table. The org's erasure
  removes it there (ADR-010).
  Accepted by the maintainer, 31/12/2026 (#2646): it also ends 30 days after the link's own expiry.
  A sweep then clears the address and the link's hash, and marks a request nobody used `expired`,
  with its event. The request, the confirmation, its signature and the pack do not change: none of
  them reads the address.

**`receipt_payload_sha256`** is the sha256 of the receipt's canonical payload bytes (ADR-018 §2). It
is the same for every signature of that version, including a re-signature after a key's revocation
(ADR-018a §2.7). So a confirmation never points at a JWS that no longer exists.

**The schema.** Levyrail signs each row under a new schema, `levyrail.confirmation.v1`.

- The keys and signer are the receipt's (ADR-018a). The header `typ` is `levyrail-confirmation+jws`.
- The builder is new: `confirmation_sign_input(id)`, an allowlist copy, added as a source to
  ADR-018a §2.5. It has its own job kind and its own store, `confirmation_signatures`.

| Key                      | Value                                       |
| ------------------------ | ------------------------------------------- |
| `iss`                    | As ADR-018 §2                               |
| `schema`                 | `levyrail.confirmation.v1`                  |
| `confirmation_id`        | The row's UUID                              |
| `receipt_kind`           | `action` or `verification`                  |
| `receipt_id`             | The action or verification UUID             |
| `receipt_version`        | The receipt version confirmed, an integer   |
| `receipt_payload_sha256` | As above                                    |
| `as`                     | `agency` or `client`                        |
| `channel`                | `session` (agency) or `email_link` (client) |
| `withdraws`              | A confirmation UUID, or `null`              |
| `confirmed_at`           | RFC 3339 UTC with three fraction digits     |

No name, address, user id or org id is in it (ADR-018 §2).

**Withdrawal.** A withdrawal is a new row and a new JWS, with `withdraws` set.

- **Who may withdraw:** only the party that confirmed. An agency person withdraws an agency
  confirmation; a client confirmation is withdrawn only through a new client link (§3.2, step 5),
  sent to the address the agency registered at that time. No session route withdraws it.
  - **Except through the address** (amended 25/12/2026): an agency person who is an `admin` of the
    client org can change `confirmation_email` to an address they read, then send a link and
    withdraw. Levyrail cannot tell this from the client, so the record shows it: a client
    withdrawal whose link went to an address checked after the confirmation it withdraws carries
    `address_changed_since_confirmation: true`, set by `confirmation_confirm` in its transaction.
    It is not in the signed payload (no format change); the list and the page show it, and a pack
    shows it in `summary.pdf` (§4.3).
- **What it cannot do:** a JWS already handed out cannot be recalled. A reader holding only the
  first one learns of the withdrawal only from the page or a newer pack.
  - The page shows each confirmation's **latest state** by `confirmation_id`, and so does a
    pack's `summary.pdf`. A pack with a change not yet signed has no PDF (§4.3), so until the next
    signing it shows a withdrawal only through its JWS in `confirmations/`, and not the flag above.
  - The verifiers' answer for a lone confirmation JWS says `status_not_checked` next to `valid`, so
    it is never read as "still confirmed".

**The words**, on the page and in the pack (rule 10):

- "Confirmed by the agency".
- "Confirmed through a link sent to the address the agency registered for the client". The agency
  sets that address, so this is what a client confirmation proves, and the page says no more.
- "Withdrawn by the agency", and "Withdrawn through a link sent to the address the agency
  registered for the client". With `address_changed_since_confirmation`, it adds: "The address was changed after the confirmation."

**Anchoring (an amendment of ADR-023 §2.1 and §4.1).**

- A confirmation's JWS is a third leaf source, in the ADR-023 §2.1 form, with its own leaf and salt
  table under RLS. The org's erasure removes the salt.
- Its anchor entry has its own schema, `levyrail.confirmation_anchor.v1`, never
  `levyrail.receipt_anchor.v1` with other keys. ADR-032's verification leaves get
  `levyrail.verification_anchor.v1` the same way. The exact shapes are written in the ADR-023
  amendment (C3), and C13 gates them.

**Verifiers.** Both offline verifiers learn the new `typ` and schema, with cross-kind vectors
(C3; C13 gates them).

## 4. The evidence pack (must-have 7)

### 4.1 Routes

- **The private pack:** `GET /v1/actions/{id}/evidence-pack` and
  `GET /v1/verifications/{id}/evidence-pack`.
  - Who may fetch it: a session, or a key with `receipts:read`, under the receipt's own visibility
    (spec §1.4); otherwise `404`.
  - `snapshot/` files (customer content) need a session of `approver` or above. Any other caller's
    pack leaves them out and lists them as `withheld`.
- **The public pack:** `GET /public/receipts/{public_id}/evidence-pack`, for a public action receipt
  only, with the public parts of §4.2; otherwise the generic `404`. It is rate-limited per IP.
  - A public pack carries every confirmation (none for a `host_private` receipt, §3.2), so it
    publishes when the agency and the client confirmed. The publish screen (ADR-031) says so before the org publishes.
  - A public pack once downloaded cannot be recalled. Its `README.txt` says so, and that withdrawing
    the publication only stops new downloads and the page.
- **The answer:** `200 application/zip`, `Content-Disposition: attachment`,
  `Cache-Control: no-store`.
  - The API assembles the ZIP from stored rows and stored signatures only. It signs nothing and
    calls no provider (rule 5).
  - At most 25 MiB, both as a ZIP and as the sum of the `size` values in the served list's
    `files` (withheld entries not counted, so it is per audience; `manifest.json` and
    `manifest.jws` are not in `files`) (amended 25/12/2026, levyrail-ops #5 8069649928). The sum is
    known from the stored list before any byte is assembled. A pack over either is
    `413 pack_too_large`, on both routes, even one whose ZIP would be smaller, and is never built
    in part. The worker builds no list over the sum (§4.2: 26 214 400 bytes is built, 26 214 401 is not), and the worker opens the finished ZIP with its signature before it stores anything and stores no list and no signature when that ZIP is over 25 MiB (files that do not compress, whose headers and `manifest.json` push it over), so a signed list always fits a download. A route measures what it serves: the sum, then the finished ZIP, and answers `413` over either.
  - **The signing job of a pack over a bound (amended 25/12/2026, #2426):** it is **held**, not
    ended, and is released for a new try an hour later, as every held signing job is. A held try
    reads the receipt's rows in one snapshot and sums the files' sizes before any file is hashed;
    it draws no summary and signs nothing unless the sum is under the bound (only `summary.pdf` or
    the ZIP measured after signing can then take it over). Each held try logs one line
    `signing_held_for_review … reason=pack_too_large`, naming the receipt and the audience. A try
    that ends within its lease releases the job without a lapse (0177); one that outlives its
    lease counts as a lapse, as any try does. There is no new writer path and no migration:
    `end_evidence_pack_sign_job` keeps its three reasons (0178). A later change of the receipt's
    rows (a confirmation, a withdrawal, an erasure) moves the next try to that moment, so a pack
    that comes under the bound is signed then, and an erased org's job ends by the existing path.
    A route measures what it serves: the sum, then the finished ZIP; over either it answers
    `413 pack_too_large`. When only the worker's pack is over (with `summary.pdf` and
    `manifest.jws`, which an unsigned pack does not carry), the route's own ZIP fits and is served
    as a list not yet signed, with no `manifest.jws` and the `README.txt` line that the signature is
    pending (§4.2, "What a pack serves"), until a change brings it under.

### 4.2 Contents, and the signed manifest

| File                                        | What                                                                                                                                              | Private | Public                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----------------------------------- |
| `manifest.json`, `manifest.jws`             | The manifest (below) and its signature                                                                                                            | yes     | yes                                 |
| `README.txt`                                | How to check each file: the open verifiers' commands and the DSS steps (§4.4)                                                                     | yes     | yes                                 |
| `receipt.json`                              | The receipt as the API returns it: private (without `public` and `public_id`), or as `GET /public/receipts/{id}`                                  | yes     | yes                                 |
| `receipt.jws`                               | Each signature of the receipt, one per line                                                                                                       | yes     | yes                                 |
| `jwks.json`                                 | Every public key that a JWS in the pack names, retired ones included, with its status as served (ADR-018 §5)                                      | yes     | yes                                 |
| `anchors/<period>.json`                     | The `anchors[]` entries of every JWS in the pack whose leaf is in that period (ADR-023 §4.1)                                                      | yes     | yes                                 |
| `anchors/<period>.root`                     | The period's Merkle root as 32 raw bytes, one root per period (ADR-023 §6)                                                                        | yes     | yes                                 |
| `anchors/<period>.tst`                      | The RFC 3161 `TimeStampToken` (not the whole `TimeStampResp`) over that root, from must-have 4; absent until then                                 | yes     | yes                                 |
| `evidence/<check>.json`                     | Each check's evidence as §4.2 shows it (a non-pass read of a verification: the judge's fields only)                                               | yes     | no                                  |
| `snapshot/<check>.json`                     | The object as read, only where the org opted in (ADR-032 §3.7 part 3), and only for a session                                                     | yes     | no                                  |
| `rechecks/<id>/receipt.json`, `receipt.jws` | Each re-check's receipt and signatures; their anchors are in `anchors/`                                                                           | yes     | no (§2.6)                           |
| `confirmations/<id>.jws`                    | Each confirmation and withdrawal (§3.3), its signatures one per line as in `receipt.jws` (a re-signing adds one); their anchors are in `anchors/` | yes     | yes (none for `host_private`, §3.2) |
| `summary.pdf`                               | A readable copy (§4.3)                                                                                                                            | yes     | yes                                 |

A verification's `public` and `public_id` (ADR-032 §3.6a) are left out of `receipt.json` (amended
26/12/2026): they say whether its owner publishes it now, which can change after the pack is signed.

**Two files: the list, and a signed statement over it.** ADR-018 §2 caps a signed payload at
16 KiB, which holds only about 85 file entries. So the list is not signed itself:

- **`manifest.json`** lists every file: its path, its size (a string), its sha256 and its meaning, a
  closed code, or marks it `withheld`. Its exact form (amended 24/12/2026, so that the verifiers
  share one format):
  - **The object** has exactly these keys: `schema` (`levyrail.evidence_pack_manifest.v1`),
    `receipt_kind`, `receipt_id`, `audience` (each as in `manifest.jws` below) and `files`, the
    list. Every value but `files` is a string. The file is ASCII and its bytes are exactly the JCS
    (RFC 8785) of the object, at most 25 MiB.
  - **Each entry** has exactly `path`, `meaning`, `size` and `sha256`:
    - `path`: `README.txt`, or 1 to 255 characters of
      `^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$`;
    - `meaning`, a closed code, each with the only paths it may name: `readme` (`README.txt`),
      `receipt` (`receipt.json`), `receipt_signature` (`receipt.jws`), `public_keys`
      (`jwks.json`), `merkle_inclusion` (`anchors/<period>.json`), `merkle_root`
      (`anchors/<period>.root`), `timestamp_token` (`anchors/<period>.tst`), `evidence`
      (`evidence/<check>.json`), `snapshot` (`snapshot/<check>.json`), `recheck_receipt`
      (`rechecks/<id>/receipt.json` and `receipt.jws`), `confirmation` (`confirmations/<id>.jws`)
      and `summary` (`summary.pdf`). `<period>` is ADR-023's, `<check>` a check label
      (`^[a-z][a-z0-9_]{0,63}$`) and `<id>` a lower-case UUID. v1 is closed: any other code, or a
      path its code does not allow, is refused. `recheck_receipt` is in the list so that re-checks,
      after the debut, need no new schema; it promises nothing for the debut;
    - `size`: the file's length in bytes, `^(0|[1-9][0-9]{0,7})$`, at most 25 MiB (26214400);
      `sha256`: 64 lower-case hex of its bytes;
    - **a withheld file** (§4.1: a `snapshot/` file for a caller below `approver`) has `meaning`
      `snapshot`, a `snapshot/` path, and `size` and `sha256` both `null`; it is not in the ZIP.
      Nothing else may be withheld, and `size` and `sha256` are both `null` or both strings.
  - **Order:** `files` is sorted by `path`, byte-wise, with no path twice.
  - **By audience:** a `public` list has no `evidence`, `snapshot` or `recheck_receipt` entry
    (§2.6, the table above). A `private_withheld` list has every `snapshot` entry withheld; a
    `private` list has none withheld. v1 allows a `public` list for either kind; the job signs one
    for a verification only once its public page ships (ADR-032 §9 point 5, a separate amendment).
- **The ZIP:** `manifest.json` first, then `manifest.jws` when there is one, then the listed files
  in the list's order, with fixed entry times. A verifier refuses, as `malformed`:
  - a duplicate name, a directory, encrypted or link entry, or a name that differs between the
    central directory and its local header;
  - a name that is not byte for byte a `path` of the grammar above, or `manifest.json` or
    `manifest.jws` (no `./`, no backslash, no trailing `/`); such a name is never merely "not
    listed";
  - a general-purpose flag other than bits 1, 2 and 11 (amended 25/12/2026);
  - a compression method other than stored (0) or deflate (8), any ZIP64 record, flag bit 3
    (a data descriptor, in either of its forms: Levyrail writes the sizes up front, so nothing
    honest sets it), and an archive comment or any byte after the
    end-of-central-directory record;
  - **one reading of the archive** (so every parser reads the same files): the
    end-of-central-directory record is the last 22 bytes, its disk numbers are 0, both entry
    counts equal the entries in the central directory, and `cd_offset + cd_size` is the length
    minus 22; the local entries (header, name, extra, data) tile bytes 0 to
    `cd_offset` in the central directory's order, with no byte before, between or after them;
  - **a local header that says otherwise:** its flags, method, CRC and sizes equal the central
    directory's, and each refusal above applies to it too; also a directory attribute (`0x10`) or flag bit 13;
  - **an extra field** that is not whole records, or that holds a ZIP64 (`0x0001`) or Info-ZIP
    Unicode path or comment (`0x7075`, `0x6375`) record, in the directory or the local header;
  - **an entry whose data is not exactly what its sizes say:** a stored entry whose compressed and
    uncompressed sizes differ; a deflate stream that ends before or after its compressed size, or
    that does not inflate to exactly its uncompressed size with the directory's CRC;
  - an extra field over 256 bytes, a file comment, or a "version needed" other than 10 or 20, or
    not the same in both headers;
  - a deflate entry whose compressed size is over its uncompressed size plus a hundredth plus
    1024 bytes (more is padding of empty blocks, whose work is in the input, not the output);
  - **more than 10 000 entries,** or listed sizes that add up to more than 10 times 25 MiB (the
    server serves at most 25 MiB, §4.1; the verifier's bound is wider on purpose).
    The central directory's entry count and `manifest.json`'s byte length are checked before it
    is parsed, and the listed totals right after.

  Names are compared as raw bytes, never decoded first, so a NUL or another encoding cannot turn a
  name into a listed one. `manifest.jws` is exactly the compact JWS, ASCII, with no other byte: a
  trailing line feed is `malformed`.

  It does not require the order. It never inflates an entry past its listed `size` plus one byte,
  nor past 25 MiB: an entry that would is `file_mismatch` (a listed file) or `malformed`
  (`manifest.json`, `manifest.jws`).

- **`manifest.jws`** signs a small payload, schema `levyrail.evidence_pack.v1`, header `typ`
  `levyrail-pack+jws`, which follows ADR-018 §2 (ASCII, strings only, no tenant, no free text, no
  signing time, at most 16 KiB, the same `alg`, `kid` and issuer). Its keys are exactly:
  - `iss`; `schema`;
  - `receipt_kind`: `action` or `verification`; `receipt_id`: that receipt's id (UUID, lower case);
  - `audience`: `private` (a session of `approver` or above, §4.1), `private_withheld` (any other
    private caller, whose pack withholds the `snapshot/` files) or `public`. Each is its own
    signed list, so a withheld file's hash is never shown to a caller who may not read it;
  - `files_sha256`: the sha256, 64 lower-case hex, of the JCS of `manifest.json`'s `files` array;
  - `file_count`: the number of entries in `files`, withheld ones included, as `size`'s pattern;
  - no time of its own: the pack's time is in the ZIP and the README, outside the signature.
- **The verifier** takes the pack, the trusted keys of §4.4 (never the pack's `jwks.json`), the
  expected issuer, and the receipt it expects: its kind and id. It runs these steps in order; the
  first failure is the result:
  1. the ZIP (above) and `manifest.json`: present, its bytes, keys, entries, codes and paths, order
     and audience rules, and its `receipt_kind` and `receipt_id` equal to the expected receipt (as
     ADR-032 §3.6); any failure is `malformed`;
  2. `manifest.jws`: when there is none, the pack is unsigned, step 3 is skipped and step 4 still
     runs. Otherwise the JWS as ADR-018 §6, with its results there (`malformed` includes a JWS over
     22025 characters, a 16 KiB payload with this header and the signature): `unknown_kid`,
     `invalid_signature`, `wrong_issuer`, `key_revoked`;
  3. the payload against `manifest.json`: the same `receipt_kind`, `receipt_id` and `audience`, and
     its `files` gives `files_sha256` and `file_count`, else `manifest_mismatch`;
  4. each file against its entry, and no file beyond the list: a different size or hash, an entry
     not in the ZIP and not withheld, a withheld entry that is in the ZIP, or a ZIP entry not
     listed, is `file_mismatch`. Reading stops at the listed `size` plus one byte (above). A file is
     read only if it is listed and its header size is the listed size; any other file is
     `file_mismatch`, whether or not its data is damaged, and is never inflated. A listed file of
     the listed size whose data is damaged is `malformed` (amended 25/12/2026);
  5. otherwise `unsigned` (no `manifest.jws`: the files match an unauthenticated list, never a
     pass), `valid` or `valid_key_retired` (ADR-018 §6).

  The answer names the `audience` of the list it checked. A pass says only what §4.4 says the
  manifest proves.

  **The anchor files** list entries of each kind (ADR-023 §4.1 as amended with the
  confirmation signing: receipt, verification, confirmation). Each entry is checked, by its own schema, against the JWS in the pack whose kind
  and labels it names (ADR-023 §4.2). An entry that names no JWS in the pack is `malformed`, since
  the file lists only the entries of the pack's own JWS. A verifier version that cannot check a
  kind yet answers `not_checked` for that entry alone, says so per entry, and never counts it as
  anchored. A file with more than 1000 entries (the cap of a receipt's `anchors[]`) is
  `too_many`, a result of its own, never a pass.

  Amended 25/12/2026 (C16, C13, C11 and C14 on #2255):
  - **A verification entry beside re-checks.** A `levyrail.verification_anchor.v1` entry is parsed
    by its schema first; a garbled one is `malformed`. A well-formed one that **proves** none of
    the lines of `receipt.jws` is `not_checked` when the pack holds a `rechecks/<id>/receipt.jws`, in a
    pack of either kind, since its only label is `kid` and a re-check signed with the same key
    names the same line. Without such a file it has its usual result: `not_included` when it names a line of `receipt.jws` that it does not prove (ADR-023 §4.2), `malformed` when it names none. A receipt or confirmation entry
    has its own id labels, so one that names no JWS of the pack stays `malformed` in every pack.
  - **Bounds.** All bounds count over one pack. JWS files: 4 MiB and 2000 lines, `receipt.jws`
    first, then the confirmations by name. Anchor files, by name: 4 MiB and 2000 entries, and in
    one file 1000 entries and 10 000 `{` and `[` bytes. Proofs tried: 2000; an entry past that is
    `too_many`. A file that does not fit in what is left is refused whole, and a smaller file after
    it is still read. A file refused for its bytes uses up nothing; one refused for its lines or
    entries uses up its bytes. A JWS file over a bound or not ASCII is one `malformed` line, and a well-formed
    entry that may belong to it is `not_checked` (amended 25/12/2026). An anchor file over a bound
    is one `too_many` entry.
  - **Results** are listed by file name, byte-wise, then by line or entry. An anchor entry's
    result is one of `included`, `not_included`, `no_root`, `root_mismatch`, `period_mismatch`,
    `signature_not_valid`, `malformed`, `not_checked` or `too_many`, as the shared vectors pin each;
    only `included` counts as anchored.

  Each JWS in the pack (the receipt, each confirmation) keeps its own verifier and
  its own result, whatever the pack's.

**It is signed by the worker,** not by a request; ADR-018a §2.5 says the API never signs.

- **When:** whenever the rows the list covers change (a new signature, anchor, re-check or
  confirmation), a job builds the list and signs it. Each list (`private`, `private_withheld` and `public`)
  is signed separately; a verification has no `public` list until its public page ships.
- **What a pack serves:** the latest stored list and JWS. If the rows changed after the last
  signature, the pack carries the new list unsigned, with no `manifest.jws`, and `README.txt` says
  the signature is pending. The next job run signs it (except as below). No list is too large to
  sign in the sense of the 16 KiB payload (§6 test 14); a list whose files add up to more than 25
  MiB (§4.1) is not built and not signed, and its pack is `413 pack_too_large`.
- **Only for a receipt kind that Levyrail signs** (amended 25/12/2026, levyrail-ops #5
  8064672599): a list is never signed where the receipt signers already refuse to sign. That is
  a sandbox action (ADR-018a §2.4 step 2 and §2.5), an action whose execution is not closed (not
  `SUCCEEDED`, `FAILED` or `UNKNOWN`; migration 0117), a verification still `reading` (ADR-032
  §3.6), and an erased org (§4.3, "Erasure"). Such a pack is served unsigned, with no
  `manifest.jws`, no `summary.pdf` entry and no PDF. Its `README.txt` gives the reason and promises
  neither a signature nor a summary: a sandbox action's pack stays unsigned however late it is
  downloaded, and an open action's or a `reading` verification's list is signed once the action
  closes or the verification is `done`.
  - A closed, real action's list is signed whatever its receipt's own signature state
    (`held_for_review`, `not_signed_yet`, ADR-018a §2.4), with `receipt.jws` as stored.
- **The builder** is a fourth source of ADR-018a §2.5, `evidence_pack_sign_input(kind, id,
audience)`.
- **What the manifest proves:** only that Levyrail's key signed this list of files. It is re-signed
  when rows change and is not a leaf, so it does not date the list. Each item's proof stays its own
  JWS and its own leaf. §4.4 and the README say so. **A valid manifest does not show that the list
  is the latest:** the payload has no time and no sequence, so an older pack, without a later
  confirmation or withdrawal (§3.3) or a later re-signature, still verifies. A reader who needs the
  current state reads the live receipt. `README.txt` says this in those words.
- **What the codes mean** is written in `README.txt`, never more than the file shows. For example:
  "`timestamp_token`: a timestamp authority dated this root; DSS reports whether that authority is
  qualified."
- **`evidence/<check>.json` (amended 25/12/2026, #2426; a verifier reads it):** the JCS of what is
  shown of the check's stored reads, one file per check label. A check with one read is one object;
  a check with more is an array of them.
  - **In an action's pack:** each object is the receipt's own `verification.results[]` entry for
    that check, as the private receipt shows it (the contract's fields, never the stored row), in
    the receipt's own order. It shows nothing the private receipt does not already show the same
    reader.
  - **In a verification's pack:** the reads are oldest first (a full verification may read again
    while the source is pending). Each object has exactly `check`, `result`, `code` (`null`
    exactly for a pass), `checked_at` (RFC 3339 with milliseconds, `Z`), `evidence` and
    `withheld`, always present.
    - For `result` `pass`, `evidence` is the stored evidence in full: what matched the claim, and
      the object's id, state and times at the source. `withheld` is `[]`.
    - For any other result, `evidence` keeps only the judge's own top-level fields
      (`fetched_at`, `provider`, `verdict`, `failed`, `matched_by`, `error`; `{}` when none is
      stored), because the rest may hold what the source has instead (a refund's true amount),
      which no answer of the API shows (ADR-032 §3.5). `withheld` names every other top-level
      field, sorted by code unit, and never shows a value.
  - A verification has no public pack (§4.1), so neither form is ever public.
- **Deterministic:** the same rows give the same files and list. The ZIP's entries follow the
  list's order, with fixed entry times.

### 4.3 The PDF

`summary.pdf` is a readable copy, not the proof. It holds:

- the receipt's main lines, as the receipt page shows them;
- the history of §2.6 (private pack only) and the confirmations of §3;
- each file with its sha256;
- a QR to the public page when the receipt is public (ADR-031's rule).

- **What it never holds:** customer content beyond the receipt page, and in the public pack nothing
  beyond the public receipt's allowlist (no client name).
- **Its first line:** "This summary is a copy. The proof is in the signed files of this pack."
- **Signing the PDF** (PAdES) is left to must-have 4's ADR (§8).
- **Its bytes are stored** (amended 25/12/2026, C12's template #2216): the worker stores the PDF's
  bytes with the list it signs, and a pack serves those stored bytes, never a new rendering. A
  renderer, library or font change after signing therefore cannot make the served PDF differ from
  the hash in the list.
- **One PDF per list.** Each of the three lists (`private`, `private_withheld`, `public`) has its
  own PDF, built with it. The `private_withheld` one shows each `snapshot/` file as withheld,
  without its hash, so a withheld file's hash never reaches a caller who may not read it.
- **Between a change and the next signing** (§4.2, "What a pack serves"), the unsigned new list has
  no `summary.pdf` entry and the pack no PDF: a stored PDF of the older rows would show what is no
  longer true (a withdrawn confirmation, the QR of a withdrawn publication). `README.txt` says the
  summary comes with the signature, except for a pack whose list is never signed (§4.2, "Only for
  a receipt kind that Levyrail signs"), whose README promises no summary. No verifier needs the file.
- **The PDF's `/ID`** is the sha256 of the JCS of
  `{ "audience", "files", "receipt_id", "receipt_kind" }`, where `files` is the list's `files`
  without the `summary.pdf` entry, so the same rows give the same PDF.
- **The QR** shows whenever the receipt is public, in the private packs too. Publishing,
  withdrawing or republishing the receipt changes the rows, so each list and its PDF are rebuilt
  and signed again.
- **Erasure:** the org's erasure deletes its stored lists, their JWS and their PDFs, as it does the
  confirmation address and the salt.

### 4.4 The EU DSS validator: what it checks and what it does not

`README.txt` states this, and so does the product:

- **DSS checks the timestamp.**
  - Give DSS `anchors/<period>.root` as the signed (original) document and `anchors/<period>.tst` as
    a detached timestamp. The token's `messageImprint` is the SHA-256 of that 32-byte file, so
    DSS's own hash of the file matches.
  - DSS reports whether the timestamp is valid and its time.
  - Whether it is **qualified** is DSS's conclusion from the EU trusted lists at validation time,
    with the authority's chain and revocation data. Levyrail does not state it.
- **The open verifiers check the rest, with keys from outside the pack.** A pack's own `jwks.json`
  could hold anyone's key, so it is never the trust anchor:
  - the trusted keys are the expected issuer's live `/.well-known/levyrail-receipt-keys.json`, or a
    key set the reader pinned;
  - `jwks.json` is a convenience copy, for off-line use and retired keys. A key from it is used only
    after its `kid` and `x` match the trusted set, and the README says so in one line;
  - a pack re-signed with a foreign key carried in its own `jwks.json` never verifies as `valid`.
  - a matched key's `status`, `retired_at`, `revoked_at` and `untrusted_from` are read from the
    trusted set, never from the pack's copy. A pack made before a revocation still says `active`.

  With those keys they check:
  - the receipt's signature (Ed25519 JWS);
  - the leaf and path up to that root (ADR-023 §4.2);
  - each re-check, confirmation and the manifest.

  DSS does not check these. Levyrail's JWS is not a JAdES signature, and this ADR does not make it
  one.

- **Together** they show three things:
  - the receipt was signed by a key of Levyrail's own published set;
  - it is in that day's tree;
  - a timestamp authority dated that tree's root.
- **Also not shown:** the manifest does not date the pack's list (§4.2).
- **Not shown** (as ADR-023 §4.3): that the receipt is true, that the action happened at that time,
  or that no receipt was left out.

## 5. Hard rules

- **Rule 2:**
  - every route takes the tenant from the credential;
  - the client link takes it from the request row its token points to;
  - a client is always the receipt's own org;
  - foreign ids are the generic `404`.
- **Rule 3:** a re-check's row, event and job commit together. So do a confirmation, its event and
  its signing job; a request with its outbox row; and a token's use with its confirmation or
  withdrawal.
- **Rule 5:** re-checks only read. The pack is built from stored rows and signatures. Nothing is
  resent.
- **Rule 6:** a re-check's verdict comes from its own stored read. A confirmation adds no
  verification.
- **Rule 7:** re-checks have a declared cost of `0` and use no quota.
- **Rule 10:**
  - "confirmed", never "signed by";
  - a client confirmation is described as the link it was;
  - "still as verified" is qualified by the fields compared;
  - DSS's part is stated as it is.
- **Rule 16:** every test runs two account orgs, two client orgs each, and two sites.

## 6. Acceptance tests (two account orgs, two client orgs each, two sites)

1. **Still as verified:** a delegated `notion.create_page` verified on day 0 and re-checked on day 7
   (a fake clock).
   - A new row with `rechecks_action_id`, `recheck_due: 7d` and `since_by: "token"`, which is
     `VERIFIED` and signed.
   - The original's row, receipt and JWS bytes are unchanged.
   - The original's agent key can `GET` it; another agent's key gets `404`.
2. **Edited:** the title was changed before day 30. The result is `MISMATCH` (`title`) with
   `drifted: true`, the webhook is sent once, and the history says "changed since it was verified".
3. **Removed:** `NOT_FOUND`, drifted.
4. **Trashed:** a Notion page in the trash gives `MISMATCH` (`status`), drifted.
5. **Replaced:**
   - a Notion page deleted and made again with the same title gives `object_replaced`;
   - a Shopify article deleted and made again with the same handle and title gives
     `object_replaced`.
6. **Unpublished:** a Shopify article unpublished gives `PENDING` (`not_published`), drifted.
7. **Unreadable:** with no credential, `recheck_failed: true`, not drifted, and it is not run again.
   `provider_unavailable` behaves the same.
8. **Timing:**
   - two scheduler runs give one re-check;
   - nothing runs early;
   - a run more than 24 hours late is skipped with its event;
   - the 7-day and 30-day re-checks never mark each other `duplicate_of`.
9. **Not eligible:** none of these gets a re-check:
   - a `FAILED` or `UNKNOWN` original;
   - a lite verification;
   - a managed `cms.publish_post`;
   - a reverse type;
   - an original undone through Levyrail;
   - an erased org.
10. **Erased payload:** after the org's erasure, a pending re-check ends `UNVERIFIABLE`
    (`payload_gone`), `recheck_failed`.
11. **Agency confirmation:**
    - a person with rows in the account org and the client org (`approver`) confirms;
    - the client's own staff member, with no account-org row, gets `403`;
    - a `viewer` gets `403 insufficient_role`;
    - a person removed from the account org (client row kept) gets `403` on the next call;
    - an unverified receipt gives `409 not_confirmable`;
    - for each new route of §3.2, the role just below its minimum gets `403 insufficient_role`, and
      ADR-017's drift test finds every route in its table;
    - an agency person cannot withdraw a client confirmation through a session route;
    - the account org's holder with an `approver` row in the client org confirms; a holder of
      another account org with a row in this client org gets `403 not_agency_member`;
    - the worker stores the token's hash before the mail call; an unknown outcome sends nothing
      again and leaves the request open, even when the client org is locked or has no agency
      afterwards; a refused address voids it; a send that provably sent nothing is tried again,
      and the fifth such attempt voids it; a locked client org or one with no agency, before
      anything is sent, voids it and sends nothing;
    - a confirmation adds no row to `action_events` and does not change the receipt's version;
    - two orgs: the account's holder, an `admin` of client org A, changes A's address, checks it and withdraws A's
      confirmation through the link; the withdrawal carries `address_changed_since_confirmation`
      and the page shows the added line; a withdrawal through an address unchanged since the
      confirmation does not, nor one after the same checked address was entered again; nothing of client org B changes;
    - the same address `PUT` again while checked sends no code, voids no open request and keeps the
      check's time; while unchecked (its code expired) it sends a new code with 30 minutes and 5
      attempts; a sixth code e-mail for one client org in an hour, or a fourth to one address from
      any orgs, is `429 rate_limited`, and a `viewer`'s refused `PUT` counts toward neither;
    - a person with the client-org role and no account-org row gets `403 not_agency_member`, and a
      client-staff `viewer` with no account-org row gets `403 insufficient_role`, both for a receipt
      that exists and one that does not;
    - an agency person withdraws an agency confirmation; the list shows it `withdrawn`;
    - a withdrawal naming a withdrawn, foreign or client confirmation is `409 not_withdrawable`;
    - a second `{ "as": "agency" }` while one is active is `409 already_confirmed`;
    - the version the agency saw (31/12/2026), two client orgs and two sites:
      - `{ "as": "agency", "receipt_version": 2 }` on a receipt at version 2 confirms version 2, as
        a request without the field does;
      - the receipt gained version 3 after the person saw 2: `409 receipt_version_changed` with
        `current_receipt_version: 3`, no row in the confirmations, no event, no job; the same
        request without the field confirms version 3, as today;
      - a confirm that races the signing of version 3, two transactions held open: either version 2
        is confirmed, or the answer is the `409`; never a row of version 3 for a request that named
        2;
      - version 2 is re-signed under a new `kid` after a revocation: a request naming 2 is
        recorded, with the same `receipt_payload_sha256`, and is not refused;
      - a verification with `receipt_version: 2` is `409` with `current_receipt_version: 1`; with
        `1` it confirms;
      - the order: an active agency confirmation of 2 and the receipt at 3, a request naming 2, is
        `409 already_confirmed`; a receipt that is not confirmable, with a stale version, is
        `409 not_confirmable`; after ten recorded confirmations of version 3, each withdrawn, a
        request naming 2 is `409 receipt_version_changed` and one naming 3 is
        `429 rate_limited`;
      - the roles: a `viewer` who names a stale version gets `403 insufficient_role`, and an
        `approver` with no row in the account org gets `403 not_agency_member`, not the `409`;
      - client org B's receipt named from a session of client org A, once with its right version
        and once with a stale one, is the same `404` as without the field, and the body has no
        `current_receipt_version`;
      - `0`, `-1`, `1.5`, `2147483648`, `null` and a string are `400 validation_failed` and write
        nothing; the field together with `withdraws` is `400 validation_failed`;
      - an agency confirmation of version 2 is withdrawn once the receipt is at version 3, and the
        withdrawal is recorded;
      - after nine recorded confirmations of a version, each withdrawn, eleven calls naming
        another version are `409 receipt_version_changed`; the tenth confirmation is then recorded,
        and once it is withdrawn the next is `429 rate_limited` (the refused calls count toward no
        limit);
      - the dashboard, after a `409 receipt_version_changed`, reloads the receipt and sends no
        second `POST` until the person clicks again, and the version it sends is the one of the
        response that drew the screen.
    - a withdrawal still succeeds once the receipt is no longer confirmable;
    - a request with no checked address, or with one open, gives its own `409` of §3.2, and the
      21st request in an hour is `429`.
12. **Client confirmation:**
    - the link of client A's receipt confirms it;
    - opening the link alone confirms nothing;
    - no log line of the API holds the token (it travels in the fragment and a `POST` body);
    - a wrong token hash returns no row and touches no other org's rows;
    - the address check: a wrong code 5 times locks it, and a code after 30 minutes fails; a wrong,
      an expired and an exhausted code give the same `409 code_invalid` body;
    - a second `POST` is `404`, and so is a link after 7 days;
    - a link of client A never opens a receipt of client B;
    - a change of `confirmation_email` voids open requests;
    - the page shows only its allowlist;
    - `target_host` (31/12/2026) is the signed payload's `target.host` for a
      `cms.publish_post`, also after the site's address changed, and is absent for a connector's
      receipt, for a verification and for a payload that names no host;
    - a second link after a client confirmation shows `client_confirmed_version` and its click
      writes a withdrawal; a third link confirms again; a body with any other field is
      `400 validation_failed` and writes nothing;
    - the client confirmed version 1 and the receipt gained version 2: a new link shows version 1,
      and its click withdraws it;
    - the token is 22 base64url characters and only the SHA-256 of them is stored;
    - `GET …/confirmations` of client A's receipt never lists a row of client B, and names no
      person or address; another agent's key of the same org, and a foreign org, get the generic
      `404`; rows are oldest first, and a withdrawn confirmation's state is `withdrawn`;
    - the public receipt lists `confirmations` only when published, holds no person, address or
      request id, and on a `host_private` receipt holds no JWS and no anchor entry; an unpublished
      or withdrawn `public_id` is the generic `404`.
13. **The JWS:**
    - a confirmation's JWS verifies off-line and names `receipt_payload_sha256`;
    - a confirmation of a verification has `receipt_version` `1`, its `receipt_payload_sha256` is
      that of the stored verification payload, and the builder refuses any other version (a shared
      vector);
    - after a re-signature of the receipt, it still matches;
    - a withdrawal read off-line shows `withdraws`; a lone confirmation is reported with
      `status_not_checked`;
    - no name, address or id is in either;
    - a `levyrail.confirmation_anchor.v1` entry checks against its JWS; checked against a
      receipt's JWS it is `malformed`, and so is a `levyrail.receipt_anchor.v1` entry against a
      confirmation's, and a `levyrail.verification_anchor.v1` entry against an action receipt's;
    - the org's erasure removes the confirmation salts, and nothing is signed for an erased org.
14. **The private pack:**
    - every file in the manifest is present with its sha256;
    - `manifest.jws` verifies against the live key set, and its `files_sha256` matches the list;
    - a pack of 300 files is signed (no 16 KiB problem);
    - with two orgs: a pack whose files add up to 26214401 bytes but would deflate below 25 MiB is
      `413 pack_too_large` on the action, verification and public routes, with a problem body and
      no ZIP bytes, and no list of it is built or signed (the builder's edge: a sum of 26 214 400 bytes is built, 26 214 401 is not); one whose files add up to under the limit but whose served ZIP is over it is `413` too, with no list stored or signed; one whose served ZIP fits but whose worker pack (with `summary.pdf` and `manifest.jws`) is over is `200`, unsigned, its job held; an `approver`'s pack pushed over by `snapshot/` is `413`
      while the `viewer`'s `private_withheld` pack of the same receipt is `200`; the other org's
      pack is unchanged;
    - every JWS in the pack verifies with keys matched against the live set, including one signed
      with a retired key;
    - a pack re-signed with a foreign key carried in its own `jwks.json` never verifies as `valid`;
    - a pack whose copy says `active` for a key the live set has revoked, with a signature after
      `untrusted_from`, never verifies as `valid`;
    - a key's pack and a `viewer`'s pack have no `snapshot/`.
    - with two orgs, a pack whose sum is over the bound (amended 25/12/2026, #2426): its job is
      `queued` about an hour ahead with `lapses` unchanged and is never cancelled for it; each held
      try logs one line naming the receipt and the audience; after a withdrawal brings it under
      the bound the next try signs it; the other org's job is untouched;
    - `evidence/<check>.json` (amended 25/12/2026, #2426): in a verification's pack a non-pass
      read shows exactly the six judge fields and names the rest in `withheld`, sorted, with no
      value; a pass shows its evidence in full with `withheld` `[]`; one read is an object and two
      are an array oldest first; in an action's pack each object equals the receipt's
      `results[]` entry; the shared vectors carry one of each form.
    - a key's or a `viewer`'s pack verifies with `audience` `private_withheld`, its `snapshot`
      entries with `null` size and hash; a `private` signature over a withheld list is refused;
    - a pack signed before a confirmation's withdrawal still verifies `valid`, and its README says
      that a valid manifest does not show that the list is the latest;
    - a `private_withheld` signature over a list with a `snapshot` hash is refused, as is the
      reverse;
    - the `private_withheld` PDF's text holds no `snapshot/` hash; a pack served between a change
      and the next signing has no `summary.pdf` entry and no PDF; after the org's erasure no stored
      list, JWS or PDF of it remains;
    - shared vectors pin each ZIP refusal of §4.2 (method, ZIP64, bit 3 with a 12-byte and with a
      16-byte descriptor, trailing bytes, a stored entry with two sizes, a deflate stream that ends
      early or late, an extra over 256 bytes, a file comment, a version needed of 45, an over-padded deflate stream,
      a name outside the grammar, an entry inflating past its `size`; bytes before the archive, a
      hidden local entry, a local header that differs, each refused extra, a NUL in a name, the
      totals, a line feed after `manifest.jws`), and each anchor-entry result (`malformed`,
      `not_checked`, `too_many`), under `tests/contract/fixtures/evidence-packs/`, run by both SDKs;
    - shared vectors give each result of §4.2's verifier, `unsigned`, `manifest_mismatch` and
      `file_mismatch` included, and an unsigned pack with a changed file gives `file_mismatch`.
    - the amended lines of §4.2: an unlisted or wrongly sized file, damaged or not, is
      `file_mismatch`, and a listed file of the listed size with damaged data is `malformed`; a
      garbled verification entry beside `rechecks/` is `malformed`, a well-formed one proving no
      line is `not_checked`, the same entry with no `rechecks/<id>/receipt.jws` (no folder, or an empty one) is `not_included` in a verification's pack and `malformed` in an action's; a
      JWS file over a bound or not ASCII is one `malformed` line, and a well-formed anchor entry
      that may belong to it is `not_checked`;
15. **The public pack:**
    - it has no `evidence/`, `snapshot/` or `rechecks/` and no client name;
    - a withdrawn public id is the generic `404`;
    - the public route is rate-limited.
16. **Pending and refused signatures:** a confirmation added after the last manifest signature gives a pack with
    no `manifest.jws` and a README that says so; the verifier answers `unsigned`. The next job
    run signs it.
    With two orgs: the pack of a sandbox action, of an open action and of a verification still
    `reading` is unsigned (no list job is queued, and the list's signing claim refuses one), with
    no `summary.pdf`, a README that gives the reason and does not say "pending", and the verifier
    answers `unsigned`; once the action closes or the verification is `done`, its list is signed;
    a real closed action, including one `held_for_review`, gets its signed list; nothing of the
    other org changes.
17. **Deterministic:** two packs from the same rows have identical files.
18. **DSS** (a CI job of its own, with a pinned DSS version, once must-have 4 ships): a pack's
    `.root` and `.tst` from a test timestamp authority validate as a valid timestamp. A test
    authority is never "qualified", and the test does not expect it.
19. **No provider call:** building a pack sends no request to any provider.
20. **The 30-day entitlement** (§2.4): two account orgs, the first with `recheck_30d` and the second
    without, each with a verified original:
    - on day 7, both get their 7-day re-check;
    - after day 30, only the first has a 30-day row;
    - the second has no 30-day row and no `recheck_skipped` event;
    - an org that gains the entitlement before the 30-day due time gets the row; one that loses it
      before then does not.

    The builder writes this case red first.

## 7. Plan (rule 11, each PR stands alone)

1. **C3:** the contracts and spec (re-check fields, confirmation routes and schema, the pack routes
   and manifest), with the OpenAPI marked `planned`. The amendments ride in the same PR:
   - ADR-032 §3.3 (`object_replaced`), §3.4 (siblings), §3.5 (`recheck_failed`), §3.6
     (`rechecks_kind`, `recheck_due`, `since_by: "token"`) and §3.9 (two link columns; and the
     correction that a verification has no `client_id`: its org is the client org);
   - api-spec §6.6 (the public pack, and the link routes);
   - ADR-017 §2.2 (the new rows of §3.2).
2. **C3:** the signing amendments, in one docs PR that C13 gates:
   - ADR-018 §2: `levyrail.confirmation.v1` and `levyrail.evidence_pack.v1`;
   - ADR-018a §2.5: their builders, job kinds and stores;
   - ADR-023 §2.1 and §4.1: the confirmation leaf, and the anchor entry schemas
     `levyrail.confirmation_anchor.v1` and `levyrail.verification_anchor.v1`.
3. **C1:** the migrations, each with RLS and two-tenant tests:
   - the re-check columns, keys and check on `verifications`;
   - `receipt_confirmations`, the requests and `confirmation_signatures`;
   - `holder_person_id` (ADR-017 §2.5) first, as its own migration;
   - `client_confirmation_emails` (the address, `confirmation_email_checked_at`, the code's HMAC),
     `address_changed_since_confirmation` on confirmations, and `confirmation_events`;
   - the leaf table;
   - the manifest store (the three lists, their JWS and their PDFs, deleted by the org's erasure).
4. **C1:** the re-check scheduler, the confirmation and manifest signer jobs, and the pack builder.
5. **C2:** the routes and the link page's API.
6. **C3 (specs) and C16 (code, from 25/12/2026):** the verifiers' new schemas with shared vectors,
   and the SDK, MCP and n8n methods for the pack and the history. Their shapes (amended 25/12/2026):
   - **n8n:** two operations, each for an action or a verification: "Get Evidence Pack" gives the
     ZIP as the item's binary data, "Get Confirmations" the list as JSON;
   - **MCP:** one read tool, `get_confirmations`, offered only once the API serves the route; its
     answer says that a confirmation is a person's statement and verifies nothing. No pack tool: a
     pack is up to 25 MiB of ZIP, which a model cannot read.
7. **C5/C8:** the history and confirmation parts of the receipt page, and the client's link page.
8. **Must-have 4's owner:** the `.tst` files, once the timestamp ships.

## 8. Maintainer decisions (23/12/2026, 7987562826)

Each point follows the proposal except point 1: (1) **changed:** the 7-day re-check is on for every
plan, and the 30-day re-check is for paid plans only, built as an entitlement (§2.4), with nothing
charged yet; (2) a follow-up amendment; (3) no public re-checks in this version; (4) option (a);
(5) as proposed; (6) an unsigned PDF; (7) keep 31 days. The points as they were put:

1. **Re-checks by default:** on for every plan (proposed), or only for paid plans. They use no quota
   either way.
2. **Managed WordPress re-checks before the debut:** the demo's "removed post" case. Proposed: a
   follow-up amendment once C1 states the read. The alternative is to leave it until after the
   debut.
3. **Public re-checks:** none in this version (proposed), or shown on the public page together with
   a decision on ADR-032 §9 point 5.
4. **"Co-signed":**
   - (a) a confirmation recorded and signed by Levyrail, proposed;
   - (b) a real co-signature by the person's own passkey (WebAuthn), which needs the client to make
     one.
5. **Who counts as the agency:** the account org's holder, or a person with a row in the account org
   (ADR-017a), with an `approver` row in the client org (proposed; amended 25/12/2026, since no
   account-org row exists today).
6. **The PDF:** unsigned, with the proof in the signed files (proposed), or signed with PAdES under
   must-have 4's qualified services.
7. **Full verifications' 30-day re-check** keeps the payload for 31 days (ADR-032 §3.5). Keep that
   (proposed), or re-check full verifications at 7 days only.

## 9. Amendment: the client's channel

- Status: **Accepted** by the maintainer, 31/12/2026.

**Why.**

- **The channel.** Every client confirmation comes through the address the agency registered (§3.2, "The
  client's address"), yet the signed record says `channel: "email_link"`, which reads as if it came
  simply from the client. Levyrail cannot tell a client from an agency that registered an address
  it reads (§3.3 already says so for withdrawals).
- **Both kinds.** The agency alone can make both "confirmed by the agency" and a
  client confirmation, by registering its own address. The record should say how each was made,
  not hide it.

**Decision.**

1. **The agency confirms the version it saw:** the rule is in §3.2, "The version the agency saw".
2. **The client's channel says how the address was chosen.**
   - **`channel` becomes a stored column** of `receipt_confirmations`. It was derived from `as` in
     `confirmation_payload_core` and in the list route, so changing the derivation would change the bytes of rows signed before, and of
     every re-signing after a key's revocation (ADR-018a §2.7). The column is added as a generated
     column computed from `as` (the rule `confirmation_payload_core` uses today: `session` for the
     agency, `email_link` for the client), then made an ordinary column (`DROP EXPRESSION`); every
     existing row gets the value it is signed with, with no `UPDATE` (hard rule 3). A
     `BEFORE INSERT` trigger fills new rows. The builder, the list, the public list and the pack
     read the column, never `as`.
   - Rows written after the switch: a client confirmation or withdrawal gets
     `agency_registered_email`; the agency's stays `session`. A row pending signature at the
     switch keeps the value it was written with.
   - **Rollout, because the verifiers' list is closed today** (the TypeScript and Python SDKs, the
     standard, OpenAPI's `ConfirmationChannel`): the new value ships first in the contract, both
     SDK verifiers, the shared vectors and `receipt-standard.md`; the writer starts using it only
     after a release of both SDKs. An older verifier answers `malformed` for a new client JWS, so
     the standard says which release first accepts it. `levyrail.confirmation.v1` keeps its name:
     one key's set of values grows, the shape does not change. (A `v2` was weighed: it makes every
     verifier carry two schemas for one value.)
   - The contract's rule becomes: `agency` is `session`; `client` is `email_link` or
     `agency_registered_email`; `agency` with `agency_registered_email`, or `client` with
     `session`, is refused.
3. **What the pages say:** §3.3's words stay ("Confirmed through a link sent to
   the address the agency registered for the client"), now for every client confirmation and
   withdrawal on the receipt page, the public receipt (the state-only list of a `host_private`
   receipt included, which shows no `channel`) and the PDF. Never "Confirmed by the client"
   alone. `address_changed_since_confirmation` (§3.3) keeps its own line.
4. **Amended by this section:** §3.3 (the `channel` row of
   the schema table, and the column), spec §6.6j, `ConfirmationChannel` and its rule in
   `packages/contracts/src/api/confirmations.ts`, both SDK verifiers and the standard.
5. **Not changed:** who may confirm (§3.2), the limits, the token, the link page's allowlist, and
   the evidence pack's form (a confirmation's JWS is carried as it is).

**Tests** (red first, two account orgs, two client orgs each, two sites): a
new client confirmation's JWS has `agency_registered_email`; a JWS with `email_link` still verifies in both SDKs; `agency` with
`agency_registered_email`, and `client` with `session`, are refused by the contract and both SDKs;
a row signed before the column, re-signed after a key's revocation, gives the same bytes.

**Rejected.** A second schema name for the client channel (every verifier
would need two code paths for one key's value). Dropping client confirmations until a client can
prove itself (a passkey, §8 point 4 option (b)): it stays the later path. The agency can still
make both kinds; the record and the pages now say how each was
made.
