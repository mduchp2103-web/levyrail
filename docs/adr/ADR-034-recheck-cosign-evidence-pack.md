# ADR-034 — Re-checks at 7 and 30 days, confirmations by agency and client, and the evidence pack

- Status: **Proposed** on 23/12/2026; needs maintainer approval. §8 lists the points that need a
  maintainer decision. This is pre-debut must-haves 5, 6 and 7 (levyrail-ops #4, 7886360251).
- Date: 2026-12-23
- Ticket: pre-Product-Hunt items 5 (re-check), 6 (co-signed receipts) and 7 (evidence pack) · hard
  rules 2, 3, 5, 6, 10 and 16
- Builds on: ADR-032 (verify only; a re-check **is** a verification), ADR-018 and ADR-018a (signed
  receipts), ADR-023 (anchoring), ADR-031 (the public receipt page), api-spec §6.6 (publication).
- Depends on: must-have 4's ADR (dual anchoring: the eIDAS RFC 3161 timestamp on the day's root,
  its owner to be named). This ADR only gives the timestamp token its place in the pack (§4).
- Owners:
  - **C3:** this spec, the contracts, the OpenAPI, the pack's manifest format, the verifiers' pack
    check, and the SDK, MCP and n8n methods;
  - **C1:** the tables, RLS and database functions, the re-check scheduler and the pack builder in
    the worker;
  - **C2:** the routes (C3 writes their spec);
  - **C5/C8:** the proof page's history and confirmation parts;
  - **C13:** gates the signing, timestamp and anchoring claims and writes no product code.

## 1. Context

Three must-haves extend one receipt over time and to more readers:

- **5, re-check:** "Re-check after 7 days (30 days follows). Detects a removed post, edited content
  or a reversed refund. The original receipt never changes; a re-check is a new linked record."
- **6, co-signed receipts:** "the agency and its client confirm on the proof page."
- **7, evidence pack:** "receipt, eIDAS token, inclusion proof, snapshot at check time, re-check
  history. Checkable with the EU DSS validator."

What exists today: a receipt is read once, when the action is verified. Nothing reads it again.
Nobody but Levyrail signs anything about it. A reader can fetch the public receipt
(`GET /public/receipts/{public_id}`) and check its signature and anchor with the open verifiers,
one file at a time.

## 2. Re-checks (must-have 5)

### 2.1 A re-check is a verification

A re-check reuses ADR-032 whole. It is one new `verifications` row, with the same verdicts, the
same judge, the same evidence, its own receipt (`levyrail.verification_receipt.v1`) and its own
anchor. Nothing about the original changes: not its row, not its verdict, not its receipt.

Two kinds of original can be re-checked:

| Original                                                     | `expected` and `type` from                        | `since` is                                  | Payload kept until                                                      |
| ------------------------------------------------------------ | ------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------- |
| an action, `VERIFIED` (a `connector_read` or a `public_url`) | the action's snapshot payload, as stored          | the execution token's issue time (F1 §4a.1) | the action's own retention; erasure removes it (ADR-032 `payload_gone`) |
| a verification, `VERIFIED`, tier `full`                      | the first verification's `payload` (ADR-032 §3.5) | the first verification's `since`            | the last re-check, at most 31 days (ADR-032 §3.5)                       |

- **Lite verifications are not re-checked by Levyrail.** Their payload is gone after the verdict
  (ADR-032 §3.5). The caller may send a new verification.
- **Only `VERIFIED` originals are re-checked.** A re-check answers "is it still as it was?", which
  has no meaning for an original that was never confirmed.
- **The same object, read again.** The re-check reads the object the original's evidence names
  (its `object_id`), not a new search. For "found by key" types it passes that id as
  `reported_object_id`, so a different object with the same handle never passes.

### 2.2 The link, and an amendment of ADR-032 §3.6

The new row carries what it re-checks:

- **`rechecks_kind`:** `action` or `verification`;
- **`rechecks_of`:** the original's id (an action id or a verification id);
- **`recheck_due`:** `7d` or `30d`.

ADR-032's receipt key table gains `rechecks_kind` and `recheck_due` next to `rechecks_of`. Each is
`null` on a verification that re-checks nothing. This is the one amendment of ADR-032 here, listed
in §7.

