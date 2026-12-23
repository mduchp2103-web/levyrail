# ADR-005b — A six-digit sign-in code next to the magic link

- Status: **Proposed** on 23/12/2026; needs maintainer approval (§8). It is one item of the debut
  feature list (levyrail-ops #4, 7872929060 and 7987562826 group B). The source says only "six-digit
  sign-in code"; this ADR fixes what that means (§8 point 1 asks to confirm it).
- Date: 2026-12-23
- Ticket: pre-debut feature list, sign-in code · hard rules 2, 8 and 16
- Amends, once accepted: ADR-005 §2.1 (the e-mail and one more verify route), ADR-005 §2.5 (one more
  limit), ADR-005a §2 (one more sign-in function for the auth role), and api-spec §6.1 (the route).
- Owner of what follows:
  - **C3:** the contract and OpenAPI for the new route (`planned` until it is live);
  - **C1:** the migration (§4) and the sign-in function;
  - **C2:** the route and its limits;
  - **C5:** the code field on the sign-in page.
- Gate: C4 for the auth parts (route, function, migration), C9 for this text.
- Builds on: ADR-005 §2.1 to §2.8 and ADR-005a.

## 1. Context

Today the person gets one e-mail with a link (ADR-005 §2.1). The link opens in the browser where the
mail is read. A person who reads mail on a phone and works on a desktop must copy the link across,
and some mail apps open links in an in-app browser that has no session. A code that can be typed into
the page that asked for it removes both problems. The link stays: it is simpler where it works.

## 2. Decision

### 2.1 The same e-mail carries a code

`POST /v1/auth/magic-link` is unchanged in its request, its limits and its answer (always
`202 { "status": "sent" }`, §2.1 step 6 of ADR-005). The e-mail now also shows a **six-digit code**,
under the link, with the words "or type this code on the sign-in page; do not give it to anyone".
The e-mail text is the same for a new and a known address.

- **The code:** six decimal digits from the CSPRNG, uniform (no modulo bias), leading zeros allowed.
- **What is stored:** never the digits. `code_hmac = HMAC-SHA256(key, normalised address ‖ 0x00 ‖
code)` on the token's row (§4). The key is derived with HKDF-SHA256 from the existing session
  secret and the label `signin-code-v1`, so no new variable is added (§8 point 3).
- **One live code per address:** a new request voids the code of every earlier live token of that
  address (`code_hmac` becomes null). Their links still work; their codes do not.
- **Lifetime:** the token's own, 15 minutes.

### 2.2 The verify route

`POST /v1/auth/sign-in-code/verify` `{ email, code }`, no credential, no Turnstile (the request
already passed it), the per-IP limit of ADR-005 §2.5.

- `email` is normalised as in §2.1 step 3 of ADR-005; `code` is exactly six digits, else
  `400 validation_failed`.
- **One statement decides:** it finds the one live token of that address whose code is set, compares
  the HMAC in constant time, and on a match consumes the token (`consumed_at = now()` where it is
  still null and not expired), as the link's verify does. Exactly one of two concurrent calls wins.
- **A wrong code** adds one to `code_attempts` in the same statement. At **5** wrong codes the code
  is voided (`code_hmac` null); the token's link stays valid, and the person asks for a new e-mail.
- **Every refusal is one answer:** unknown address, no live code, expired, already used, wrong code,
  voided code and a locked-out attempt count all give `400 invalid_code`, with the same body and
  headers. When there is no row to compare, a dummy HMAC compare is done, so the time does not tell
  which case it was.
- **A per-address limit** of 10 verify calls an hour (counted for any outcome) answers
  `429 rate_limited`. It is counted without revealing whether the address exists.
- **On success:** the account is provisioned if the person is new (ADR-005 §2.2, same transaction),
  a session is created, and the answer is `200 { user, org, csrf_token, expires_at }` with the same
  cookies as the link. A locked account (ADR-005 §2.4) gets `403 account_locked` and no session.

### 2.3 What six digits are worth

One million values. The defence is not the number but the limits: a code lives 15 minutes, has 5
tries, is bound to one address and one token, and an address allows 10 verify calls an hour, so a
guess succeeds with a chance of at most 5 in 1,000,000 per issued code, and an attacker who
requests e-mails to the victim to get fresh codes is limited by the request limits (ADR-005 §2.5).
Voiding the code after 5 wrong tries lets an attacker spoil the code of a victim's e-mail, never
sign in as them; the victim's link and a new e-mail still work.

## 3. Hard rules

- **Rule 2:** the tenant is not in the request. The address finds the person, and the person's org
  comes from the account, never from the body. Person A's code cannot sign in person B.
- **Rule 3:** consuming the token, provisioning and the session commit together or not at all.
- **Rule 10:** no digit is stored or logged; the log carries the address hash, not the code.
- **Rule 16:** two people and two orgs in every test.

## 4. Data (C1)

Two columns on `magic_link_tokens`: `code_hmac bytea null` and `code_attempts smallint not null
default 0 check (code_attempts between 0 and 5)`, and one `SECURITY DEFINER` function for the verify
statement, executable by the auth role only (ADR-005a). No new table. An erased person's rows go
with the existing erasure.

## 5. Acceptance tests (two people, two orgs)

1. The code from the e-mail signs in the right person; org A's person never gets org B's session.
2. A second use of the same code is `400 invalid_code`; so is the link of the same token afterwards.
3. Five wrong codes void the code; the sixth, even if right, is `400 invalid_code`; the link works.
4. An unknown address, an expired code and a wrong code have the same answer and headers; their times
   do not differ by more than the dummy compare's noise.
5. A new request voids the earlier code and leaves the earlier link working.
6. The 11th call in an hour is `429`; the answer for an unknown address is counted the same.
7. Two concurrent correct calls: exactly one session.
8. A locked account is `403 account_locked`; a new person is provisioned once.
9. A mail scanner that follows the link does not use the code, and a typed code does not consume
   a link that nobody followed beyond its own token.
10. No digit is in a log line, an event or an error body.

## 6. Plan

1. **C3:** contract and OpenAPI (`planned`).
2. **C1:** migration and function.
3. **C2:** route, limits, e-mail text.
4. **C5:** the code field on the sign-in page, behind the route being live.

## 7. Rejected

- **Code instead of the link:** it loses the one-click case and adds typing for everyone.
- **A longer code or letters:** harder to read from a phone; the limits already carry the security.
- **SMS or an authenticator app:** a new channel, a new provider and a new data class; later.
- **A code that works for every live token of an address:** each token would add guesses.

## 8. Needs maintainer decision

1. **Link plus code in one e-mail** (proposed), or the code instead of the link.
2. **Five tries and ten calls an hour** (proposed), or other numbers.
3. **Key by HKDF from the session secret** (proposed, no new variable), or a separate
   `LEVYRAIL_SIGNIN_CODE_KEY` that the maintainer sets on Render.
