# ADR-041 — A second step at sign-in for customers: an authenticator app (TOTP)

- Status: **Proposed** on 29/12/2026. The decision to build it is the maintainer's (levyrail-ops #6,
  coordinator 8178195422, item 4: "as early as possible"). The text below is **not accepted**: its
  acceptance is the maintainer's, and no code is merged before it (hard rule 8). Branches for the
  tables, routes, screens and tests may exist before that; they stay unmerged.
- Date: 2026-12-29
- Ticket: customer two-step sign-in · hard rules 2, 3, 6, 8 and 16
- Amends, when accepted: ADR-005 §2.1 (a sign-in may end in a second step instead of a session),
  §2.3 (a session records how it was made), §2.5 (new limits), §2.12 (new routes and which credential
  they take); ADR-005a (new functions for the auth role); ADR-005b §2.2 and ADR-011 §2.2 (the verify
  route they end in answers a ticket instead of a session for a person who has the step on).
- Owner of what follows:
  - **C2:** this text, the routes and their limits;
  - **C1:** the tables, the migration and the functions (§3);
  - **C3:** the contract and OpenAPI of the new routes (`planned` until they are live);
  - **C5** with **C12:** the setup screen, the code step and the recovery codes;
  - **C10:** the journey as `it.todo` until the routes exist.
