# ADR-038 — A check of a public page without an account

- Status: **Accepted** on 28/12/2026. The maintainer approved the direction and asked for it to be
  built (levyrail-ops #5, 8137571719), then accepted the four choices of §7 as proposed
  (8146392239). The switch stays off until the maintainer turns it on. Amendment A1 (§8, a check
  asked by an agent through MCP) is **proposed**: it needs maintainer approval.
- Date: 2026-12-28
- Ticket: the check without an account (levyrail-ops #5, 8137543053 way 1, 8137571719) · hard rules
  2, 3, 5, 6, 8, 10 and 16
- Built from: C14's lists (8137569597, 8137607035, 8137872458, 8138034443) and the read as C16
  built it (8138100564).
- Amends, each for the type `web.page_contains` only:
  - ADR-032 §3.2: a caller with no credential (§2.3), and a fourth object rule, "address from the
    caller" (§2.8);
  - ADR-032 §3.3: the codes of §2.4 join their verdicts' rows, and `VERIFIED` here does not mean
    "made or changed at or after `since`" (§2.5);
  - ADR-032 §3.4 and §3.5: `since` is the server's clock with no age check; `expected_sha256` is
    keyed by a per-check salt in place of the per-org key; the `payload` holds the text only until
    the read ends; no duplicate search (§2.4, §2.5, §2.8);
  - ADR-032 §3.6a: a check's `public_id` is made with the check; it is published by the system
    when the verdict is `VERIFIED`, and its page ends after the retention time (§2.5);
  - ADR-032 §3.8: checks count against no org's quota; they have their own counts (§2.7);
  - ADR-032 §3.9: three new nullable columns (`public_check_id`, `public_check_url`,
    `check_secret_sha256`), a `null` object id, and the address cleared after the retention
    time, at a withdrawal or when its host is refused (§2.6, §2.8);
  - ADR-017 §2.2: three routes with no role (§2.3, §2.6);
  - ADR-005 §2.11: one more kind of public page;
  - api-spec: §4.20 a new verifiable type, §6.6k an optional `host` in
    `levyrail.public_verification.v1` (§2.5), a new §4.24 for the routes (planned).
- No new receipt schema, no change to the signed form and no second signing path. A check is an
  ADR-032 verification, signed as `levyrail.verification_receipt.v1` by the existing signer and
  anchored as a verification leaf once anchoring is on (ADR-023 §2.1).
- Owners:
  - C3: this ADR, the spec and the contract;
  - C16: the migration, the database functions (moved from C1 by the coordinator, 8139734771) and
    the read;
  - C2: the routes, Turnstile and the counts;
  - C8: the result and the public page;
  - C6: the form, held;
  - C10: the attack tests.
- Gates: C14 for abuse and the routes, C4 for the database, C13 for signing and anchoring, C9 for
  the words, C12 for the look.

## 1. Context

A visitor who wants to know whether Levyrail works has to make an account, connect a source and
call the API before anything is signed. The maintainer wants a first verdict, receipt and public
page without any of that. This is the narrowest version: a public web page, read once, checked for
one piece of text.

**What a visitor gets that the verify page and a free account do not** (C14's question). The
existing verify page checks a receipt someone already has, and a free account needs an e-mail
address and a connected source. This check needs neither and still ends in a signed receipt
(anchored once anchoring is on, ADR-023 §2.1) with a public page. It is a demonstration of the
chain, not a second product.

## 2. Decision

### 2.1 Off by default, and the brake

- **The switch:** one environment value, `LEVYRAIL_PUBLIC_CHECK`. Only the exact value `on` turns it
  on; unset, empty or any other value means off.
- **What off means:**
  - `POST /public/checks` answers the generic `404`, nothing is written and no job is made;
  - the web app shows no form;
  - a check still `reading` when the switch goes off is not read. It ends `UNVERIFIABLE` with the
    code `switched_off`, and its text is cleared;
  - pages that exist stay, and the asker's read and withdrawal keep working, so the switch is an
    emergency brake that leaves nothing half done.
  - There is a test for each.
- **Who turns it on:** the maintainer, after F14-1 is measured and fixed. Until then everyone who
  comes through the web app counts as one address, so a count per address protects nothing.

### 2.2 A check is a verification in one system organization

- **The data:** a check is a `verifications` row (ADR-032 §3.9) of the new type
  `web.page_contains`, provider `web`. It is not a new table and not an action.
- **Hard rule 2:**
  - The row belongs to one fixed organization, `Levyrail public checks`. The migration creates it,
    with one system actor; it has no member and no key, and no request can name it. `verifications`
    has no client column, so the organization alone is the scope.
  - The route sets the scope on the server. No field of the body is an organization, client,
    agent or user, and the request has no credential to read one from.
  - That organization has no login, no list and no `GET /v1/verifications` reader.
  - A check is reachable only by its `public_id`: publicly while it is `VERIFIED` and eligible, and
    by the asker with the secret (§2.6).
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
  - `https://` only, on the default port. A page sent over `http` can be changed on its way, and
    our signature would stand under it;
  - a host name, never an IP literal, at most 253 characters, an IDN in its `xn--` form;
  - not under a top-level name that is never public (`localhost`, `local`, `test`, `invalid`,
    `example`, `internal`, `onion`, `arpa`, `lan`, `home`, `corp`, `intranet`, `localdomain`,
    `private`, `svc`). This only refuses early: the reader's address check (§2.4) is the guard;
  - no user name, password, query or fragment, and at most 2048 characters;
  - its path follows the `url_prefixes` rules of spec §4.5, so no `%2e`, `%2f`, `%5c`, `%25`,
    `;`, `//`, dot segment, escaped control character or escape that is not valid UTF-8. No
    escape may stand for a character a reader cannot see (`Cc`, `Cf`, `Zl`, `Zp`, the no-break
    space, a default-ignorable character).
  - After Turnstile, the host is compared with a list of refused hosts (a host and everything
    under it), kept for site owners who ask us to stay away (§7 question 2). A refused host is
    `422 host_refused`: no row, no job and no read. The list is read in the same step as the
    counts (§2.7): a refused host spends the per-address count and no other, so the list cannot be
    probed for free. A host refused while a check waits ends that check
    `UNVERIFIABLE`, `blocked_host`.
- **`contains`:**
  - **20** to 500 characters after NFC and white-space folding (a no-break space and a line
    separator fold as white space). A shorter text stands on half of all pages;
  - no control character other than tab, line feed and carriage return, no format character, no
    lone surrogate, no default-ignorable character (variation selectors, the grapheme joiner,
    the Hangul fillers) and no blank Braille pattern;
  - compared as text, not HTML (§2.4).
- **`turnstile_token`:** works once (C2). If Turnstile is down, the request is refused.

There is no `Idempotency-Key`: each call is a new check, counted as one.

### 2.4 The read (C16)

The reader is the existing `boundedGet` (`packages/bounded-http`); there is no second reader.

- **Address:** `https` on the default port, a public name, no user name, query or fragment, never
  an IP literal. The route and the worker ask the same pure function.
- **Read:**
  - one `GET`, never repeated; 10 seconds and 2 MB in all;
  - every address of the name must be public, IPv4 inside IPv6 included; the reader connects to
    the address it checked, through a resolver that is cancelled at the end of the read;
  - at most 3 redirects, each only to the same name or its `www.` twin, under the same rules.
    Anything else is `redirect_limit` or `address_refused`. So the per-site count (§2.7) always
    counts the site that is read, and the host on the page is the host that was asked;
  - no compression is asked for, and a compressed answer is not read;
  - the user agent is `LevyrailBot/0.1 (+https://levyrail.com/bot)`. That page exists before the
    switch is turned on and says how a site asks us to stay away.
- **Text:** what the page as sent holds as text, from the parsed HTML, or the body of
  `text/plain`. Both sides are in NFC, white space folded, soft hyphens and zero-width breaks left
  out. Style sheets and scripts are not run: text that a style sheet hides counts, text that a
  script adds does not. What the page's own markup hides does not count as shown: `hidden`,
  `display:none` in a `style` attribute, a closed dialog, the fallback of a video, words the page crosses out (`s`, `del`). Such
  text is `not_in_page_text`. A closed `<details>` counts as shown: a reader opens it with one click.
- **Verdicts.** Each check has exactly one entry in `checks`:
  `{ "check": "page_text", "result", "checked_at" }`. `result` is `pass` for `VERIFIED`, `fail` for
  `MISMATCH` and `unknown` otherwise. A check that ends without a read (`switched_off`,
  `read_interrupted`, `blocked_host`) still has one entry, `unknown`, whose `checked_at` is the
  moment it ended; the builder never gets an empty list.

  | Verdict        | When                                                                                                                                                            | `code`           | `failed` | `matched_by` |
  | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | -------- | ------------ |
  | `VERIFIED`     | status 200, and the text is there exactly                                                                                                                       | `null`           | `null`   | `reported`   |
  | `MISMATCH`     | status 200, a known type and character set, the whole body with a known end, not a page that only a script fills, and the text is nowhere in it in any spelling | `text`           | `text`   | `reported`   |
  | `NOT_FOUND`    | status 404 or 410                                                                                                                                               | `page_not_found` | `null`   | see below    |
  | `UNVERIFIABLE` | anything else, with one code of the closed list below                                                                                                           | that code        | `null`   | see below    |

  **`matched_by`** is `reported` whenever the status was `200` and the body was read to its end or
  to the point where the text was found (steps 4 to 8 of the order below), and `null` otherwise,
  `too_large`, `timeout` and `compressed` on a `200` included (ADR-032 allows `null` only when nothing was matched).

  **The order.** The first rule that applies decides, so no later finding can turn into a pass:
  1. ended without a read: `switched_off`, `read_interrupted`, `blocked_host`;
  2. the address and the connection: `address_refused` (every refusal of an address or a redirect
     by the rules of §2.3, under one name), `blocked_address`, `redirect_limit`,
     `transport`, `timeout`, `too_large`, `compressed`;
  3. the status: `404` or `410` is `NOT_FOUND`; anything else that is not `200` is `http_status`;
  4. the body: `content_type`, `charset`;
  5. `text_in_address`, then `page_unreadable`;
  6. the text is there exactly, standing on its own and not inside a longer word or number;
     a sign, a unit or a hyphenated part that touches it belongs to it (`costs 100` is not found in `costs 1000` or `costs 100.50`): `VERIFIED`. A body whose end is unknown can still give this:
     text that arrived did arrive;
  7. `differs_in_form`, `not_in_page_text`, `body_end_unknown`, `page_needs_script`, in that order:
     the earlier ones tell the asker more;
  8. otherwise `MISMATCH`.

  `text` and `page_not_found` are already codes of ADR-032 §3.3. The `UNVERIFIABLE` codes are new
  and join that row: `http_status`, `timeout`, `too_large`, `transport`, `blocked_host`,
  `blocked_address`, `address_refused`, `redirect_limit`, `compressed`, `content_type`, `charset`,
  `page_unreadable`, `body_end_unknown`, `page_needs_script` (under 200 characters of text),
  `text_in_address`, `differs_in_form`, `not_in_page_text`, `read_interrupted` and
  `switched_off`. The contract holds the list (`UNVERIFIABLE_CHECK_CODES`).
  - **`text_in_address`:** half of the text or more stands in the path of the address asked or of
    the final one, in pieces of at least 8 letters, whatever its escapes, capitals, accents and
    spaces. A short name with hyphens is not counted. Many sites print their own path on the
    page, so the asker would be quoting themselves.
  - **`differs_in_form`:** the text is there in other case, accents, quotes, dashes or spacing (a
    style sheet may set it in capitals), or only as part of a longer word or number (`100` of
    `100 000` or `100-200`), or something the reader cannot read, such as a picture, stands inside
    it.
  - **`not_in_page_text`:** the text is only in a script's data, an attribute, a comment or what the
    page's own markup hides.
  - **`charset`:** the page names no usable character set, or names one while its letters are
    good UTF-8, so both could be meant.
  - **`read_interrupted`:** the worker stopped during the read, or its result could not be stored. A sweep ends such a check after the
    read's deadline and clears its text; it is never read again.
  - C14's word "UNKNOWN" is ADR-032's `UNVERIFIABLE`: "Levyrail cannot say", never shown as a pass.
  - **Known limits, seen only by the asker:** a page that repeats a hyphenated short name of its
    address (`/tag/the-library-is-open`) can still be `VERIFIED`; text a script loads from
    elsewhere, a price shown as two numbers with hidden words between them, and Arabic digits
    typed as 0–9 come out as `MISMATCH`. A part of a sentence can be `VERIFIED` although the whole
    sentence says the opposite (`offer refunds` in `we do not offer refunds`): the words are there,
    their meaning is not checked.

- **No duplicate search.** `duplicate_of` is always `null`. In one shared organization the search of
  ADR-032 §3.4 would link two strangers' checks.
- **What the evidence stores:** `fetched_at`, the status, the type, the byte count, the address
  class, the number of redirects and the result. Never the page, a path, a host or a full address:
  evidence rows are append-only (rule 3) and could not be cleared later. (The address itself is
  kept apart, in `public_check_url`, for the retention time, and the host shown on the page is
  read from it; §2.8.)

### 2.5 The receipt and the public page

The receipt is ADR-032 §3.6, unchanged in form: the same schema, keys, header and verifier. It is
filled as follows:

| Key                                                 | For a check                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`                                              | `web.page_contains`                                                                                                                                                                                                                                                                                      |
| `provider`                                          | `web`                                                                                                                                                                                                                                                                                                    |
| `object_sha256`                                     | the plain sha256 of `web:<url>`, the address as asked, as ADR-032 defines it. It binds the address and does not hide it: someone who guesses the address can confirm it, and the form says so                                                                                                            |
| `since`                                             | the server's clock when the check was asked, three fraction digits; `since_by` stays `"caller"` (C13 reads this at the gate)                                                                                                                                                                             |
| `expected_sha256`                                   | HMAC-SHA256 keyed by the **32 bytes of a random salt made for this check**, over the UTF-8 of the folded `contains`, lower-case hex (`publicCheckExpectedSha256`, pinned by a fixed vector in the contract's tests). The route computes it before the row is written; the builder only copies the column |
| `verdict`, `code`, `failed`, `matched_by`, `checks` | as §2.4                                                                                                                                                                                                                                                                                                  |
| `external_sha256`, `duplicate_of`, `rechecks_of`    | `null`                                                                                                                                                                                                                                                                                                   |
| `tier`                                              | `lite`                                                                                                                                                                                                                                                                                                   |

**`since` here.** In ADR-032, `since` is the caller's claim that the object was not made or changed
before it, and the judges check it. A page has no such time, so here `since` is only the moment of
asking and no age check runs. Neither the receipt nor the page says the text appeared at or after
it. The page shows `checks[0].checked_at` as the time of the read.

**What it says.** The receipt and its page say: "this address showed this text to Levyrail's reader
at this time". They never say that the text is true, who wrote it, who owns the site, or that an
agent asked. The receipt and the page do not identify the asker: no address, no key, no account. The counts keep only a keyed hash of the caller's network address, dropped with its window (§2.7).

**The public page** (C8) is `GET /public/verifications/{public_id}` with an allowlist view:

- **It shows:** the host (as plain text, its `xn--` form for an IDN), the time of the read, the
  verdict, the hashes and the signature. Its headline is what was checked, never the host next to
  the word VERIFIED alone.
- **It never shows:** the text, the path, a full address, an active link, or the redirects (only
  their number).
- It is served `noindex`.
- **It always says one fixed sentence:** "Other people may be able to publish on this host."
- **The host is not in the signed payload.** The signature binds the whole address by its hash
  (`object_sha256`), so checking it proves "some address", not "this host". Beside the signature
  the page says: "The signature covers a hash of the full address. This page shows only its host;
  whoever has the full address can check that they belong together."
- Only a `VERIFIED` check has a public page. `MISMATCH`, `NOT_FOUND` and `UNVERIFIABLE` go to the
  asker only (§2.6, §7 question 3).

**What this amends in ADR-032 §3.6a and spec §6.6k, for this type only:**

- `levyrail.public_verification.v1` gains an optional `host`, present only for
  `web.page_contains`, described as "the host of the checked address; not signed: the signature
  covers a hash of the full address". Every other verification still shows no address.
- A check's `public_id` is minted when the check is made, kept in its own unique column
  `public_check_id`, and given to the asker at once, whatever the verdict will be. ADR-032 §3.6a's
  "`public_id` set exactly when the row is public" does not hold for this type: the public read
  answers the id only while a publishing row stands and the check is eligible. That row's
  `public_id` is the value of `public_check_id`, so `public_id` stays unique across all
  verifications and the public read finds the check through the publishing row, as for any
  verification. That row is written
  by the system's actor, in the same organization (same tenant), in the transaction that writes
  the verdict, and only for `VERIFIED`.
- Eligibility adds one condition: the retention time (§2.6) has not passed.

**Anchoring.** A check's leaf enters the daily batch with every verification leaf, once anchoring is
turned on (off until January 2027, ADR-023 §2.1). Until then the page says "signed; not yet
anchored", as every verification's does.

### 2.6 What the asker gets, what is kept, and withdrawal

- **The answer of `POST /public/checks`:**
  - the route waits for the verdict as ADR-032's `wait: "sync"` does: the worker reads, the API
    waits up to 10 seconds. At most **5** calls wait at the same time; the next one gets its
    `202` at once and asks later (below). So `201` when the read has ended, `202` while it runs;
  - `verification_id`, which the offline verifier needs (`verifyVerificationReceipt`), and
    `public_id`;
  - `state`, then `verdict` and `code` once done (§2.4);
  - `salt` and `check_secret`, each 32 bytes in base64url, shown here once and never again;
  - `retention_until`.
- **The asker's read:** `POST /public/checks/{public_id}/result` with `{ "check_secret" }` in the
  body, never in the address. It answers the same `state`, `verdict` and `code` for every verdict,
  without the salt or the secret. With a wrong secret, or for a withdrawn, expired or unknown
  check, the answer is the same generic `404` as for a page that is not public.
- **What is kept, and for how long (§7 question 1):**
  - the row, the evidence and the public page for **90 days**;
  - after that, the page ends, the address is cleared, and the row keeps only the verdict, the
    times and the hashes;
  - the signature and the anchor leaf stay for good, because a leaf is a hash and cannot be taken
    back;
  - the form says all of this before the visitor presses the button (C14 point 10).
- **Withdrawal:**
  - **By the asker:** `POST /public/checks/{public_id}/withdrawal` with `{ "check_secret" }`. It
    ends the page at once, as ADR-032 §3.6a's withdrawal does. Only a hash of the secret is stored.
    A wrong secret, or a check that is withdrawn, expired or unknown, gets the same generic `404`.
    **A withdrawal, or a host refused later, clears the address too, at once:** the asker may
    withdraw because the address itself was a mistake (a secret link). A check withdrawn before
    its signature then has no address to sign and is never signed.
  - **By the site's owner:** the list of refused hosts and a person (§7 question 2).

### 2.7 Counts (C2)

All counts are taken in one step, before the read and before any row. The list of refused hosts
is read in that same step: a refused host spends the per-address count and no other (§2.3).

- per address, with IPv6 counted by /64;
- per target site over all callers, by registrable domain;
- per day in total;
- a ceiling for the whole service.

The asker's read and the withdrawal (§2.6) have their own count per address, so a secret cannot
be guessed by trying.

A refusal spends none of the other counts. Checks have their own queue share and their own
counters, so free checks never slow a customer's verifications.

**The worker's lane.** Checks run in a lane of their own, never in a customer's lane, with at most
**2** reads at a time. A check that has not started within **60 seconds** ends `UNVERIFIABLE`,
`timeout`, and its text is cleared, so it is never read much later.

**What the counts keep.** An address is personal data. It is stored only as a keyed hash, and it is
dropped with its window.

**The public suffix list.** Counting by registrable domain needs it. It is shipped as a data file
with a fixed date, not fetched at run time. Adding it as a package needs maintainer approval.

### 2.8 How a check fits the `verifications` row (C16, by the coordinator's 8139734771)

- **`idempotency_key`:** a random value the server makes; `request_sha256` as ADR-032 §3.5.
- **The object rule is new: "address from the caller".** The object id is `null`: the address is
  up to 2048 characters, longer than an `AsciiId`, and it is not a key in the payload (as "found by
  key" is). `matched_by` follows §2.4: `reported` when a `200` body was read, else `null`.
- **The `public_id`** goes in a new unique nullable column, `public_check_id` (§2.5).
- **The address** goes in a new nullable column, `public_check_url`. It is kept for the retention
  time, then cleared, or at once at a withdrawal or when its host is refused (§2.6). The page reads
  its host from it, so the host goes with it. The row keeps
  `object_sha256`, the verdict, the times and the hashes.
- **The text** is held in the row's `payload` only until the read ends, so the reader can compare
  it. The transaction that writes the verdict clears it, by a read, the sweep or the switch. After
  that only `expected_sha256` stays, and nobody can match it without the salt.
- **The secret** is kept only as `check_secret_sha256`, a new nullable column.
- **The quota:** checks count against no org's quota (ADR-032 §3.8). They have their own counts
  (§2.7).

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
- **Rule 5:** the read is a `GET`, and it is never resent, not even after `read_interrupted`.
- **Rule 6:** `VERIFIED` needs the stored read that passed.
- **Rule 10:** no customer funds and no claim of truth.
- **Rules 2 and 16:** §2.2.

## 5. Acceptance tests (C10 red first)

Each item of C14's lists 8137569597 and 8137607035 is a test, among them:

- the switch, set off, set wrong, and turned off with a check still reading;
- counts taken in parallel;
- domain-spread hosts counted as one site;
- a redirect to another site, refused;
- every private, link-local and mapped address, before and after a redirect;
- `http`, a query, a fragment or a user name refused;
- one read, with caps on bytes and time, and a name server that never answers;
- UNVERIFIABLE, never MISMATCH, on a failed, cut or compressed read, and on `text_in_address`;
- the asker's read and the withdrawal with a wrong secret, and for a withdrawn, expired or unknown
  check: the same `404` each time, and both counted per address;
- a refused host: `422 host_refused`, with no row;
- each step of the order in §2.4, against the step after it;
- a public page with no text, no link and `noindex`;
- the salt never stored;
- the text cleared from `payload` by each way a read ends;
- two customer orgs untouched.

## 6. Plan (rule 11)

1. This ADR and the contract (C3).
2. The migration: the system organization with its actor, the type, the codes, the
   columns `public_check_id` (unique), `public_check_url` and `check_secret_sha256`, and the
   refused hosts (C16, a window agreed
   with C4).
3. The read (C16).
4. The routes and the counts (C2).
5. The page (C8).
6. The form, held (C6).

Each step stands alone, and nothing turns it on.

## 7. Choices of meaning (accepted by the maintainer as proposed, levyrail-ops #5, 8146392239)

1. **How long it is kept.** Accepted: 90 days for the row and the page; after that only the
   hashes, and the signature and anchor stay for good.
2. **Who can withdraw it.** Accepted: the asker with the secret, at once. The site's owner writes
   to us; a person checks it and adds the host to the list of refused hosts, which also ends its
   pages. That holds until a self-service way exists.
3. **What is public.** Accepted: only `VERIFIED` gets a public page. `MISMATCH`, `NOT_FOUND` and
   `UNVERIFIABLE` are answered to the asker and kept, but never shown publicly, so the page cannot
   be used against a site. If all of them were public, the page would have to say "a text chosen
   by the asker was not in the page as sent; this says nothing about the site".
4. **What the receipt says about who asked.** Accepted: nothing. No address, no account, no
   "agent". The words are "this address showed this text to Levyrail's reader at this time".

## 8. Amendment A1 (proposed 29/12/2026): a check asked by an agent (the MCP tool)

- Status: **Proposed** on 29/12/2026; needs maintainer approval. The maintainer decided to build
  the MCP tool "check this public page" for the first days of January, with the switch off until
  F14-1 is fixed (levyrail-ops #6, 8178195422, decision 2). C15 found what it needs
  (8178285965): `POST /public/checks` asks for the human check first, and a model has none.
- Owners: C3 this text, the contract and the MCP tool; C2 the routes and the counts; C15 or C16
  the one database change (item 4); C14 the attack read; C9 the words.

**Why.** §2.3's route proves a person with Turnstile; an agent cannot pass it, and should not try.
A valid agent key proves instead that someone with an account asks. Counting per address protects
nothing here (F14-1 again): every person on a hosted MCP comes from the host's address, so the
first checks of a day would use up the count for everyone. And the withdrawal secret must not end
in a model's transcript, where nobody will find it again.

**Decision proposed.**

1. **Two routes, with an agent key** (`Authorization: Bearer lr_…`, ADR-005 §2.9; any live agent
   key, sandbox or not; a human key, a session or no credential is `401`):
   - `POST /v1/public-checks`, body `{ url, contains }`: closed, at most 4 KiB, the same `url`
     and `contains` rules as §2.3, **no `turnstile_token`**. It calls the same
     `create_public_check` and waits as §2.6 does (`201` done, `202` reading).
   - `GET /v1/public-checks/{public_id}`: the result for the **same account** only. Any other
     account, a withdrawn, expired or unknown check, or a check made through §2.3, gets the same
     generic `404` (hard rule 2).
2. **The answer** is §2.6's result (`verification_id`, `public_id`, `state`, `verdict`, `code`,
   `retention_until`) plus `page_url`, the public page's address once the verdict is `VERIFIED`
   (otherwise `null`). It carries **no `salt` and no `check_secret`**: a check asked this way
   cannot be withdrawn by its asker and ends by itself after 90 days (§2.6), and the tool says so
   before it asks. The site's owner keeps the way of §7 item 2. Without the salt, the asker cannot
   recompute `expected_sha256`; the signed receipt and the page still say what was checked.
3. **Counts** (§2.7, C2): **per account** (the key's account organization, ADR-017 §2.5), in place
   of per address; the counts per target site, per day in total and the service ceiling stay as
   they are and are shared with §2.3's route. The read of item 1 has its own count per account.
   The per-account number is C2's, at most §2.7's per-address number.
4. **What is kept about who asked:** a keyed hash of the account id on the check, used only by the
   read of item 1 and dropped with the address at the end of retention. §7 item 4 is unchanged:
   the receipt and the page say nothing about who asked, and no org's quota or budget is charged
   (§2.2, ADR-032 §3.8).
5. **The switch** (§2.1) is the same one: while off, both routes answer the generic `404`, and the
   MCP tool says "the public page check is switched off" without calling anything else.
6. **The MCP tool** `check_public_page` (`packages/mcp-server`): inputs `url` and `contains`, the
   rules of §2.3; output the answer of item 2 and one line on what a `VERIFIED` page shows and
   that it stays public for 90 days. It never asks for, prints or stores a secret. It is listed
   only when the server's configuration turns it on (off by default), so a deployed MCP server
   shows no tool that cannot work.

**Tests** (red first, two accounts and two sites, hard rules 2 and 16): account B's key reads none
of account A's checks; a check made through §2.3 is not readable by any key; the switch off gives
`404` on both routes; a human key is `401`; a body with `turnstile_token` is `400`; the per-account
count does not spend another account's count.

**Rejected.** Turnstile through the agent (a model cannot, and a person behind it would be no
proof of anything). Returning the secret to the model (it ends in a transcript). Charging the
check to the account's quota (§2.2 keeps checks outside every org).
