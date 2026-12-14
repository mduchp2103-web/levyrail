# ADR-021 — KSeF: check that KSeF holds the invoice file whose hash a person approved

- Status: **Proposed** (wave 2; coordinator 7660896156 item 1). The KSeF facts are not yet
  confirmed (§1.1), and D-k0 must be answered first (§4). No code before both (hard rule 8).
- Date: 2026-12-13
- Ticket: wave 2 connectors · hard rules 1, 2, 5, 6, 8, 10 and 16
- Why an ADR before a spec: `docs/connectors/TEMPLATE.md` says KSeF needs one. Its §1 calls
  sending an invoice a legal act. Its §2 item 1 forbids reads other than `GET` without an ADR and a
  founder decision.
- Amends:
  - `docs/connectors/TEMPLATE.md` §2 item 1 and §5 test 2, F1 §4 ("only `GET`"), the
    `packages/connectors-verified/src/port.ts` header and `docs/audit/scope.md` item 11: a **new
    class of exception**, a read-only credential that reads by `POST` (§2.4). ADR-011b §2.2 (the
    port's one `POST`) is the precedent.
  - F1 §5 and §5a (the account's `host` and one account per provider): one account per NIP and
    environment (§2.5).
  - ADR-014 §2.4 and api-spec §4.16 (sandbox keys and connector types; §2.6).
  - The receipt contract: one provider, one type, new codes (§2.7).
- Owners of the code that follows:
  - C3: the spec, the adapter, the contract and the docs;
  - C1: the provider in the database (`need-migration`) and the worker's reads;
  - C5: the dashboard (connect, the receipt line);
  - C2: the public receipt's rules (§2.7).

## 1. Context

KSeF (Krajowy System e-Faktur) is Poland's national e-invoicing system, phased in from 1/2/2026
for large taxpayers, 1/4/2026 for the rest, and 1/1/2027 for the smallest. A structured invoice is
issued by sending it to KSeF, which gives it a KSeF number. Agents of Polish clients of an agency
may issue invoices there. Today Levyrail can approve that only as `http.request`, which ends
`self_reported`.

KSeF is unlike every other connector in four ways:

1. **Issuing an invoice is a legal and tax act.** Levyrail makes no tax, invoice or compliance claim
   (hard rule 10). This ADR fixes the one sentence Levyrail may say (§2.2) and every surface that
   shows it (§2.7).
2. **Its reads use `POST`:** login and the metadata search.
3. **Every invoice is tax data and often personal data.** A sole trader's NIP is personal data.
4. **How a third party logs in is changing.** The regulation in force allows login with a KSeF
   **token** only until 31/12/2026, then KSeF **certificates** only. The Ministry of Finance
   published a draft amendment on 27/10/2026: tokens made before 1/1/2027 would work until
   30/11/2027 at most, and new tokens would have a shorter validity. Its adoption is not confirmed.
   Hence D-k0.

### 1.1 Facts not yet confirmed

These come from community mirrors of the Ministry's documentation and from reviewers' memory. Each
is confirmed in `CIRFMF/ksef-docs`, the official interface specification and the TEST environment
**before** the spec PR, and the result is posted on #278. Owner: C3. A fact that turns out wrong is
fixed by amending this ADR, never by silently changing the code.

- Every endpoint path of §2.4, the version prefix and the three hosts of §2.6.
- The login flow and how the token is encrypted. Sources say the plaintext `token|timestamp-ms` is
  encrypted with RSA-OAEP SHA-256 to a key whose usage is `KsefTokenEncryption`; an ECDH variant
  may exist.
- Whether the token's permissions can be read with the token itself, and that they are fixed when
  the token is generated.
- The metadata fields, as sources describe them:
  - `ksefNumber`;
  - `invoiceHash` (SHA-256 in Base64);
  - `invoicingDate` (KSeF's time of receipt) and `acquisitionDate` (the time the number was given);
  - `invoicingMode` (`Online` or `Offline`);
  - `seller.nip`;
  - the gross amount and its currency, and the invoice type (`VAT`, `KOR`, …);
  - the query's required filters (`subjectType`, `dateRange`).
- That the gross amount is a JSON number.
- The KSeF number format: `^[0-9]{10}-[0-9]{8}-[0-9A-F]{12}-[0-9A-F]{2}$`, 35 characters, ending
  in a CRC-8 check.
- The status of the regulation of §1 item 4.

## 2. Decision

### 2.1 One type, delegated, file hash bound

`ksef.send_invoice` is delegated (ADR-007). The agent sends the invoice with **its own** KSeF
access. Levyrail never sends, corrects, cancels or re-sends an invoice, and has no credential that
could. The payload is closed, canonical JSON:

| Field            | Rule                                                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `seller_nip`     | 10 digits with a valid NIP check digit; it must name one of **the org's own** KSeF accounts (§2.5), else `account_mismatch`                                                      |
| `invoice_sha256` | 64 lower-case hex characters: the SHA-256 of the exact invoice XML file the agent will send                                                                                      |
| `gross`          | `{amount_micros, currency}`: the invoice's gross total, positive, `bigint` micro-units as a digit string, a known ISO 4217 currency, a whole number of minor units (hard rule 1) |
| `issue_date`     | `YYYY-MM-DD`                                                                                                                                                                     |
| `summary`        | 1–500 characters on one line: the agent's own words for the approver                                                                                                             |
| `account`        | optional: the UUID of the org's KSeF account (F1 §2)                                                                                                                             |

- **Out of scope, refused at prepare:**
  - a correcting invoice (`KOR`) or a zero or negative total (`invalid_amount`);
  - the seller's own invoice number (it can carry a client's name);
  - the buyer's identifier (an unsalted hash of a 10-digit NIP or an 11-digit PESEL is reversed by
    brute force, so it would be the identifier itself).

  The file's hash already binds the buyer and the number.

- **The approver sees** `seller_nip`, `gross`, `issue_date`, the agent's summary, and the
  **full** `invoice_sha256`. The approval binds the full hash by the snapshot (hard rule 4). The
  dashboard says plainly that the person approves "the file with this hash, which the agent holds",
  not a file they have read.
- **Chat:** this type is not in the ADR-013 table, so a chat message about it shows no fields and
  no buttons ("Open in dashboard" only).
- Estimate: a declared `0` (F1 §2a). Default policy (ADR-008): `REQUIRE_APPROVAL`. It has no undo:
  a sent invoice is corrected by a new correcting invoice, never reversed (and ADR-020, when it
  merges, lists the type under "no undo").

### 2.2 What a read must prove, and the only sentence Levyrail says

The agent reports the KSeF number (`external_action_id`). It is checked against the regex and the
CRC of §1.1 **before any call**, and refused at report otherwise: the number goes into a URL path. A
number whose NIP part is not the account's NIP is refused at report (`account_mismatch`): there is
no read, so there can be no `mismatch`.

The worker makes **one** metadata query. Its body is built only from a closed template:

- `subjectType` is `Subject1` (the seller);
- the `dateRange` is the KSeF number's own date, plus or minus one day;
- the query filters on the KSeF number.

The answer must contain **exactly one** invoice and no further page; anything else is `unknown` /
`malformed`. Checks, in order:

1. **Found.**
   - None, within ADR-015's bounded re-checks: `pending` (a search may lag the number); when the
     bound is reached, `unknown` / `item_not_found`.
   - The answer's `ksefNumber` must equal the reported one (`malformed`).
   - `seller.nip` must equal the account's NIP: `mismatch` / `wrong_parent`. This one is read.
2. **The approved file.** KSeF's own `invoiceHash` is Base64; decoded to hex, it must equal
   `invoice_sha256` (`mismatch` / `content_hash`). Levyrail **never downloads the file**. The
   metadata hash is KSeF's own record, read independently with the org's credential, and the worker
   never holds an invoice.
3. **The approved fields.** The gross amount and its currency equal the payload's (`amount`,
   `currency`), and so does the issue date (`issue_date`). The amount is read **losslessly**: the
   answer is parsed with a reader that keeps the raw text of the number token. It is never parsed by
   `JSON.parse` into a JS `number`. The strict parser of `packages/money` (digits, an optional
   point, at most 6 fraction digits) turns it into a `bigint` (hard rule 1). A type other than `VAT`
   is `mismatch` / `invoice_type`.