### 2.3 When

- **Due times:** 7 days and 30 days after the original's verdict time (`decided_at` for a
  verification; the verification time of the action's latest `VERIFIED` verification).
- **The scheduler** (C1) writes the re-check's row, its event and its job in one transaction at
  the due time (rule 3). It runs at most a configured number per minute
  (`LEVYRAIL_RECHECK_RATE`), so a busy day spreads out.
- **Late is fine, early is not.** A re-check may run up to 24 hours late (an outage, the rate
  limit). It never runs early. The receipt carries its own `checked_at`, so a late one says when it
  really read.
- **Each due time runs once.** A unique key `(rechecks_kind, rechecks_of, recheck_due)` stops a
  second one. A re-check that ends `UNVERIFIABLE` is not run again by Levyrail.
- **Who is re-checked:** every eligible original of an org that has re-checks on. Whether that is
  every plan by default is a maintainer decision (§8).
- **Cost and quota:** re-checks are reads with a declared cost of `0` (rule 7) and do not count on
  the org's quota (ADR-032 §3.8).

### 2.4 Drift

A re-check whose verdict is not `VERIFIED` has **drifted**. Its code says how:

| What happened at the source          | Verdict and code (by ADR-032 §3.3)                                   |
| ------------------------------------ | -------------------------------------------------------------------- |
| the post or page was removed         | `NOT_FOUND` (`item_not_found`, `page_not_found`, …)                  |
| the content was edited               | `MISMATCH` (`title`, `text`, `properties`, …)                        |
| the status was changed (unpublished) | `MISMATCH` (`status`)                                                |
| the refund was reversed or failed    | `MISMATCH` (`status`) or `PENDING`, by the payment adapter's judge   |
| the source could not be read         | `UNVERIFIABLE`: **not** drift. It says only that the re-check failed |

- **Drift is a fact about the source, not a judgement of the agent.** An edit made later by a
  person is drift too. The text says "changed since it was verified", never "the agent lied".
- **A drifted re-check** sets `drifted: true` on ADR-032's webhook `verify_only.completed`, and the
  org's dashboard shows it (C5/C8). An `UNVERIFIABLE` re-check sets `drifted: false` and
  `recheck_failed: true`.
- **No re-check ever "fixes" anything.** It writes nothing at the source (rule 5).

### 2.5 What a reader sees

The original's receipt page gains a **history** list, below the original and never instead of it:

```
Verified 2026-12-23 09:14 UTC  (this receipt)
Re-checked after 7 days, 2026-12-30 09:20 UTC: still as verified
Re-checked after 30 days, 2027-01-22 09:15 UTC: changed since it was verified (the title differs)
```

- Each line links the re-check's own receipt. A reader checks each signature separately.
- The history comes from the database's links, so it is Levyrail's list. The pack (§4) carries each
  re-check's signed receipt, so a reader can check each one, but no signature covers the list as a
  whole. The page says so in one line: "Each re-check is signed on its own; the list is Levyrail's."
- On a public page, a re-check is shown only if the original is public. A re-check has no public
  page of its own (ADR-032 §9 point 5 stays open).

## 3. Confirmations by agency and client (must-have 6)

### 3.1 What a confirmation is, and what it is not

A **confirmation** is a person's statement, recorded and signed by Levyrail: "I have seen this
receipt, and I confirm it as the `<agency | client>`."

- **It is not a signature by that person** in any legal sense, and not an eIDAS signature. The
  person holds no key; Levyrail records and signs. The page says "Confirmed by the client", never
  "signed by", "approved" or anything with a legal, tax or compliance meaning (rule 10).
- **It confirms the receipt as it is.** It names the exact JWS it confirms, by hash. A new receipt
  version or a re-check needs its own confirmation.
- **It adds no verification.** The verdict comes only from the source read (rule 6). A confirmation
  of an unverified receipt is refused (§3.2).

The term "co-signed" in the must-have is kept for this feature in plans, but the product text uses
"confirmed". A real co-signature by the person's own key (a passkey) is a maintainer decision (§8).

### 3.2 Who may confirm, and how

**Eligible receipts:** an action receipt that is `VERIFIED` and signed, or a verification receipt
that is `VERIFIED` and signed. Anything else is `409 not_confirmable`.

