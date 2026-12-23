# ADR-034 — Re-checks at 7 and 30 days, confirmations by agency and client, and the evidence pack

- Status: **Proposed** on 23/12/2026; needs maintainer approval. §8 lists the points that need a
  maintainer decision. This is pre-debut must-haves 5, 6 and 7 (levyrail-ops #4, 7886360251).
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
  (the pack's public route).
- Owners:
  - **C3:** this spec, the contracts, the OpenAPI, the pack's manifest format, the verifiers' checks
    of the new schemas, and the SDK, MCP and n8n methods;
  - **C1:** the tables, RLS and database functions, the re-check scheduler, the signer jobs and the
    pack builder (all in the worker);
  - **C2:** the routes (C3 writes their spec);
  - **C5/C8:** the receipt page's history and confirmation parts, and the client's link page;
  - **C13:** gates the signing, timestamp and anchoring claims, and writes no product code.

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
  (ADR-005 §12, ADR-017 §1). A receipt belongs to the client org. A person of the agency has a
  `users` row in the account org and one in each client org they work on.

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
  ADR-032 §9 point 5 has not decided whether one may be public (its `object_sha256` can give back a
  short id). §8 asks for that decision together with this one.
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

- **As the agency:** a person who has a `users` row in the **account org** (the client org's
  parent) **and** a `users` row in the client org with the role `approver` or above (ADR-017 §2.2).
  - The client's own staff, who have no row in the account org, cannot confirm as the agency.
  - Route: `POST /v1/actions/{id}/confirmations` or `POST /v1/verifications/{id}/confirmations`,
    body `{ "as": "agency" }`, session only, CSRF. The session's org must be the receipt's org.
- **As the client:** through a link e-mailed to the client org's confirmation address (below). It
  needs no account and no login.
  - The client is never named in a request. It is the receipt's own org, so a receipt of client A
    can never be sent to client B (rules 2 and 16).

**The client's address.** A new field `confirmation_email` on the client org's row.

- **Who sets it:** an `admin` of the client org who also has a row in the account org.
- **It is checked first:** a code is e-mailed to it, as ADR-005's e-mail checks are, before any
  request can use it.
- **A change voids** every open request.

**The request:**

1. An agency person (as above) sends
   `POST /v1/actions/{id}/confirmation-requests` or `POST /v1/verifications/{id}/confirmation-requests`
   with an empty body, session only, CSRF.
   - The request row, its event and the e-mail's outbox row commit together (rule 3).
   - There is at most one open request per receipt, and at most 20 requests per org per hour.
2. Levyrail e-mails the address a single-use link, valid 7 days. The link carries a 128-bit random
   token, stored only as its hash.
3. **The link page** (`GET`) shows the receipt and one button, "Confirm as the client". A `GET` never
   confirms, so a mail scanner that opens the link changes nothing.
   - The page is served with `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, and loads
     nothing from another origin.
   - It is rate-limited per IP.
4. **The click** (`POST`, with the token) records the confirmation and consumes the token in one
   transaction, with its event.
   - A foreign, used, expired or voided token, or a receipt that gained a new version after the
     request, is the same generic `404`.

**What the link page shows,** its own allowlist, since a connector-read receipt is not eligible for
the public page:

- `type`, the verdict, each check's `check`, `result` and `checked_at`;
- the receipt's signature status;
- the agency's display name.

It never shows the payload, cost, policy, ids of users, agents or keys, or the address.

### 3.3 The record, its signature, and what "confirmed by the client" means

**The rows:**

- **`receipt_confirmations`** (C1): append-only, under RLS, with a same-org foreign key to the
  receipt. It holds:
  - `org_id`, `receipt_kind`, `receipt_id`, `receipt_version` (1 for a verification) and
    `receipt_payload_sha256`;
  - `as` (`agency` or `client`), `confirmed_at`;
  - `withdraws` (a confirmation id or `null`);
  - the agency user's id, or the request id.
- **The address** stays on the request row only, not in the append-only table. The org's erasure
  removes it there (ADR-010).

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
| `receipt_version`        | The receipt version confirmed, a string     |
| `receipt_payload_sha256` | As above                                    |
| `as`                     | `agency` or `client`                        |
| `channel`                | `session` (agency) or `email_link` (client) |
| `withdraws`              | A confirmation UUID, or `null`              |
| `confirmed_at`           | RFC 3339 UTC with three fraction digits     |

No name, address, user id or org id is in it (ADR-018 §2).

**Withdrawal.** A withdrawal is a new row and a new JWS, with `withdraws` set.

- **Who may withdraw:** an agency person may withdraw either kind; a client may withdraw only
  through a new link.
- **What it cannot do:** a JWS already handed out cannot be recalled. A reader holding only the
  first one learns of the withdrawal only from the pack or the page. The README of the pack says so.

**The words**, on the page and in the pack (rule 10):

- "Confirmed by the agency".
- "Confirmed through a link sent to the address the agency registered for the client". The agency
  sets that address, so this is what a client confirmation proves, and the page says no more.

**Anchoring (an amendment of ADR-023 §2.1 and §4.1).**

- A confirmation's JWS is a third leaf source, in the ADR-023 §2.1 form, with its own leaf and salt
  table under RLS. The org's erasure removes the salt.
- Its anchor entry uses `levyrail.receipt_anchor.v1` with `receipt_version` replaced by
  `confirmation_id`. The exact shape is written in that amendment (C3), and C13 gates it.

**Verifiers.** Both offline verifiers learn the new `typ` and schema, with cross-kind vectors
(C3; C13 gates them).

## 4. The evidence pack (must-have 7)

### 4.1 Routes

- **The private pack:** `GET /v1/actions/{id}/evidence-pack` and
  `GET /v1/verifications/{id}/evidence-pack`.
  - Who may fetch it: a session, or a key with `receipts:read`, under the receipt's own visibility
    (spec §1.4); otherwise `404`.
  - `snapshot/` files (customer content) need a session. A key's pack leaves them out and lists them
    in the manifest as `withheld: "session_only"`.
- **The public pack:** `GET /public/receipts/{public_id}/evidence-pack`, for a public action receipt
  only, with the public parts of §4.2; otherwise the generic `404`. It is rate-limited per IP.
- **The answer:** `200 application/zip`, `Content-Disposition: attachment`,
  `Cache-Control: no-store`.
  - The API assembles the ZIP from stored rows and stored signatures only. It signs nothing and
    calls no provider (rule 5).
  - At most 25 MiB. A larger pack is `413 pack_too_large`, on both routes, and is never built in
    part.

### 4.2 Contents, and the signed manifest

| File                                        | What                                                                                                              | Private | Public    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------- | --------- |
| `manifest.json`, `manifest.jws`             | The manifest (below) and its signature                                                                            | yes     | yes       |
| `README.txt`                                | How to check each file: the open verifiers' commands and the DSS steps (§4.4)                                     | yes     | yes       |
| `receipt.json`                              | The receipt as the API returns it: private, or as `GET /public/receipts/{id}`                                     | yes     | yes       |
| `receipt.jws`                               | Each signature of the receipt, one per line                                                                       | yes     | yes       |
| `jwks.json`                                 | Every public key that a JWS in the pack names, retired ones included, with its status as served (ADR-018 §5)      | yes     | yes       |
| `anchors/<period>.json`                     | The `anchors[]` entries of every JWS in the pack whose leaf is in that period (ADR-023 §4.1)                      | yes     | yes       |
| `anchors/<period>.root`                     | The period's Merkle root as 32 raw bytes, one root per period (ADR-023 §6)                                        | yes     | yes       |
| `anchors/<period>.tst`                      | The RFC 3161 `TimeStampToken` (not the whole `TimeStampResp`) over that root, from must-have 4; absent until then | yes     | yes       |
| `evidence/<check>.json`                     | Each check's stored evidence (the judge's fields, hashes only)                                                    | yes     | no        |
| `snapshot/<check>.json`                     | The object as read, only where the org opted in (ADR-032 §3.7 part 3), and only for a session                     | yes     | no        |
| `rechecks/<id>/receipt.json`, `receipt.jws` | Each re-check's receipt and signatures; their anchors are in `anchors/`                                           | yes     | no (§2.6) |
| `confirmations/<id>.jws`                    | Each confirmation and withdrawal (§3.3); their anchors are in `anchors/`                                          | yes     | yes       |
| `summary.pdf`                               | A readable copy (§4.3)                                                                                            | yes     | yes       |

**The manifest is signed by the worker,** not by a request. ADR-018a §2.5 says the API never signs.

- **When it is signed:** whenever the rows it covers change (a new signature, anchor, re-check or
  confirmation), a job builds and signs it.
- **What a pack serves:** the latest stored JWS. If the rows changed after the last signature, the
  pack carries the unsigned manifest and `manifest.jws` is absent. `README.txt` then says the
  signature is pending.
- **Two manifests:** a public pack has its own, signed the same way, listing only public files.
- **The schema** is `levyrail.evidence_pack.v1`, with header `typ` `levyrail-pack+jws`. It follows
  ADR-018 §2:
  - it holds no time of its own: the pack's time is in the ZIP and the README, outside the
    signature;
  - sizes are strings;
  - each file's meaning is a closed code (`receipt_signature`, `merkle_inclusion`,
    `timestamp_token`, `recheck_receipt`, `confirmation`, `evidence`, `snapshot`, `summary`), never
    free text;
  - at most 500 files, which fits ADR-018's 16 KiB cap. A larger pack is `413`.
- **The builder** is a fourth source of ADR-018a §2.5, `evidence_pack_sign_input(kind, id,
audience)`.
- **What the codes mean** is written in `README.txt`, never more than the file shows. For example:
  "`timestamp_token`: a timestamp authority dated this root; DSS reports whether that authority is
  qualified."
- **Deterministic:** the same rows give the same files and manifest. The ZIP's entries follow the
  manifest's order, with fixed entry times.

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

### 4.4 The EU DSS validator: what it checks and what it does not

`README.txt` states this, and so does the product:

- **DSS checks the timestamp.**
  - Give DSS `anchors/<period>.root` as the signed (original) document and `anchors/<period>.tst` as
    a detached timestamp. The token's `messageImprint` is the SHA-256 of that 32-byte file, so
    DSS's own hash of the file matches.
  - DSS reports whether the timestamp is valid and its time.
  - Whether it is **qualified** is DSS's conclusion from the EU trusted lists at validation time,
    with the authority's chain and revocation data. Levyrail does not state it.
- **The open verifiers check the rest:**
  - the receipt's signature (Ed25519 JWS against `jwks.json`);
  - the leaf and path up to that root (ADR-023 §4.2);
  - each re-check, confirmation and the manifest.

  DSS does not check these. Levyrail's JWS is not a JAdES signature, and this ADR does not make it
  one.

- **Together** they show three things:
  - the receipt was signed by Levyrail's key;
  - it is in that day's tree;
  - a timestamp authority dated that tree's root.
- **Not shown** (as ADR-023 §4.3): that the receipt is true, that the action happened at that time,
  or that no receipt was left out.

## 5. Hard rules

- **Rule 2:**
  - every route takes the tenant from the credential;
  - the client link takes it from the request row its token points to;
  - a client is always the receipt's own org;
  - foreign ids are the generic `404`.
- **Rule 3:** a re-check's row, event and job commit together. So do a confirmation, its event and
  its signing job; a request with its outbox row; and a token's use with its confirmation.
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
    - an unverified receipt gives `409 not_confirmable`.
12. **Client confirmation:**
    - the link of client A's receipt confirms it;
    - a `GET` alone confirms nothing;
    - a second `POST` is `404`, and so is a link after 7 days;
    - a link of client A never opens a receipt of client B;
    - a change of `confirmation_email` voids open requests;
    - the page shows only its allowlist.
13. **The JWS:**
    - a confirmation's JWS verifies off-line and names `receipt_payload_sha256`;
    - after a re-signature of the receipt, it still matches;
    - a withdrawal read off-line shows `withdraws`;
    - no name, address or id is in either.
14. **The private pack:**
    - every file in the manifest is present with its sha256;
    - `manifest.jws` verifies;
    - every JWS in the pack verifies off-line with `jwks.json`, including one signed with a retired
      key;
    - a key's pack has no `snapshot/`.
15. **The public pack:**
    - it has no `evidence/`, `snapshot/` or `rechecks/` and no client name;
    - a withdrawn public id is the generic `404`;
    - the public route is rate-limited.
16. **Pending signature:** a confirmation added after the last manifest signature gives a pack with
    no `manifest.jws` and a README that says so. The next job run signs it.
17. **Deterministic:** two packs from the same rows have identical files.
18. **DSS** (a CI job of its own, with a pinned DSS version, once must-have 4 ships): a pack's
    `.root` and `.tst` from a test timestamp authority validate as a valid timestamp. A test
    authority is never "qualified", and the test does not expect it.
19. **No provider call:** building a pack sends no request to any provider.

## 7. Plan (rule 11, each PR stands alone)

1. **C3:** the contracts and spec (re-check fields, confirmation routes and schema, the pack routes
   and manifest), with the OpenAPI marked `planned`. The amendments ride in the same PR:
   - ADR-032 §3.3 (`object_replaced`), §3.4 (siblings), §3.5 (`recheck_failed`), §3.6
     (`rechecks_kind`, `recheck_due`, `since_by: "token"`) and §3.9 (two link columns; and the
     correction that a verification has no `client_id`: its org is the client org);
   - api-spec §6.6 (the public pack).
2. **C3:** the signing amendments, in one docs PR that C13 gates:
   - ADR-018 §2: `levyrail.confirmation.v1` and `levyrail.evidence_pack.v1`;
   - ADR-018a §2.5: their builders, job kinds and stores;
   - ADR-023 §2.1 and §4.1: the confirmation leaf and its anchor entry.
3. **C1:** the migrations, each with RLS and two-tenant tests:
   - the re-check columns, keys and check on `verifications`;
   - `receipt_confirmations`, the requests and `confirmation_signatures`;
   - `confirmation_email` on orgs;
   - the leaf table;
   - the manifest store.
4. **C1:** the re-check scheduler, the confirmation and manifest signer jobs, and the pack builder.
5. **C2:** the routes and the link page's API.
6. **C3:** the verifiers' new schemas with shared vectors, and the SDK, MCP and n8n methods for the
   pack and the history.
7. **C5/C8:** the history and confirmation parts of the receipt page, and the client's link page.
8. **Must-have 4's owner:** the `.tst` files, once the timestamp ships.

## 8. Needs maintainer decision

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
5. **Who counts as the agency:** a person with rows in both the account org and the client org
   (proposed).
6. **The PDF:** unsigned, with the proof in the signed files (proposed), or signed with PAdES under
   must-have 4's qualified services.
7. **Full verifications' 30-day re-check** keeps the payload for 31 days (ADR-032 §3.5). Keep that
   (proposed), or re-check full verifications at 7 days only.