- Gate: C4 for the migration and the auth parts; C14 attacks the text first; C9 for the words.
- Builds on: ADR-005 §2.1 to §2.8 and §18 (the owner's second step, whose pure code this reuses),
  ADR-005a, ADR-005b, ADR-011, ADR-017 §2.5, ADR-040 (sealed secrets).

## 1. Context

Today the first and only step of a sign-in is a thing the mailbox (or a Google or GitHub account)
holds: the magic link, the six-digit code of ADR-005b, or an OAuth login. Whoever reads the mailbox
signs in. The owner's page already has a second step from an authenticator app (ADR-005 §18) for one
person; a customer has none. The maintainer wants it for customers as early as possible.

What this text decides: whose it is, when it is asked, what is stored and how, what a lost phone
means, how many tries, what an account may require, and what is **not** claimed.

## 2. Decision

### 2.1 Whose it is

- **A second step belongs to a person** (`people`), not to a user: one person may have users in
  several organizations (`users_person_id_org_id_key`), and one phone should serve all of them.
- It is **optional for each person** and **off until the person turns it on**. The holder of an
  account may **require** it for the account (§2.7).
- A person who has not turned it on, in an account that does not require it, signs in as today.

### 2.2 What is asked, and when

- **The code** is TOTP (RFC 6238: HMAC-SHA1, 30-second steps, 6 digits), the same as the owner's
  page, so every authenticator app works; the previous, the current and the next step are accepted.
  The pure functions of `apps/api/src/owner/step-up.ts` (base 32 decoding, the code of a step, the
  match) move to a shared module without a change of behaviour; the owner's tests stay as they are.
  A base 32 **encoder** (to show the secret and build the `otpauth://` address) is new code. The
  owner's secret (`LEVYRAIL_OWNER_TOTP_SECRET`) and its cookie stay separate.
- **A second step follows every first step** for a person who has it on: the magic link, the
  six-digit code, Google and GitHub alike. A provider's own two-step check is not seen by Levyrail and
  is not counted as ours.
- **No session exists between the steps** (§2.4). A session, its cookies, its `signed_in` event and,
  for an OAuth login, the link of the provider identity exist only after the second step.
- **Which routes are asked for it:** none of the existing ones; it is part of the way in, not a gate
  on single actions.
- **Sessions that exist when it is turned on are revoked** (every other session of the person; the one
  that confirms stays), so a session an intruder made before the person turned it on does not survive
  (§2.6).
- **API keys are not sessions.** A key is made from a session (ADR-005 §2.9). A **human key** carries
  `approvals:decide`, `policies:write` and `kill_switch:write`, and **no change of the second step
  revokes a key**. A key made by an intruder before the person turned the step on therefore survives
  it; the reset runbook lists and revokes the person's human keys (§2.5), and the person is told by
  mail (§2.3). This is stated, not solved here.

### 2.3 Turning it on, off, and recovery codes

Routes, none in the first OpenAPI document until live. **Credential:** the ordinary session with the
CSRF header (ADR-005 §2.3), except where a point says a ticket. Every route that takes a **code**
(app code or recovery code) uses **the same limits and the same step claim as §2.4**; there is no
route that takes a code without them.

- `POST /v1/auth/second-step/setup`: makes a **pending** secret (160 random bits, base 32), stored
  **apart from the active one** (§3), and answers it and the `otpauth://` address once. **The QR is
  drawn in the page itself** from that address; no outside service sees it. **When a second step is
  already on, `setup` needs `{code}`** (app code or recovery code) and does not touch the active
  secret; it only prepares a replacement. A second call replaces only the pending secret. A pending
  secret older than 15 minutes is refused by `confirm` itself (the hourly job only deletes it).
- `POST /v1/auth/second-step/confirm` `{code}` (the code of the pending secret): turns the step on, or
  swaps the pending secret in for the active one, and answers a **new set of recovery codes** once.
  In one transaction it also sets the step claim, revokes the person's other sessions and writes the
  events (§3).
- `POST /v1/auth/second-step/disable` `{code}`: turns it off. Refused for a person whose account
  requires it (§2.7).
- `POST /v1/auth/second-step/recovery-codes` `{code}`: a new set; **every older code is void**.
- `GET /v1/auth/second-step` answers `{enabled, recovery_codes_left}` and nothing of any secret.
- **A person who signed in with a recovery code** (`sessions.second_step_via = 'recovery'`) may, for
  **15 minutes** from that session's creation, call `setup` and `confirm` **without** a current code, so
  a lost phone is replaced by a new app and a new set in one visit. The code was already counted at the
  sign-in. After 15 minutes the session needs a code as any other.
- **The person is told by mail** (the account's own address, text without a code or a secret) when the
  step is turned on, turned off, replaced, given a new set of recovery codes, when a recovery code
  was used, or when the daily cap of §2.4 point 7 is reached. The mail is the only warning a person gets that someone enrolled in their place (§2.7).

### 2.4 The sign-in with a second step

1. **The first step is unchanged up to its last statement.** For a magic link, a six-digit code and an
   OAuth login alike, the browser reaches the existing verify route (`POST /v1/auth/magic-link/verify`
   or `POST /v1/auth/sign-in-code/verify`; for OAuth, the callback of ADR-011 §2.2 is **unchanged**:
   it makes the browser-bound token and the web page posts it to `magic-link/verify`). The token, its
   browser binding, the account lock and the sign-up throttle work as today.
2. **Not enabled, not required:** a session, as today.
3. **Enabled:** the verify route consumes the token, **does not** create a session, does not link a
   provider identity and does not write `signed_in`; it creates a **ticket** and answers
   `200 {"second_step": "required", "ticket": "<32 random bytes, base64url>"}` in the **body**. **No
   ticket is ever in a URL, a fragment or a redirect**, so none can be planted in another person's
   browser. The ticket is **bound to the browser** that made it: with the answer the route sets the
   cookie `__Host-levyrail_second_step` (32 random bytes; `HttpOnly`, `Secure`, `SameSite=Strict`,
   `Path=/`, 5 minutes) and the row stores only its SHA-256; the second-step call must carry both.
   Only the SHA-256 of the ticket is stored too. The page keeps the ticket in memory only.
4. The ticket row has the person, the organization of the first step, `purpose` (`verify` or
   `setup`, §2.7), the **pending identity** of an OAuth login (provider and subject, ADR-011 §2.3),
   `created_at`, `expires_at` (**5 minutes**), a try count and `consumed_at`.
5. `POST /v1/auth/second-step/verify` `{ticket, code}` takes **no session**; the ticket and its
   cookie are the credential, and it counts in the **same per-address verify bucket** as the link's
   verify (30 an hour, ADR-005 §2.5), so a sign-in with a second step uses two of them. It is **two
   database calls**, because the secret is sealed and the code is compared by the API:
   - **(a)** one transaction locks the ticket row, checks that it is live, has the cookie's hash and has
     the purpose `verify`, **counts the try and commits** (every try counts, right or wrong), and
     returns the sealed secret, the ticket id and the database time;
   - the API opens the secret, compares the code in constant time against the previous, current and
     next step (and, for a 12-character code, the recovery codes by their HMAC);
   - **(b)** only on a match, one transaction consumes the ticket if it is still live, claims the time
     step (`UPDATE … SET last_step = $step WHERE last_step < $step`; `last_step` is never null, §3),
     re-checks that the account is not locked and the person is not deleted, links the pending
     identity, makes the session, writes `signed_in`, and answers `200` with the cookies as the first
     step does today. A lost race (an used step, a consumed ticket) is the answer of point 6.
6. **Wrong code, wrong or missing ticket, a missing or wrong cookie, an expired or used ticket, a
   used time step, and a ticket of a person whose step was turned off in between all answer the same
   `400 invalid_second_step`** with the same body and headers. The time is not claimed to be the same.
7. **The limits, per person and not per ticket** (so a new first step never gives new tries):
   - **5 tries in 15 minutes** (bucket `second_step:<person id>`, a fixed window, ADR-005 §2.5; a sixth
     is `429` with `Retry-After`, **even with the right code**, until the window ends). A fixed window
     lets up to 10 tries fall across a boundary; stated, as in ADR-005 §18.
   - **20 wrong app codes a day** (a second counter of the same bucket class): when spent, every app
     code is `400 invalid_second_step` until the next day; the person uses a recovery code. A right
     code is never counted as wrong.
   - **5 tries per ticket**, then the ticket is dead.
   - A counter that cannot be written answers `503` and the code is not looked at (the count is made
     in call (a), before the code is compared).
8. **The odds, with the real numbers.** Three steps are valid at a time, so one try hits with chance
   3 in 1,000,000. With the daily cap, 20 tries a day give 6 in 100,000 a day (about 2% a year of
   continuous attack on one chosen person), and the 5-in-15-minutes limit makes the cap the binding
   one (480 tries a day would otherwise be 0.14% a day). The person gets the mail of §2.3 when
   the cap is reached.
9. **Recovery codes are limited per ticket only (5 tries) and by the general limits.** They are 60
   random bits each; ten live ones give at most 10 in 2⁶⁰ per try, and **a right recovery code is
   never refused because of other people's wrong app codes**. This is what keeps a person who holds
   the phone's recovery codes from being locked out by someone who only holds the mailbox. The cost is
   stated: a mailbox holder can spend the person's app-code allowance of the day; the person then
   signs in with a recovery code, or tomorrow with the app.
10. The step is computed from **the database clock** (ADR-005 §2.1: `expires_at > now()` is the
    existing way every time in the sign-in is decided).
11. **A locked account** (ADR-005 §2.4) is refused at the first step as today and gets no ticket; it
    is checked again in call (b).

### 2.5 Recovery codes and a lost phone

- **Ten recovery codes**, made when the step is turned on and **shown once**. Each is 12 characters of
  base 32 (60 random bits, in groups of four), single use. Stored: `HMAC-SHA256(key, person id ‖ 0x00
‖ code)` with a key derived by HKDF-SHA256 from the session secret and the label
  `second-step-recovery-v1` (as ADR-005b §2.1 does for its code), **not** a bare hash: a bare fast
  hash of 2⁶⁰ values could be searched offline from a copy of the table; with the key it cannot.
  `used_at` marks a spent one.
- A recovery code goes in the same field as the app code (6 digits against 12 characters).
- **A recovery code that signs in does not turn the step off.** The session it makes has
  `second_step_via = 'recovery'` (§2.3, 15 minutes of replacing the app), and the mail of §2.3 goes out.
- **A lost phone with no recovery code** has no self-service way: the mailbox is exactly what the step
  does not trust. The way is an **operator reset** (a database function run by a person, after the
  checks the maintainer names in the runbook): it turns the step off, **revokes every session of the
  person and lists and revokes their human keys**, writes the events (§3) and sends the mail. If the
  account **requires** the step (§2.7) the person is sent through `setup` at their next first step.
  The checks are the maintainer's to decide (§6, question 1).

### 2.6 What a change does to sessions

Turning on (the `confirm`), turning off, a new set and an operator reset **revoke every other
session of the person**; for an operator reset, which has no session, **all** of them. The session
that confirms or asks stays. All of these, and every creation of a session and every client switch
(ADR-005 §12 item 3), run under **one lock on the person's row** in `people`, so a switch that races a
revocation cannot leave a live session behind.

### 2.7 What an account may require

- **The holder** (`holder_person_id` of the account's `platform` organization, ADR-017 §2.5) may set
  `require_two_step` on the account organization, with
  `PUT /v1/account/two-step-requirement {required}`: session and CSRF, **and a current code**, so a
  stolen session cannot lift it.
- **Effect:** at the first step of any person who has a user in **a client organization of that
  account** (an organization of kind `seller` whose `parent_org_id` is the account organization, ADR-005
  §12 item 2; the account organization itself has no `users` of this kind), a person with no step gets
  `second_step: "setup"` and a ticket with `purpose = 'setup'`. That ticket is a credential for
  **`setup` and `confirm` only** (a `verify` ticket is refused there, a `setup` ticket is refused by
  `verify`), lives **15 minutes**, and is dead as soon as the person has an active step; the session is
  made when `confirm` succeeds.
- **Enrolment trusts the first step.** Whoever holds the mailbox when the requirement first applies can
  enrol their own app in the person's place, and the person is then locked out (§2.5 has the operator
  reset). **The requirement therefore protects nobody until each member has enrolled**, and the mail of
  §2.3 is the only warning. This is stated, and the reset runbook names the case.
- **The switch of ADR-005 §12 does not ask again** (the person passed the step in this session), and
  the session made by a switch copies `second_step_at` and `second_step_via` from the one it replaces.
- A person with users in two accounts, one requiring it and one not, has it once and is asked at every
  sign-in as soon as it is on.
- **Turning the requirement on revokes nothing.** Sessions that exist last their 8 hours (ADR-005
  §2.3); no route lets one person close another's session.

### 2.8 What a session records

`sessions` gets two nullable columns: **`second_step_at`**, the time of the second step that made the
session (null when the person had none, and for every session made before this ADR), and
**`second_step_via`**, `'app'` or `'recovery'`. `GET /v1/session` answers `second_step: true | false`
and nothing else of them. Nothing else in the API changes its answer by these values in this release;
they exist so a later route can ask for a recent second step. They record that a step was passed, not
that the person is who they say.

## 3. Data (C1)

Three new tables and columns, behind the auth role (ADR-005a); **the runtime role has no grant on any
new table**:

- `person_second_steps`: `person_id` (primary key, references `people`); the **active** secret
  (`secret_sealed`, `secret_key_id`, `enabled_at`, `last_step bigint not null default 0`); the
  **pending** secret **in separate columns** (`pending_sealed`, `pending_key_id`, `pending_at`). The
  secret is **sealed** with the key of ADR-040 under a purpose label of its own (a TOTP secret cannot
  be hashed: a code is computed from it). A row with a pending secret older than 15 minutes has it
  cleared by the hourly housekeeping.
- `person_recovery_codes`: `person_id`, `code_hmac` (hex), `used_at`, unique `(person_id, code_hmac)`.
- `second_step_tickets`: `id`, `ticket_hash` and `browser_hash` (hex SHA-256), `person_id`,
  `org_id` (the organization of the first step), `purpose` (`verify` | `setup`), `pending_provider` and
  `pending_subject` (an OAuth login's identity, null otherwise), `created_at`, `expires_at` (a check:
  at most 15 minutes after `created_at`), `tries`, `consumed_at`. Purged after a day.
- `sessions.second_step_at` and `second_step_via` (§2.8); `organizations.require_two_step boolean not
null default false`, settable only on a `platform` organization.
- **Row level security.** RLS is **enabled on all three tables with no policy and no grant to any
  runtime role** (as `people` and the other global tables are); every read and write is a `SECURITY
DEFINER` function of the auth role that takes the person id from the first step's result, the session
  or the ticket, **never from a request body** (hard rule 2). `organizations.require_two_step` has the
  ordinary RLS of `organizations`; the function that sets it checks that the caller holds **that**
  account. A test proves the runtime role cannot read the three tables.
- **Same-tenant parent check.** A ticket's `(person_id, org_id)` must be a `users` row
  (composite foreign key to `users (person_id, org_id)`).
- **Events (hard rule 3).** `auth_events.org_id` is not null and `kind` is a closed list
  (`AUTH_EVENT_KINDS`, with its `auth_events_kind_refs` check), and the table has no person column. The
  migration adds the kinds `two_step_enabled`, `two_step_disabled`, `two_step_replaced`,
  `two_step_reset`, `recovery_codes_replaced`, `recovery_code_used`, `two_step_required_set` and
  `sessions_revoked`, with their check. **A person-level event is written once for each organization in
  which the person has a user** (the organization of the session for a change made in a session), in
  the same transaction as the change; an operator reset, which has no session, writes one for each. An
  event carries no secret, no code and no address.
- **Erasure.** `erase_account` (ADR-005 §2.8) deletes the person's rows of the three tables, and a
  test proves it.
- **Two-tenant tests:** a person with users in two organizations has one step; a person of organization
  A never reads, confirms, disables or resets that of a person of B; a requirement set by A's holder
  does not touch B's members.

## 4. Hard rules

- **Rule 1:** no money. **Rule 2:** §3. **Rule 3:** §3 (state, event and session in one transaction).
- **Rule 6:** `second_step_at` and `second_step_via` are stored facts of a passed step, not a claim of
  identity. **Rule 8:** this text first; no merge before the maintainer accepts it.
- **Rule 16:** secrets only through the sealing key of ADR-040 and the session secret's derivation;
  nothing assumes one organization.

## 5. Acceptance tests (two people, two organizations, a person in both)

1. A person with the step on: each first step (link, six-digit code, Google, GitHub) answers
   `second_step: "required"` in its body, sets **no session cookie** and links **no** provider
   identity; a right code with the ticket and its cookie makes the session; the same ticket with
   another browser's cookie, or with another person's code, does not.
2. The OAuth callback is unchanged (the existing tests of ADR-011 still pass) and no ticket is in any
   URL, redirect or log line.
3. A ticket works once: two concurrent right calls make exactly one session; the other answers
   `invalid_second_step`.
4. Wrong code, expired ticket, used ticket, missing cookie, a used time step, a person who turned the
   step off in between: the same status, body and headers.
5. Every try counts in call (a) before the code is compared: 20 parallel wrong tries end at 5 counted;
   the sixth, right or wrong, is `429`; a counter that fails is `503`.
6. The 21st wrong app code of a day is `400` while a recovery code still signs in.
7. A time step accepted once is refused again, also across two parallel instances; `last_step` is
   never null.
8. Recovery: a right code signs in, is refused the second time, a mail is sent, the step stays on, the
   session may replace the app for 15 minutes without a code and not after; a new set voids the old;
   five wrong recovery codes on a ticket end the ticket and **do not** touch the person's app-code
   bucket.
9. `setup` with the step on and no code is refused and **the active secret is untouched**; `setup`,
   `confirm`, `disable` and `recovery-codes` each count and claim like `verify`; a `verify` ticket is
   refused by `setup` and the reverse.
10. A pending secret older than 15 minutes is refused by `confirm`; a wrong code does not turn it on.
11. `confirm` and a change revoke the person's other sessions; a client switch racing a revocation
    leaves no live session.
12. A requirement: a member of a client organization with no step reaches only `setup` and `confirm`
    and gets a session only after confirming; a member of another account is not asked; the requirement
    is set only with a current code and only by the holder; `disable` is refused.
13. An operator reset revokes every session, lists and revokes the human keys, sends the mail, and no
    route reaches it.
14. An account locked, or a person deleted, between the steps gets no session at call (b).
15. An OAuth first step leaves **no** linked identity when the second step is never passed.
16. `GET /v1/session` shows `second_step`; a client switch keeps it.
17. No code, ticket, secret or recovery code is in a log line, an event, an error body or an
    error-report breadcrumb.
18. The new functions are in the auth-role sweep; the runtime role has no grant and no policy on the
    three tables; `erase_account` removes the person's rows.
19. A real browser (Chromium): the setup page draws the QR without a request to any other host.
20. The owner's page still works with its own secret and cookie (its tests are unchanged).

## 6. Open questions for the maintainer

1. **Lost phone, no recovery code:** which checks come before an operator reset (§2.5)? Until this is
   decided there is none, which is also a way for a customer to lose their account.
2. **May the holder of an account require it** (§2.7)? A member with no phone at hand is helped only
   by a recovery code or by the holder lifting the requirement; an operator reset turns the step off
   but the requirement sends them straight back to `setup`.
3. **Is a Google or GitHub login asked for a second step** (§2.2)? The text says yes.

## 7. Plan

1. This text, read by C14 (attack) and C9 (words); accepted by the maintainer.
2. **C1:** the migration and the functions (§3), with the two-tenant tests, on a branch.
3. **C2:** the routes and limits (§2.3 to §2.8), the move of the pure TOTP functions, the base 32
   encoder, the shared tests.
4. **C3:** the contract, `planned`. **C5** with **C12:** the screens. **C10:** the journey as `it.todo`,
   then live.
5. Deploy order: database, then API, then web; `require_two_step` stays off in every account until the
   screens are live.

## 8. Rejected

- **A code by SMS or e-mail as the second step:** the mailbox is the first step; a phone number is a
  new thing to hold and to lose.
- **A hardware key or a passkey now:** a better step with its own enrolment and recovery questions; it
  can be added next to this one later.
- **A QR drawn by an outside service:** the address contains the secret.
- **Storing the secret hashed:** a code is computed from the secret, so it has to be readable; it is
  sealed instead. A leak of the database **and** the sealing key gives the second steps away, stated.
- **A per-ticket count only:** a new first step would give new tries.
- **A recovery by mailed link:** it makes the mailbox enough again.
- **A half session that may only set up or confirm:** every route would have to know about it; the
  ticket is not a credential for anything else.
- **The ticket in a fragment or a redirect:** a link can plant one in another person's browser.
- **Asking again for single actions (keys, kill switch):** a possible later step, which needs
  `second_step_at` and its own text.
