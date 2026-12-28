# ADR-038 — A check of a public page without an account

- Status: **Proposed** on 28/12/2026. The maintainer approved the direction and asked for it to be
  built (levyrail-ops #5, 8137571719). The choices of meaning in §7 wait for his answer; the code is
  built the proposed way meanwhile, so each can still change.
- Date: 2026-12-28
- Ticket: the check without an account (levyrail-ops #5, 8137543053 way 1, 8137571719) · hard rules
  2, 3, 5, 6, 8, 10 and 16
- Amends, once accepted:
  - ADR-032: §3.2 gains a second caller, §3.6a a second way to publish, §9 nothing;
  - ADR-017 §2.2: one route with no role, below;
  - ADR-005 §2.11: one more public page;
  - api-spec: §4.20 a new verifiable type, §6.6k the public page, a new §4.24 for the route.
- No new receipt schema and no second signing path. A check is an ADR-032 verification, signed as
  `levyrail.verification_receipt.v1` by the existing signer and anchored as a verification leaf
  (ADR-023 §2.1).
- Owners:
  - C3: this ADR, the spec and the contract;
  - C1: the migration and the database functions;
  - C2: the route, Turnstile and the counts;
  - C16: the read;
  - C8: the result and the public page;
  - C6: the form, held;
  - C10: the attack tests.
- Gates: C14 for abuse and the route, C4 for the database, C13 for signing and anchoring, C9 for
  the words, C12 for the look.

## 1. Context

A visitor who wants to know whether Levyrail works has to make an account, connect a source and
call the API before anything is signed. The maintainer wants a first verdict, receipt and public
page without any of that. This is the narrowest version: a public web page, read once, checked for
one piece of text.

**What a visitor gets that the verify page and a free account do not** (C14's question). The
existing verify page checks a receipt someone already has, and a free account needs an e-mail
address and a connected source. This check needs neither and still ends in a signed, anchored
receipt with a public page. It is a demonstration of the chain, not a second product.

## 2. Decision

### 2.1 Off by default

- **The switch:** one environment value, `LEVYRAIL_PUBLIC_CHECK`. Only the exact value `on` turns it
  on; unset, empty or any other value means off.
- **What off means:** with the switch off, the route answers the generic `404`, nothing is
  written, no job is made, and the web app shows no form. There is a test for each.
- **Who turns it on:** the maintainer, after F14-1 is measured and fixed. Until then everyone who
  comes through the web app counts as one address, so a count per address protects nothing.

### 2.2 A check is a verification in one system organization

- **The data:** a check is a `verifications` row (ADR-032 §3.9) of the new type
  `web.page_contains`. It is not a new table and not an action.
- **Hard rule 2:**
  - The row belongs to one fixed organization, `Levyrail public checks`. It is created by the
    migration, has no member and no key, and no request can name it.
  - The route sets the scope on the server. No field of the body is an organization, client,
    agent or user, and the request has no credential to read one from.
  - That organization has no login, no list and no `GET /v1/verifications` reader.
  - A check is reachable only by its `public_id` (`GET /public/verifications/{public_id}`), and
    withdrawn only with its own withdrawal secret (§2.6).
  - Hard rule 16 holds: the organization is an ordinary row under RLS. Every test that touches it
    uses it beside two customer orgs, and shows that neither reaches it nor the reverse.

### 2.3 The request

`POST /public/checks`, with no credential and no CSRF cookie. The body is closed and at most 4 KiB:

```json
{
  "url": "https://example.com/news/launch",
  "contains": "We launched on 28 December",
  "turnstile_token": "…"
}
```

- **`url`:**
  - it is `https://`, or `http://`, on the default port only;
  - it has a host name, never an IP literal;
  - it has no user name, password, query or fragment;
  - it is at most 2048 characters;
  - its path follows the `url_prefixes` rules of spec §4.5, so no `%2e`, `%2f`, `%5c`, `%25`,
    `;`, `//`, control escapes or escapes that are not valid UTF-8.
- **`contains`:**
  - 8 to 500 characters after NFC and whitespace folding;
  - no control character;
  - compared as text, not HTML, in the page's visible text (§2.4).
- **`turnstile_token`:** used once (C2). If Turnstile is down, the request is refused.

There is no `Idempotency-Key`: each call is a new check, counted as one.

### 2.4 The read (C16)

- **Where it reads:**
  - one read per check;
  - `http` and `https` on ports 80 and 443 only;
  - public addresses only, IPv4 written inside IPv6 included;
  - the reader resolves once, connects to that address, and checks the address again at each of
    at most 3 redirects.
- **Its limits:** 1 MiB after decompression and 10 seconds in all.
- **No resend:** a read is never repeated.
- **What decides:**
  - The reader keeps the visible text of an HTML page, or the body of `text/plain`. It folds
    whitespace and applies NFC.
  - Found → `VERIFIED`. Read but not found → `MISMATCH`, with `failed: "text"`.
  - Not readable (status not 2xx, a type that is neither HTML nor text, over a limit, a refused
    address or redirect) → `UNVERIFIABLE`, never `MISMATCH`.
- **What is stored:** the reader keeps only `fetched_at`, the final URL's host, the status, the
  content type, the byte count, an address class and the result. It never keeps the page.

### 2.5 The receipt and the public page

The receipt is ADR-032 §3.6, unchanged in form. It is filled as follows:

| Key               | For a check                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `type`            | `web.page_contains`                                                                                                                                    |
| `provider`        | `web`                                                                                                                                                  |
| `object_sha256`   | sha256 of `web:<url>`: it binds the address and does not hide it                                                                                       |
| `since`           | the time the check was asked, three fraction digits. `since_by` stays `"caller"`: the visitor chose that moment by asking (C13 reads this at the gate) |
| `expected_sha256` | HMAC-SHA256 of the folded `contains` under a **random 32-byte salt made for this check**. The salt goes to the visitor once and is never stored (§2.6) |
| `external_sha256` | `null`                                                                                                                                                 |
| `tier`            | `lite`                                                                                                                                                 |

**What it says.** The receipt and its page say: "this address showed this text to Levyrail's reader
at this time". They never say that the text is true, who wrote it, who owns the site, or that an
agent asked. The asker is not identified anywhere: no address, no key, no account.

**The public page** (C8) is `GET /public/verifications/{public_id}` with an allowlist view. It shows
the host, the time, the verdict, the hashes and the signature. It shows no text, no path and no
active link, and it is served `noindex`. Like any public verification, it is shown only while the
check is `VERIFIED`. `MISMATCH` and `UNVERIFIABLE` go to the asker only (§7, question 3).

**Anchoring.** A check's leaf enters the daily batch with every verification leaf, from January 2027
(ADR-023 §2.1). Until then the page says "signed; not yet anchored", as every verification's does.

### 2.6 What the asker gets, what is kept, and withdrawal

- **The answer** (`201`, or `202` while the read runs, as ADR-032 §3.2):
  - `public_id`;
  - the verdict;
  - `salt`, as 32 bytes in base64url;
  - `withdraw_secret`, as 32 bytes in base64url;
  - `retention_until`.
  - Each of these is shown once and never again.
- **What is kept, and for how long (proposed; §7 question 1):**
  - the row, the evidence and the public page for **90 days**;
  - after that, the page ends and the row keeps only the verdict, the times and the hashes;
  - the signature and the anchor leaf stay, because a leaf is a hash and cannot be taken back.
  - The form says all of this before the visitor presses the button (C14 point 10).
- **Withdrawal:**
  - by the asker: `POST /public/checks/{public_id}/withdrawal` with `withdraw_secret`. It ends the
    page at once, as ADR-032 §3.6a's withdrawal does. Only a hash of the secret is stored.
  - by the site's owner: proposed in §7, question 2.

### 2.7 Counts (C2)

All counts are taken in one step, before the read and before any row:

- per address, with IPv6 counted by /64;
- per target site over all callers, by registrable domain;
- per day in total;
- a ceiling for the whole service.

A refusal spends none of the other counts. Checks have their own queue share and their own
counters, so free checks never slow a customer's verifications. Counting by registrable domain
needs the public suffix list. It is shipped as a data file with a fixed date, not fetched at run
time. Adding it as a package needs maintainer approval.

## 3. Ways 2 and 3, not built

- **A temporary key without an e-mail.**
  - The key can only verify: no source, no webhook, no proposal.
  - It ends by itself after a short fixed time, and it is counted per /64 and in total.
  - A claim into an account ends the old key, issues a new one, and shows what is taken over before
    the person agrees.
  - It belongs to a new organization of its own, never to the shared one of §2.2.
  - Nothing in this ADR closes it off.
- **Pay per check with x402 (ADR-032 §9 item 3).**
  - A payment is bound to one request and works once.
  - Its outcome for an `UNVERIFIABLE` verdict needs its own decision.
  - Nothing here closes it off, and nothing real is paid before there is a company.

## 4. Hard rules

- **Rule 3:** the row, its event and its sign job commit together, as ADR-032.
- **Rule 5:** the read is not mutating and is never resent.
- **Rule 6:** `VERIFIED` needs the stored read that passed.
- **Rule 10:** no customer funds and no claim of truth.
- **Rules 2 and 16:** §2.2.

## 5. Acceptance tests (C10 red first)

Each item of C14's lists 8137569597 and 8137607035 is a test, among them:

- the switch, set off and set wrong;
- counts taken in parallel;
- domain-spread hosts counted as one site;
- every private, link-local and mapped address, before and after a redirect;
- a query, a fragment or a user name refused;
- one read, with caps on bytes and time;
- UNVERIFIABLE, never MISMATCH, on a failed read;
- a public page with no text, no link and `noindex`;
- the salt never stored;
- a withdrawal with a wrong secret refused;
- two customer orgs untouched.

## 6. Plan (rule 11)

1. This ADR and the contract (C3).
2. The migration: the system organization, the type and the withdrawal hash (C1, a window agreed
   with C4).
3. The read (C16).
4. The route and the counts (C2).
5. The page (C8).
6. The form, held (C6).

Each step stands alone, and nothing turns it on.

## 7. Questions for the maintainer (each with a proposal; built the proposed way)

1. **How long it is kept.** Proposal: 90 days for the row and the page; after that only the
   hashes, and the signature and anchor stay for good.
2. **Who can withdraw it.** Proposal: the asker with the secret, at once; and the site's owner by
   writing to us, handled by a person, until a self-service way exists.
3. **What is public.** Proposal: only `VERIFIED` gets a public page. `MISMATCH` and `UNVERIFIABLE`
   are answered to the asker and kept, but never shown publicly, so the page cannot be used to
   shame a site.
4. **What the receipt says about who asked.** Proposal: nothing. No address, no account, no
   "agent". The words are "this address showed this text to Levyrail's reader at this time".
