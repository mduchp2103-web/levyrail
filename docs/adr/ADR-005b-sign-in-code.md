# ADR-005b — A six-digit sign-in code next to the magic link

- Status: **Accepted** on 25/12/2026 by the maintainer (levyrail-ops #5 8065972582); proposed on
  23/12/2026. It is one item of the debut feature list (levyrail-ops #4, 7872929060 and 7987562826
  group B), not part of the 28/12 release. The source says only "six-digit sign-in code"; this ADR
  fixes what that means.
- Date: 2026-12-23
- Ticket: pre-debut feature list, sign-in code · hard rules 2, 8 and 16
- Amends: ADR-005 §2.1 (the e-mail and one more verify route), ADR-005 §2.5 (one more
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
`202 { "status": "sent" }`, ADR-005 §2.1 step 6). The e-mail now also shows a **six-digit code**,
under the link, with the words "or type this code on the sign-in page; do not give it to anyone. Levyrail never asks you for it."
The e-mail text is the same for a new and a known address.

**One switch** (amended 25/12/2026, levyrail-ops #5 8068976158): the code in the e-mail and its
verify route (§2.2) share one switch, `LEVYRAIL_SIGNIN_CODE_ENABLED`. It is off by default (unset or
`false`), and a value other than `true` or `false` is refused at start-up. It is turned on by hand
only after the sign-in page has its code field (§6 step 4).

- **While it is off:** the e-mail is the link alone; no code is made and `code_hmac` stays null, so
  turning the switch on never makes live a code that no e-mail showed. The route is not registered:
  it answers the generic `404 not_found`.
- **It is a switch, not a secret:** the key of the code stays derived as below.

- **The code:** six decimal digits from the CSPRNG, uniform (no modulo bias), leading zeros allowed.
- **What is stored:** never the digits. `code_hmac = HMAC-SHA256(key, normalised address ‖ 0x00 ‖
code)` on the token's row (§4). The key is derived with HKDF-SHA256 from the existing session
  secret and the label `signin-code-v1`, so no new secret variable is added (§8 point 3). Rotating the
  session secret makes the live codes fail (up to 15 minutes, each failure counts as a wrong try);
  the links survive.
- **One live code per address, voided only by a stored token:** the code of every earlier live
  token of the address is voided (`code_hmac` null) **in the same transaction, under the same
  per-address lock, that inserts the new token** (ADR-005 §2.1 step 4 and the lock of
  `create_magic_link`). A request that is throttled per address inserts nothing and voids nothing,
  so a throttled request cannot take a code away from a person whose e-mail was sent.
- **Lifetime:** the token's own, 15 minutes. A code also dies when its token is consumed by the link.

### 2.2 The verify route

`POST /v1/auth/sign-in-code/verify` `{ email, code }`, no credential, no Turnstile (the request
already passed it). It counts in the **same per-IP bucket as the link's verify** (30 an hour,
ADR-005 §2.5), so the two routes together never give an IP more than 30 tries an hour.

- `email` is normalised as in ADR-005 §2.1 step 3; `code` is exactly six digits, else
  `400 validation_failed`.
- **One database function, one statement.** The route calls one `SECURITY DEFINER` function
  (ADR-005a: the auth role's only way in; the address and the code HMAC are its arguments, the
  function adds no bare-address read of its own). Inside it one row-locking
  `UPDATE magic_link_tokens SET code_attempts = code_attempts + (code_hmac IS DISTINCT FROM $h)::int,
consumed_at = CASE WHEN code_hmac = $h THEN now() ELSE consumed_at END,
code_hmac = CASE WHEN code_hmac = $h OR code_attempts + 1 >= 5 THEN NULL ELSE code_hmac END
WHERE <address matches> AND consumed_at IS NULL AND expires_at > now() AND code_hmac IS NOT NULL
AND code_attempts < 5 RETURNING …` compares, counts and consumes together. A wrong code **returns
  and commits** (the function answers "no", it does not raise, so the increment is not rolled back).
  Parallel guesses queue on the row lock: the fifth wrong one voids the code, and no sixth guess
  can be read. Exactly one of two concurrent correct calls consumes the token.
- **A wrong code** is the fifth try at most; at five, the code is voided (`code_hmac` null). The
  link of the same token stays valid.
- **Every refusal is one answer:** unknown address, no live code, expired, used, wrong code and
  voided code all give `400 invalid_code`, with the same body and headers. The claim is about the
  answer, not the timing: a live code causes one row write that a dead one does not, so a very
  careful observer could tell that **a sign-in is pending for an address** (never whether an account
  exists, because an unknown address also gets a token). A dummy HMAC compare is done when no row
  is found, to remove the cheapest difference.
- **Wrong-code budget per address:** at most **10 wrong codes a day** per address, counted by the
  function in the same statement. When it is spent, every code attempt for that address is
  `400 invalid_code` until the next day, and the person uses the link. This is what bounds guessing
  (§2.3). A correct code is never counted.
- **On success:** the account is provisioned if the person is new (ADR-005 §2.2, same transaction,
  the sign-up throttle of ADR-005 §2.5 applying as for the link: `429`, token kept), a session is
  created, and the answer is `200 { user, org, csrf_token, expires_at }` with the same cookies as
  the link. A locked account (ADR-005 §2.4) gets `403 account_locked` and no session.

### 2.3 What six digits are worth, with the real numbers

One million values. Per issued code the chance of a hit is at most 5 in 1,000,000. The honest bound
is higher, because an attacker can cause codes to exist:

- **One address:** ADR-005 §2.5 allows 10 e-mails a day to an address, so 50 guesses a day, and with
  the wrong-code budget of §2.2, **10 a day**: 1 in 100,000 a day, about 0.4% a year of continuous
  attack on one chosen address. The victim sees e-mails arrive; the attack is noisy.
- **Many addresses from one IP:** at most 30 verify calls an hour, 720 a day, each a 1-in-1,000,000
  guess: about 7 in 10,000 a day per IP, and only against an address that has a live code.
- **The system's bound is per address, not per IP.** Whatever the number of IPs, each address faces
  at most 1 in 100,000 a day; across _k_ addresses that have a live code, the expected hits a day
  are at most _k_ × 10⁻⁵. The per-IP figure above is only what one IP can do.
- **Alarm:** the API counts the codes it refused in the last hour, per process, and shows the
  number on `/ready` (header `Levyrail-Signin-Code-Wrong-1h`, issue #2235); the probe alerts above
  100 an hour across all addresses. It is a health gauge for the alarm, not a public metric of
  ADR-022: nothing is exported and nothing but the number is stored.
- **What a failed attack costs the victim:** five wrong tries by anyone void the victim's code, and
  the daily budget can make the code unusable for the day. **The link and a new e-mail still work**
  (a new e-mail is subject to ADR-005 §2.5, 3 an hour; an attacker who has used that quota can make
  a new e-mail silent, and then the person waits for the hour). This is a nuisance, never a sign-in.
- **A person who tells the code to someone else** is phished, as with a link; the e-mail says so.

## 3. Hard rules

- **Rule 2:** the tenant is not in the request. The address finds the person, and the person's org
  comes from the account, never from the body. Person A's code cannot sign in person B.
- **Rule 3:** consuming the token, provisioning and the session commit together or not at all.
- **Secrets hygiene (hard rule 10):** no digit is stored or logged; the log carries the address hash, not the code.
- **Rule 16:** two people and two orgs in every test.

## 4. Data (C1)

Two columns on `magic_link_tokens`: `code_hmac bytea null` and `code_attempts smallint not null
default 0 check (code_attempts between 0 and 5)`; the daily wrong-code count per address is kept by
the same function (a small counter keyed by the address HMAC of ADR-005 §2.8, one row a day, removed
by the existing cleanup). `create_magic_link` gains the code HMAC argument and the voiding of §2.1;
one new `SECURITY DEFINER` function `verify_sign_in_code(address, code_hmac)` consumes, provisions
and creates the session as the link's function does (ADR-005a §2.1), and is added to
`AUTH_ROLE_FUNCTIONS` and to the auth-role sweep test. ADR-005a gets a one-line amendment for it. No
new table for the code itself. An erased person's rows go with the existing erasure.

## 5. Acceptance tests (two people, two orgs)

1. The code from the e-mail signs in the right person; org A's person never gets org B's session.
2. A second use of the same code is `400 invalid_code`; the link of the same token afterwards is
   `400 invalid_token` (the link route's own answer), and the code of a token whose link was used is dead.
3. Five wrong codes void the code; the sixth, even if right, is `400 invalid_code`; the link works.
4. An unknown address, an expired code and a wrong code have the same answer and headers; their times
   do not differ by more than the dummy compare's noise.
5. A new request voids the earlier code and leaves the earlier link working.
6. The 31st verify call from one IP in an hour (link and code together) is `429`; an unknown
   address is counted the same.
7. Two concurrent correct calls: exactly one session.
8. A locked account is `403 account_locked`; a new person is provisioned once.
9. A mail scanner that follows the link does not use the code, and a typed code does not consume
   a link that nobody followed beyond its own token.
10. No digit is in a log line, an event or an error body.
11. Parallel wrong guesses (20 at once) end with at most 5 counted and the code voided; none after.
12. A void racing a verify: exactly one outcome, never a session from a voided code.
13. A request throttled per address leaves the earlier code usable.
14. Sign-up throttle: a new person over the daily sign-up limit gets `429` and the token is kept.
15. The daily wrong-code budget: the 11th wrong code of a day, even for a live code, is `400`.
16. The new function is in the auth-role sweep, and no other role can execute it.
17. The switch: unset or `false` gives an e-mail with no code, no `code_hmac` on the token and
    `404` on the route; `true` gives both; any other value stops start-up.

## 6. Plan

1. **C3:** contract and OpenAPI (`planned`).
2. **C1:** migration and function.
3. **C2:** route, limits, e-mail text.
4. **C5:** the code field on the sign-in page. It ships first, and the page shows it only while the
   switch is on; the switch is turned on after it is on main (§2.1).

## 7. Rejected

- **Code instead of the link:** it loses the one-click case and adds typing for everyone.
- **A longer code or letters:** harder to read from a phone; the limits already carry the security.
- **SMS or an authenticator app:** a new channel, a new provider and a new data class; later.
- **A code that works for every live token of an address:** each token would add guesses.

## 8. Decided

Accepted as proposed on 25/12/2026 (levyrail-ops #5 8065972582):

1. **Link plus code in one e-mail.**
2. **Five tries per code and ten wrong codes a day per address**; §2.3 has the resulting bounds.
3. **Key by HKDF from the session secret**, no new secret variable.

Amended on 25/12/2026 with one switch for the code and its route (§2.1, levyrail-ops #5 8068976158).

## 9. Amendment of 29/12/2026: a new request voids only the earlier codes of the same asker (item 7)

**Status:** decided by the maintainer on 29/12/2026 (levyrail-ops #6, coordinator 8178195422, item 7; the option is in 8123300626). Amends §2.1, §2.2 and §2.3. **Where §2.1, §5 test 5 and ADR-005 §15 point 3 say "one live code per address", read one live code per asker of an address.** A person who asks again from another network is another asker, so the earlier code stays live until it expires. No route, answer or limit of the request route changes; the verify route's answers do not change (§2.2). The migration and its tests are C1's; this text comes first (hard rule 8).

**The problem.** A request that is accepted voids the code of **every** earlier live token of the address (§2.1). A stranger who asks for a known address after the owner has asked takes the owner's code away; the owner's link, in the same mail, still works. It is a nuisance, not a sign-in, but anyone can cause it.

**Decision.**

1. **A new request voids the earlier codes of the same asker only.** "Same asker" is the same `ip_hmac` on the token (ADR-005 §15 point 1). The rest of §2.1 is unchanged (same transaction, same per-address lock, a refused request voids nothing). The voiding `UPDATE` still covers **dead** codes (consumed or expired) of the same asker, so the index of point 2 cannot refuse the insert.
2. **The unique index is replaced.** `magic_link_tokens_one_code` (migration 0166, `schema.ts`) is unique on `(email)` where a code exists, so a second live code of an address cannot be stored at all (the insert would fail with `23505`, which the route turns into `503`, and a stranger's one request would block the owner's own). The migration replaces it by a unique index on `(email, ip_hmac)`, still `WHERE code_hmac IS NOT NULL`.
3. **The bound on live codes of one address** is one for each asker (point 1) and at most 9 in all, because the e-mail-wide bound allows 9 live tokens (ADR-005 §15 point 2). No new bound is added.
4. **Through the web the split does nothing until the client-address source is set**, exactly as ADR-005 §15 point 4: every visitor shares one `ip_hmac`. **A caller of the API's own host is already counted at its own address** (ADR-005 §13), so between such a caller and a web visitor the split, and the higher bound below, apply from the migration on, whatever the setting.
5. **The verify compares one guess with every live code of the address** (the one `UPDATE` of §2.2 returns one row; with two live codes it would raise). Under the per-address lock, `verify_sign_in_code` locks the live rows. If one matches, **only that token** is consumed and no other row's code or try count changes. If two match (equal digits, 1 in 1,000,000), the newest is taken. If none matches, `code_attempts` rises by one on **every** live code, each code is voided at its own fifth wrong try, and the daily budget rises by **one**, not one per row. The answers of §2.2 are unchanged. The migration replaces `verify_sign_in_code` as well as `create_magic_link`.
6. **"Five wrong tries by anyone void every code that was live during all five", as before:** a wrong guess names no token, so it is charged to every live code; a code issued later has its own five tries.

**What six digits are worth now (replaces the first and third bullets of §2.3).** With _n_ askers holding a live code (_n_ ≤ 9), one guess hits with a chance of at most _n_ in 1,000,000, and a day's ten wrong codes with at most _n_ in 100,000. The maximum, 9 in 100,000 a day (about 3.3% a year of continuous attack, against 0.4% before), needs nine different client subjects that each ask within the same 15 minutes; one stranger next to the owner makes it 2 in 100,000. The per-IP bound rises by the same factor (at most 720 × 9 in 1,000,000, about 65 in 10,000 a day), and so does the system's bound (at most _k_ × 9 × 10⁻⁵ expected hits a day across _k_ addresses that each hold nine live codes). The alarm does not change. **Guessing is bounded by the wrong-code budget times the number of live codes**, so this gives a stranger one new power: each further client subject that asks for the address adds one code a guess can hit, up to nine. It is accepted in exchange for the owner's code surviving, and each such request sends the owner a mail. It narrows the last rejection of §7: codes of different askers are live together, never two of one asker.

**Acceptance (C1 with C2, real PostgreSQL, two e-mail addresses, two askers).**
(a) Asker 1 requests for A, then asker 2 requests for A: both codes verify (each once).
(b) Asker 1 requests twice for A: the first request's code is void, the second's is live.
(c) A refused request voids nothing (unchanged).
(d) The same asker's request for B voids nothing of A's.
(e) With both askers' codes live, five wrong tries void both codes, both links still work, and the daily count is 5, not 10; a code requested after the third wrong try is still live after the fifth, with two tries counted.
(f) The 10 wrong codes a day for an address still end every attempt for it, whichever token.
(g) With every request from one `ip_hmac` the behaviour is that of §2.1 before this amendment (the existing tests do not change).
(h) A correct code of asker 1 leaves asker 2's code live with `code_attempts` unchanged, also when that row already has four wrong tries.
(i) Asker 1's link is used: asker 1's code is refused and asker 2's code still verifies.
(j) Two askers request at the same time: both are stored and both codes are live; both correct codes verified at the same time for a new address make one account and one session for each.
(k) Twenty parallel wrong guesses with two live codes: five counted in the day, both codes void.
(l) Two askers' codes with equal digits: one verify consumes one token and makes one session.
(m) An asker whose earlier code is expired, or whose token was consumed by its link, can request again with no error.
(n) Asker 1's new request races a verify of asker 2's code: the verify succeeds.

**Rejected.** (a) Voiding nothing (every live code stays): one asker could hold 3 live codes, so three client subjects, not nine, would reach the maximum of 9. (b) One live code per address, the oldest voided when a second asker asks: that is today's behaviour, and the stranger's first request takes the owner's code away. (c) A change of the daily wrong-code budget: left as it is until the maintainer decides, since the bound above already shows the cost.