**The agency** is a user of the org that owns the receipt, with the role `approver` or above
(ADR-017 §2.2, the same reasoning as ADR-032 §3.2: it attests in the org's name).
`POST /v1/receipts/{kind}/{id}/confirmations` with `{ "as": "agency" }`, session only, CSRF.

**The client** is a person outside the org, reached through the org's client record:

1. An agency user asks for it: `POST /v1/receipts/{kind}/{id}/confirmation-requests` with
   `{ "client_id" }`. The client must belong to the org (same-tenant check). Levyrail e-mails the
   client record's confirmation address a single-use link, valid 7 days.
   - **The address:** a new field `confirmation_email` on the client record, set by an `admin`. It
     is checked once by a code (as ADR-005's e-mail checks) before any request can use it.
2. The client opens the link: a page that shows the receipt (as the public page shows it) and one
   button, "Confirm as <client display name>". It needs no account and no login.
3. The click records the confirmation. The link stops working at once.

- **Rule 2:** the org, the client and the receipt come from the request record that the link's
  token points to, never from the page or the body. The token is 128-bit random, stored only as a
  hash, single-use, and expires. A foreign, used or expired token is the same generic `404`.
- **What the client is shown** is only what the public receipt page shows (api-spec §6.6): no
  payload, cost, policy or ids. The receipt does not have to be public for this: the link is the
  client's own way in, for this one receipt.

### 3.3 The record, and its signature

One row per confirmation in `receipt_confirmations` (C1), append-only, under RLS:

- `org_id`, `client_id` (for a client), `receipt_kind`, `receipt_id`, `receipt_jws_sha256`;
- `as` (`agency` or `client`), `confirmed_at`;
- the user id (agency), or the request id (client);
- the e-mail address the link was sent to, for the org's own audit only.

Levyrail signs each confirmation under a new schema, `levyrail.confirmation.v1`, with the receipt
keys (ADR-018a). The header `typ` is `levyrail-confirmation+jws`. Its payload holds:

| Key                  | Value                                                                   |
| -------------------- | ----------------------------------------------------------------------- |
| `iss`                | As ADR-018 §2                                                           |
| `schema`             | `levyrail.confirmation.v1`                                              |
| `confirmation_id`    | The row's UUID                                                          |
| `receipt_kind`       | `action` or `verification`                                              |
| `receipt_id`         | The action or verification UUID                                         |
| `receipt_jws_sha256` | The sha256 of the confirmed JWS, in ASCII                               |
| `as`                 | `agency` or `client`                                                    |
| `confirmed_at`       | RFC 3339 UTC with three fraction digits                                 |
| `channel`            | `session` (agency) or `email_link` (client): how the person was reached |

No name, e-mail address, user id or client id is in it (ADR-018 §2). The proof page shows the
client's display name from the org's records next to it, as Levyrail's statement, outside the
signature.

**Anchoring:** a confirmation's JWS joins the day's tree like any other (ADR-023 §2.1 form). Its
anchor shows that the confirmation existed by that day.

**Withdrawal:** a confirmation is never deleted or changed. A person who confirmed by mistake asks
the agency, which records a **withdrawal** (`as` stays, a new row with `withdraws` = the first
one's id, signed the same way). The page then shows both lines.

## 4. The evidence pack (must-have 7)

### 4.1 The route

- `GET /v1/actions/{id}/evidence-pack` and `GET /v1/verifications/{id}/evidence-pack`: a session or
  a key with `receipts:read`, same visibility as the receipt (spec §1.4); otherwise `404`.
- `GET /public/receipts/{public_id}/evidence-pack`: the same pack, without the parts a public
  reader may not see (§4.2), for a public receipt only; otherwise the generic `404`.
- **The answer:** `200 application/zip`, `Content-Disposition: attachment`, `Cache-Control:
no-store`. It is built on request from stored rows. Nothing is fetched from a provider while
  building it (rule 5).
- **Size:** at most 25 MiB. A larger pack (many snapshots) answers `413 pack_too_large`, with the
  manifest alone available at `…/evidence-pack/manifest`.

### 4.2 The contents

| File                                 | What                                                                                                               | Private | Public                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------- | ------------------------------ |
| `manifest.json`                      | `levyrail.evidence_pack.v1`: each file's path, size and sha256, the pack's time, and what each file proves (below) | yes     | yes                            |
| `README.txt`                         | How to check each file, with the commands of the open verifiers and the DSS steps (§4.4)                           | yes     | yes                            |
| `receipt.json`                       | The receipt as the API returns it: private, or public as `GET /public/receipts/{id}`                               | yes     | yes                            |
| `receipt.jws`                        | Each signature of the receipt, one per line                                                                        | yes     | yes                            |
| `jwks.json`                          | The key set as served at pack time (ADR-018 §5), so the pack checks off-line                                       | yes     | yes                            |
| `anchors/<period>.json`              | The receipt's `anchors[]` entries: salt, path, root and chains (ADR-023 §4.1)                                      | yes     | yes                            |
| `anchors/<period>.root`              | The day's Merkle root as 32 raw bytes: the data the timestamp covers                                               | yes     | yes                            |
| `anchors/<period>.tsr`               | The RFC 3161 timestamp token over that root, from must-have 4. Absent until that ships, and the manifest says so   | yes     | yes                            |
| `evidence/<check>.json`              | Each check's stored evidence (the judge's fields, hashes only)                                                     | yes     | no                             |
| `snapshot/<check>.json`              | The object as read at check time, only where the org opted in (ADR-032 §3.7 part 3)                                | yes     | no                             |
| `rechecks/<id>/receipt.json`, `.jws` | Each re-check's receipt and signatures, and its anchor files as above                                              | yes     | yes, if the original is public |
| `confirmations/<id>.jws`             | Each confirmation and withdrawal (§3.3), with its anchor files                                                     | yes     | yes                            |
| `summary.pdf`                        | A readable summary (§4.3)                                                                                          | yes     | yes                            |

- **Integrity of the pack:** `manifest.json` is itself signed: `manifest.jws`, schema
  `levyrail.evidence_pack.v1`, header `typ` `levyrail-pack+jws`, with the receipt keys. A reader
  checks the manifest's signature, then each file's sha256.
- **What the manifest says each file proves**, in fixed words. For example: "`anchors/2026-12-23.tsr`:
  a qualified timestamp authority attests that the root existed by its time". The words never say
  more than the file does.
- **Deterministic:** the same rows give the same files and the same manifest, apart from the pack's
  own time. ZIP entries are stored in manifest order with fixed timestamps.

### 4.3 The PDF

`summary.pdf` is a readable copy, not the proof:

- the receipt's main lines, as the receipt page shows them;
- the history of §2.5 and the confirmations of §3;
- each file of the pack with its sha256, and how to check it;
- a QR to the public page when the receipt is public (ADR-031's rule).

It holds no customer content beyond what the receipt page shows. Its first line says: "This
summary is a copy. The proof is in the signed files of this pack." Whether the PDF itself is signed
(PAdES) is left to must-have 4's ADR, which owns the qualified services.

### 4.4 Checking it with the EU DSS validator

What DSS checks, and what it does not, stated as such in `README.txt`:

- **DSS checks the qualified timestamp.** `anchors/<period>.tsr` is a detached RFC 3161 token over
  `anchors/<period>.root`. In DSS, the root file is the signed data and the token is the
  timestamp. DSS reports whether the timestamp is valid and qualified, and its time.
- **The open verifiers check the rest.** The receipt's signature (Ed25519 JWS against
  `jwks.json`), the leaf and path up to that root (ADR-023 §4.2), and each re-check and
  confirmation. DSS does not check these. Levyrail's JWS is not a JAdES signature, and this ADR
  does not make it one.
- **Together** they show: the receipt was signed by Levyrail's key; it is in that day's tree; and a
  qualified timestamp authority dated that tree's root.
- **Not shown** (as ADR-023 §4.3): that the receipt is true, that the action happened at that time,
  or that no receipt was left out.

## 5. Hard rules

- **Rule 2:** every route takes the tenant from the credential, or for the client link from the
  request record its token points to. A client must belong to the org. Foreign ids are the generic
  `404`.
- **Rule 3:** a re-check's row, event and job commit together. So do a confirmation, its event and
  its signing job, and a confirmation request with its e-mail outbox row.
- **Rule 5:** re-checks only read. The pack is built from stored rows only. Nothing is resent.
- **Rule 6:** a re-check's verdict comes from its own stored read. A confirmation adds no
  verification and is refused on an unverified receipt.
- **Rule 10:** "confirmed", never "signed by" or "approved". The pack says what DSS checks and what
  it does not. No legal, tax or compliance claim.
- **Rule 16:** every test runs two orgs, two clients and two sites.

## 6. Acceptance tests (two orgs, two clients, two sites)

1. **Re-check, still as verified:** a `notion.create_page` action verified on day 0, re-checked on
   day 7 (a fake clock): a new verification row with `rechecks_kind: action`, `recheck_due: 7d`,
   `VERIFIED`, its own signed receipt. The original's row, receipt and JWS bytes are unchanged.
2. **Drift:** the page's title changed before day 30: `MISMATCH`, `drifted: true`, the webhook is
   sent once, and the history line says "changed since it was verified".
3. **Removed:** the page is gone: `NOT_FOUND`, `drifted: true`.
4. **Unreadable:** no credential on day 7: `UNVERIFIABLE`, `drifted: false`,
   `recheck_failed: true`, not run again.
5. **Once per due time:** two scheduler runs give one re-check. A re-check runs late but never
   early.
6. **Erased:** after the org's erasure, the day-30 re-check is `UNVERIFIABLE` with `payload_gone`.
7. **Not eligible:** a `FAILED` or `UNKNOWN` original and a lite verification get no re-check.
8. **Agency confirmation:** an `approver` confirms; a `viewer` gets `403 insufficient_role`; an
   unverified receipt gives `409 not_confirmable`. The confirmation's JWS verifies, names the
   receipt's JWS hash, and holds no name or id.
9. **Client confirmation:**
   - a link to org A's client confirms org A's receipt;
   - a second click is `404`; a link after 7 days is `404`;
   - org B's client id in org A's request is `404`;
   - the page shows nothing beyond the public receipt's fields.
10. **Withdrawal:** a withdrawal is a new signed row, and both lines show.
11. **The pack, private:** every file listed in the manifest is present with the right sha256. The
    manifest's signature verifies. The receipt, anchors, re-checks and confirmations each verify
    off-line with `jwks.json`.
12. **The pack, public:** no `evidence/` or `snapshot/` file; a withdrawn public id gives the
    generic `404`.
13. **Deterministic:** two packs from the same rows have the same manifest apart from its time.
14. **DSS:** a pack built in CI with a test timestamp authority's token validates in DSS (a pinned
    DSS version, in a CI job of its own) once must-have 4 ships. Until then the `.tsr` is absent and
    the manifest says so.
15. **No provider call:** building a pack makes no request to any provider.

## 7. Plan (rule 11, each PR stands alone)

1. **C3:** the contracts and spec (re-check fields, confirmation routes and schema, the pack routes
   and manifest), the OpenAPI marked `planned`, and the ADR-032 §3.6 amendment (§2.2).
2. **C1:** migrations: the re-check columns and unique key on `verifications`; `receipt_confirmations`
   and confirmation requests; `confirmation_email` on clients; each with RLS and two-tenant tests.
3. **C1:** the re-check scheduler; the confirmation signer job; the pack builder.
4. **C2:** the routes, including the client link page's API.
5. **C3:** the verifiers' checks for `levyrail.confirmation.v1` and the pack's manifest, with shared
   vectors; SDK, MCP and n8n methods for the pack and the history.
6. **C5/C8:** the history and confirmation parts of the receipt page, and the client's link page.
7. **Must-have 4's owner:** the `.tsr` files, when the timestamp ships.

## 8. Needs maintainer decision

1. **Re-checks by default:** on for every plan (proposed), or only for paid plans. They count on no
   quota either way.
2. **"Co-signed":** a confirmation recorded and signed by Levyrail (proposed), or a real
   co-signature by the person's own passkey (WebAuthn), which needs the client to create one.
3. **The client's address:** one `confirmation_email` per client record (proposed), or several.
4. **The PDF:** unsigned, with the proof in the signed files (proposed), or signed with PAdES under
   must-have 4's qualified services.
5. **The 30-day re-check of a full verification** needs its payload kept for 31 days (ADR-032 §3.5).
   Keep that (proposed), or re-check full verifications at 7 days only.