4. **Made for this action.**
   - `invoicingDate` (KSeF's receipt of the file) **and** `acquisitionDate` (the number given) are
     both after the execution token. Earlier is `mismatch` / `object_older_than_token`.
   - Within **2 seconds** of the token is `unknown` / `same_second_as_token`, a stated margin for
     clock skew as F1 §4b gives Slack.
   - `invoicingMode` `Offline` is `unknown` / `offline_invoice`: an offline invoice is dated by its
     issuer, not by KSeF's receipt.
   - The issue date is the seller's statement and is never used for time.
5. **Used once.** The evidence key is `(org_id, "ksef:<env>", "<ksefNumber>")`, so a TEST and a PRD
   invoice never share a key.

Login errors and the port's failures keep their codes (F1 §4). An expired, revoked or withdrawn
credential, or a login status that fails or does not finish within the bound, is `unknown` /
`no_credential`. A `429` is `unknown` / `provider_unavailable`, never retried past the bound.

**What `VERIFIED` means, and the only sentence Levyrail says (hard rule 10):**

> "KSeF holds invoice <KSeF number> for the seller's NIP, received after the approval. Its file has
> the SHA-256 that was approved, and its gross total, currency and issue date are the approved ones.
> Levyrail did not read the invoice and does not check that it is correct, that its tax is right,
> or that the buyer received it. This is not a KSeF UPO."

It is a closed text that follows from the type (D-k3). §2.7 lists where it appears.

**Known limits, stated:**

- (a) A person who sends the same file to KSeF by hand after the token passes, as the
  "self-reported id" limit of F1.
- (b) The person approved a hash and five fields, not the file's lines.
- (c) An `InvoiceRead` grant reads every invoice of that NIP, sales and purchases. Levyrail's query
  asks only for the seller's invoice with one KSeF number, but the grant is wider than the use, and
  §2.5 says so to the person.

### 2.3 The evidence, and what is stored where

| Place                                                     | Holds                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConnectorReadEvidence` (no new field)                    | `object_id` = the KSeF number (it contains the seller's NIP: personal data for a sole trader); `created_at` = `invoicingDate`; `object_status` = `null`; `amount_minor` and `currency` **as read from KSeF**; `properties_checked` = `null`. Never the file, a buyer's identifier or name, an address, a line, or the seller's invoice number. |
| The snapshot and the approval                             | The payload of §2.1: the seller's NIP, the gross amount, the issue date, the hash and the agent's summary. The summary is free text and may hold anything the agent writes; it is shown as "the agent's own words", as everywhere.                                                                                                             |
| `connector_accounts`                                      | `provider = 'ksef'`, `host = 'ksef:<env>:<NIP>'`, the sealed credential.                                                                                                                                                                                                                                                                       |
| Logs                                                      | No URL, request body or answer of a KSeF call. A KSeF number appears only as its hash.                                                                                                                                                                                                                                                         |
| The public receipt, the signed payload (ADR-018), exports | No `object_id`, no amount and no NIP for this type (§2.7).                                                                                                                                                                                                                                                                                     |

Erasure: the NIP inside `object_id` and `host` is personal data for a sole trader. It follows the
ADR-010 erasure of the org's connector evidence, and the spec names the function.

**Codes** (checked against `receipt.ts` on 13/12):

- New: `content_hash`, `issue_date`, `invoice_type`, `offline_invoice` in `failed` or `unknown` as
  above.
- Already present: `wrong_parent`, `amount`, `currency`, `object_older_than_token`,
  `same_second_as_token`, `item_not_found`, `malformed`, `no_credential`, `provider_unavailable`.

The spec PR re-checks both lists.

### 2.4 A new exception class: a read-only credential that reads by `POST`

The template's exception (§2 item 1) is for a credential that **can write** and reads by `GET`.
KSeF is the opposite: the credential can only read, and some reads are `POST`. This ADR adds a
second class, for KSeF only. The port sends **only** these, as a constant in code, with no base URL
from configuration:

| Method   | Path (after the pinned version prefix)                          | Body                                                                                     | Why                                           |
| -------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------- |
| `GET`    | `/security/public-key-certificates`                             | none                                                                                     | the key the login secret is encrypted to      |
| `POST`   | `/auth/challenge`                                               | none                                                                                     | start a login                                 |
| `POST`   | `/auth/ksef-token` (D-k0 A) or `/auth/xades-signature` (D-k0 B) | a closed template: the NIP context and the encrypted token, or Levyrail's signed request | log in                                        |
| `GET`    | `/auth/{referenceNumber}`                                       | none                                                                                     | wait for the login                            |
| `POST`   | `/auth/token/redeem`                                            | none                                                                                     | the short-lived access token                  |
| `GET`    | `/tokens/{referenceNumber}` (A only)                            | none                                                                                     | the token's own permissions at connect (§2.5) |
| `POST`   | `/invoices/query/metadata`                                      | the closed template of §2.2                                                              | one invoice's metadata                        |
| `DELETE` | `/auth/sessions/current`                                        | none                                                                                     | end the login session after each read         |

- **Path parameters.** `{referenceNumber}` is checked against its regex (§1.1) before it goes into a
  path, and `{ksefNumber}` is never in a path. Any `/`, `%`, `?`, `#` or `..` is refused.
- **What is refused before any byte is sent:** the paths that can issue, change or cancel an
  invoice, open a session, or manage permissions or tokens. So is anything else not in the table, a
  redirect, and a pagination link.
- **A CI test is red** if the table grows, or if a request leaves it.
- **Tokens from `redeem`** live in memory for one read, the session is ended by the `DELETE`, and
  nothing is stored. There is no refresh token, so ADR-011b does not apply.
- **Login rate limits** (to check, §1.1): a burst of reads within the limit queues behind the
  bounded re-checks of ADR-015.

The other conditions of the template's exception apply in their meaning for this class:

- the PR is `core` and C4 reviews it;
- `docs/audit/scope.md` lists KSeF, its methods and why;
- the dashboard sentence of §2.5 ships with or before connect.

**D-k1** decides whether this class is accepted.

### 2.5 The credential, the NIP and the tenant (D-k0)

**D-k0 decides how Levyrail logs in to KSeF.**

**(A) The taxpayer's KSeF token.**

- The token is generated in the taxpayer's KSeF application with **only** `InvoiceRead` (to check
  that a token's permissions are fixed when it is generated). An owner's or admin's session pastes
  it in the dashboard (api-spec §6.6a, F1 §5b).
- It is sealed as F1 §5a.2, reached only through `credential_ref`, and never in a log, an answer, an
  event or evidence.
- **At connect** Levyrail logs in with it and reads its permissions with `GET /tokens/{ref}`. Any
  permission but `InvoiceRead` refuses the token, and nothing is stored. If the permissions cannot
  be read, D-k2 decides.
- **The NIP** is the one the person types, or the one parsed from the token string. Sources say the
  token embeds `nip-<NIP>` (to check). It is proven only by a successful login in that NIP's
  context, and by the access token's claims if they carry it.
- **The token's life is bounded by law.** It ends on 31/12/2026 under the regulation in force, or on
  30/11/2027 if the draft is adopted. The dashboard shows the end date, and reads after it are
  `no_credential`.

**(B) Levyrail's own KSeF certificate, proposed.**

- Levyrail holds one KSeF certificate. The taxpayer **grants** Levyrail's identifier `InvoiceRead`
  in KSeF, in its own application. Levyrail never holds a customer secret.
- Levyrail's certificate and key come from server environment variables only. The connect checks
  that the grant exists and is **only** `InvoiceRead`.
- To check, before choosing B:
  - which identifier KSeF lets a taxpayer grant to: a NIP, or a certificate fingerprint for an
    entity without a Polish NIP;
  - whether Đức's company can obtain such a certificate;
  - whether a grant can be listed read-only.

**Both A and B:**

- **The account** is `provider = 'ksef'`, with `host = 'ksef:<env>:<NIP>'`. There is one account per
  org, NIP and environment, like Search Console's one per site. This needs C1's `need-migration`:
  - the provider value;
  - a check of the `host` form;
  - a unique index per org and host;
  - `connector_secret_for(provider, host)`.
- **The tenant comes from the credential (hard rule 2).** A payload's `seller_nip` is resolved only
  among **the org's own** accounts, at prepare and again at read. A NIP may be held by several orgs
  (an agency and its client both hold a grant), so there is no system-wide uniqueness. Another
  org's account is never looked at.
- **On TEST** anyone can log in as any NIP, so a TEST NIP proves no ownership. The dashboard says
  so.
- **The KSeF public key** is selected by usage (`KsefTokenEncryption`) from the certificates KSeF
  publishes over the pinned host. Its SPKI DER SHA-256 must be in the **set** of fingerprints in the
  code's constant table (several, for rotation). A mismatch is `unknown` / `no_credential`, never a
  fallback.
- **Before connect**, the dashboard shows this sentence: "This grant lets Levyrail read every
  invoice of this NIP, sales and purchases, in KSeF. Levyrail reads only the metadata of invoices
  your agents report, and keeps no invoice." The same goes into `docs/audit/scope.md` (D-k6).

### 2.6 Environments, hosts and sandbox

- **Hosts are a constant table in code:** `TEST` `api-test.ksef.mf.gov.pl`, `DEMO`
  `api-demo.ksef.mf.gov.pl`, `PRD` `api.ksef.mf.gov.pl` (to check, §1.1). The environment
  variables only switch environments on. Every call goes through `packages/bounded-http`, with an
  exact host, no redirect, one deadline, and 64 KiB per answer: no file is downloaded.
- **Sandbox (amends ADR-014 §2.4 for this type).**
  - A sandbox key may propose `ksef.send_invoice` only against a `TEST` or `DEMO` account.
  - A production key may use a `PRD` account only.
  - The used-once key carries the environment (§2.2 item 5), so a TEST invoice never takes a PRD
    key.
  - "A test, not signed, sandbox in the verified rate" follows from `actions.sandbox` alone, so
    ADR-016 and ADR-018a need no change. A spec test proves it.

### 2.7 Where the sentence appears, and what is published

- **The receipt view and the API's receipt** carry the closed sentence of §2.2 for this type,
  word for word, and in Polish once a Polish speaker has checked the translation.
- **The status word** shown next to `ksef.send_invoice` in the dashboard, exports, SDK and MCP
  output is "**file matched in KSeF**", never "verified invoice". `VERIFIED` stays the API state
  value. Every SDK and MCP description of the type carries the sentence.
- **The public receipt and the signed receipt (ADR-018):** a `PRD` KSeF action's receipt is **not
  publishable and not signed** in v1, as ADR-019 §2.9 does for test networks. A signed claim about
  a tax document needs its own decision (D-k7). This is the one change to ADR-018a's "what is
  signed", stated here and in the spec.
- **KSeF evidence never feeds** the VAT information of ADR-012 or the tax archive (LEV-005a).
- **Contract (C3, `core`, after this ADR):** the provider, the type → provider row, the codes of
  §2.3 and the payload schema. No new receipt field.

## 3. Consequences

- A Polish agency can let agents issue KSeF invoices under approval. The receipt binds the
  approved hash to KSeF's number and says nothing more.
- Levyrail makes calls other than `GET` to a tax authority's API (§2.4), and holds either a
  taxpayer's token (A) or a certificate of its own (B). All of it is listed in `docs/audit/scope.md`.
- The sentence and the surfaces are fixed by this ADR. Changing them is an amendment (hard rule 10).

## 4. Founder decisions

- **D-k0: how Levyrail logs in.**
  - (A) The taxpayer's token, with a lifetime bounded by law (31/12/2026 or 30/11/2027).
  - (B) Levyrail's own KSeF certificate, to which the taxpayer grants `InvoiceRead`.

  Proposal: **B**, if the checks of §2.5 B pass; otherwise A, with its end date shown, and only if
  the draft regulation is adopted.

- **D-k1:** accept the new exception class of §2.4 (reads by `POST`, read-only credential).
  Proposal: yes, for KSeF only.
- **D-k2:** if A is chosen and a token's permissions cannot be read, refuse KSeF or accept the
  token under the exception. Proposal: refuse.
- **D-k3:** the closed sentence of §2.2 and the status word of §2.7. Proposal: yes, word for word.
- **D-k4:** sandbox keys only on TEST and DEMO, production keys only on PRD. Proposal: yes.
- **D-k5: KSeF in the debut?** Proposal: **after the debut.**
  - §1.1 must be confirmed on TEST first.
  - D-k0 depends on a regulation whose final text is not known 18 days before it applies.
  - B needs a certificate.

  Freeze is 28/12.

- **D-k6:** Levyrail holds a credential, or a grant, to a tax authority's system. The privacy and
  processing terms for Polish clients (C2, with C6 for the public page), and the sentence of §2.5.
  Proposal: written before connect is offered.
- **D-k7:** a signed or public receipt for a PRD KSeF action. Proposal: not in v1 (§2.7).
- **D-k8:** a NIP and a KSeF TEST context for the checks of §1.1. Đức creates them, and no real
  client's data is used in tests.

## 5. Tests (written first)

Pure, over a fake KSeF that records every request, in `packages/connectors-verified`:

1. **Each check of §2.2 alone:** a pass, and each failing case with its exact code and `mismatch`
   or `unknown`.
2. **The allowlist of §2.4:**
   - Any method or path outside it, a redirect, a pagination link, or a request built with another
     host is refused before sending.
   - A CI test is red if the table grows.
   - Every `POST` body equals its closed template, and no payload text other than the NIP and the
     KSeF number's date reaches a body.
3. **Path safety:** a reported number containing `../`, `%2f`, `?` or `#`, with a bad CRC, or with
   another NIP part is refused at report, and nothing is sent.
4. **Lossless amounts:** an amount such as `0.30000000000000004`, an amount of 16 or more
   significant digits, and one with 7 fraction digits are each compared exactly or refused as
   `malformed`. The amount never passes through a JS `number`.
5. **Metadata answers:** 0 results (`pending`, then `item_not_found` at the bound), 2 results, a
   further page, another `ksefNumber` (`malformed`), another `seller.nip` (`wrong_parent`), a hash
   that differs (`content_hash`), and type `KOR` (`invoice_type`).
6. **Time:**
   - `invoicingDate` before the token → `object_older_than_token`;
   - `invoicingDate` before the token while `acquisitionDate` is after it → still
     `object_older_than_token`;
   - within 2 seconds of the token → `same_second_as_token`;
   - `Offline` → `offline_invoice`;
   - the issue date is never used.
7. **No content:** a canary in every text field of the metadata answer and in the summary is
   absent from the evidence and from every log. No log line carries a URL or body of a KSeF call.
8. **No credential:** the token (A), the certificate's key (B), the encrypted token, and the access
   and refresh tokens are absent from the evidence, logs, errors and recorded URLs. The session is
   ended by `DELETE` after each read.
9. **Prepare:** it refuses an unknown or a missing field; a bad NIP check digit, hash, amount
   (zero, negative, over int64, not a whole minor unit) or date; and a `seller_nip` that is not one
   of the org's own accounts (`account_mismatch`, nothing sent).
10. **Two tenants, two NIPs, and one NIP held by two orgs:**
    - org B's KSeF number read with org A's account sends nothing;
    - an invoice verified for A is not reused for B, while within A a second action naming it is
      `object_reused`;
    - two orgs holding the same NIP each resolve only their own account.
11. **Connect (A):**
    - a token with any permission beyond `InvoiceRead` is refused and not stored;
    - the NIP is proven by a login in its context;
    - a public key whose fingerprint is not in the set stops the connect, and a rotated key in the
      set works;
    - a token past its legal end date is `no_credential`.
12. **Connect (B):** a grant beyond `InvoiceRead` is refused; Levyrail's key is never in a log.
13. **Bad answers on each of the eight calls:** a time-out, a 5xx, a malformed body, and a `429`
    are each `unknown` with their code, never retried past the bound. A login that fails or does
    not finish within the bound is `no_credential`.
14. **Environments:**
    - a sandbox key cannot use a `PRD` account, and a production key cannot use a `TEST` one;
    - a TEST and a PRD invoice with the same number never share a key;
    - a TEST verification is not signed and counts as sandbox.
15. **Surfaces:**
    - the receipt API carries the closed sentence;
    - the type's status word is "file matched in KSeF";
    - a PRD KSeF receipt is not publishable and not signed;
    - the type is not in the ADR-013 table, so a chat message shows no fields.

Worker, on PostgreSQL (C1): the read stores evidence for org A only, and org B's action naming the
same KSeF number is judged on its own.
