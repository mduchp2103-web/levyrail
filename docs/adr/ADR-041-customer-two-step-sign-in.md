# ADR-041 — A second step at sign-in for customers: an authenticator app (TOTP)

- Status: **Proposed** on 29/12/2026. The decision to build it is the maintainer's (levyrail-ops #6,
  coordinator 8178195422, item 4: "as early as possible"). The text below is **not accepted**: its
  acceptance is the maintainer's, and no code is merged before it (hard rule 8). Branches for the
  tables, routes, screens and tests may exist before that; they stay unmerged.
- Date: 2026-12-29
- Ticket: customer two-step sign-in · hard rules 2, 3, 6 (no claim without a stored fact), 8 and 16
- Amends, when accepted: ADR-005 §2.1 (a sign-in may end in a second step instead of a session),
  §2.3 (a session records whether the second step was done), §2.5 (new limits), §2.12 (new routes and
  which credential they take); ADR-005a (new functions for the auth role); ADR-005b §2.2 and ADR-011
  §2.2 (the sign-in code and the OAuth callback end the same way).
- Owner of what follows:
  - **C2:** this text, the routes and their limits;
  - **C1:** the tables, the migration and the functions (§4);
  - **C3:** the contract and OpenAPI of the new routes (`planned` until they are live);
  - **C5** with **C12:** the setup screen, the code step and the recovery codes;
  - **C10:** the journey as `it.todo` until the routes exist.
- Gate: C4 for the migration and the auth parts; C14 attacks the text first (bypass by the e-mail
  link, by Google or GitHub, by an old session, by the recovery path; lock-out of a victim); C9 for
  the words.
- Builds on: ADR-005 §2.1 to §2.8 and §18 (the owner's second step, whose pure code this reuses),
  ADR-005a, ADR-005b, ADR-011, ADR-040 (sealed secrets).

## 1. Context

Today the first and only step of a sign-in is a thing the mailbox (or a Google or GitHub account)
holds: the magic link, the six-digit code of ADR-005b, or an OAuth login. Whoever reads the mailbox
signs in. The owner's page already has a second step from an authenticator app (ADR-005 §18) for
one person; a customer has none. The maintainer wants it for customers as early as possible.

What this ADR must decide: whose it is (a person, or a login in one organization), when it is asked,
what is stored and how, what a lost phone means, how many tries, what an organization may require,
and what is **not** claimed.

## 2. Decision

### 2.1 Whose it is

- **A second step belongs to a person** (`people`), not to a user: one person may have users in
  several organizations (ADR-005 §2.2, `users_person_id_org_id_key`), and the same phone should
  serve all of them. Nothing of it carries an organization id except the requirement of §2.7.
- It is **optional for each person** and **off until the person turns it on**. An account owner may
  **require** it for the account (§2.7).
- A person without it signs in as today. Nothing changes for a person who has not turned it on and
  whose account does not require it.

### 2.2 What is asked, and when

- **The code** is TOTP (RFC 6238: HMAC-SHA1, 30-second steps, 6 digits), the same code as the owner's
  page, so every authenticator app works. The check accepts the previous, the current and the next
  step. The pure functions of `apps/api/src/owner/step-up.ts` (base 32, the code of a step, the match
  of a code against a step) move to a shared module without a change of behaviour; the owner's tests
  stay as they are. The owner's secret (`LEVYRAIL_OWNER_TOTP_SECRET`) and its cookie stay separate.
- **A second step follows every first step** for a person who has it on: the magic link, the
  six-digit code, Google and GitHub alike. A provider's own two-step check is not seen by Levyrail and
  is not counted as ours.
- **No session exists between the steps.** The first step consumes its token, code or OAuth state as
  it does today (so the e-mail link still works exactly once) and then, instead of a session, creates a
  **ticket** (§2.4). A session, its cookies and its `signed_in` event exist only after the second step.
  This is what "a new session only after the second step" means; there is no half session to
  restrict.
- **Which routes are asked for it:** none of the existing ones. The second step is part of the way in,
  not a gate on single actions. A session that exists was made after both steps; a person's
  **existing sessions** at the moment of turning it on keep their rest of life (at most 8 hours, ADR-005
  §2.3) and are revoked when the second step is turned off or reset (§2.6), so a stolen older session
  does not outlive a change of the person's own choosing.
- **API keys are not sessions** and are not asked for a code. A key is made from a session (ADR-005
  §2.9), so making one needs both steps.

### 2.3 Setting it up

Routes, all under a session (the ordinary cookie, CSRF header as ADR-005 §2.3), none in the first
OpenAPI document until live:

- `POST /v1/auth/second-step/setup`: makes a **pending** secret (160 random bits, base 32) and
  answers the secret and the `otpauth://` address once. **The QR is drawn in the page itself** from
  that address; no outside service sees it. A pending secret that is not confirmed in 15 minutes is
  deleted. A second call replaces the pending one.
- `POST /v1/auth/second-step/confirm` `{code}`: a right code for the pending secret turns the second
  step on and answers the **recovery codes** (§2.5) once. The code is counted as in §2.4.
- `POST /v1/auth/second-step/disable` `{code}` (or a recovery code): turns it off. Refused for a person
  whose account requires it (§2.7).
- `GET /v1/auth/second-step` answers `{enabled, recovery_codes_left}` and nothing of the secret.

Turning it on, off or resetting writes an event (`two_step_enabled`, `two_step_disabled`,
`two_step_reset`; no secret, no code, no address) in the same transaction as the change (hard rule
3).

### 2.4 The sign-in with a second step

1. The first step succeeds as today, then looks up the person's second-step state **in the same
   transaction**.
2. **Not enabled, not required:** a session, as today.
3. **Enabled:** no session. A ticket row is created and the answer is
   `200 {"second_step": "required", "ticket": "<32 random bytes, base64url>"}`. Only the SHA-256 of the
   ticket is stored, with the person, `created_at`, `expires_at` (**5 minutes**), a try count and
   `consumed_at`. The page holds the ticket **in memory only** (never a cookie, never storage); after
   an OAuth login the callback redirects to the second-step page with the ticket in the **fragment**
   (`#ticket=…`), as the magic link does (ADR-005 §2.1), so it is never in a log or a `Referer`.
4. `POST /v1/auth/second-step/verify` `{ticket, code}`, no credential, per-address limit as every
   public auth route. One statement locks the ticket row, checks that it is live, compares the code
   and, in the same transaction, marks the ticket consumed, claims the time step, writes the
   `signed_in` event and creates the session. **A ticket works once**, also under concurrent calls
   (exactly one session). The answer is the answer of the first step today: `200` and the cookies.
5. **Wrong code, wrong ticket, expired ticket, used ticket and a ticket of a person whose second step
   was turned off in between all answer the same `400 invalid_second_step`** with the same headers.
   The time is not claimed to be the same.
6. **A locked account** (ADR-005 §2.4) gets `403 account_locked` at the first step, as today, and no
   ticket.
7. **Tries are counted per person, not per ticket, and not per address:**
   **5 wrong codes in 15 minutes per person** (database bucket `second_step:<person id>`, fixed
   window, ADR-005 §2.5). A sixth try is refused with `429` and `Retry-After`, **even with the right
   code**, until the window ends. A wrong code also counts against the ticket (5 tries, then the ticket
   is dead and the person starts again from the first step). A counter that cannot be written answers
   `503` and the code is not looked at. The count is **per person** so that a new ticket from a new
   first step does not give five more tries (the first step is the mailbox, which is the thing the
   second step is meant not to trust).
8. **A time step that was accepted once is refused again** for that person: `last_step` is updated
   with `UPDATE … WHERE last_step < $step` in the same statement as the check, so a second instance or
   a restart cannot accept it twice and there is no window to turn over (this is exact where §18's
   two buckets are a workaround for a counter).
9. The step is computed from **the database clock**, the clock that already decides every other time
   in the sign-in (ADR-005 §2.5).

### 2.5 Recovery codes and a lost phone

- **Ten recovery codes**, made when the second step is turned on and **shown once**. Each is 12
  characters of base 32 (60 random bits, written in groups of four), single use. Only a SHA-256 of each
  is stored (high-entropy values: a salted slow hash adds nothing), with `used_at`.
- A recovery code is entered in the same field as the code of the app (the length tells them apart: 6
  digits against 12 characters). It counts in its **own** bucket, **5 wrong tries per hour per
  person**, and does not reset the code's bucket; a right one ends the ticket like a right code.
- **Using a recovery code, or the last one running out, is shown to the person** on the next screen,
  and a mail goes to the person's address ("a recovery code was used"). Using one does **not** turn the
  second step off; the page asks the person to make a new set (`POST …/recovery-codes`, which needs a
  current code and **voids every older code**).
- **A lost phone with no recovery code** has no self-service way back in this release: the mailbox is
  exactly what the second step does not trust, so a mailed link cannot reset it. The way back is an
  **operator reset** (`two_step_reset`, a database function run by a person, after the checks the
  maintainer names in the runbook), which turns the second step off, revokes every session of the
  person and sends a mail to the address. The runbook text and the checks are the maintainer's to
  decide (§6, question 1).

### 2.6 What turning it off or resetting does to sessions

Turning it off (with a right code), an operator reset and a new set of recovery codes (§2.5) **revoke
every other session of the person** in the same transaction. The session that asked stays. This is
the answer to "an old session" in the attack list: a session made before the person changed their
second step does not survive the change.

### 2.7 What an account may require

- The **person who holds the account** (`holder_person_id` of the account's platform organization,
  ADR-017 §2.5) may set `require_two_step` on the account's organization. It is a flag changed only through one
  function of the auth role, with an event (`two_step_required_set`).
- **Effect:** at the **first step** of any person who has a user in that organization, a person with
  no second step is sent through the ticket path with `second_step: "setup"`. The ticket allows
  **only** `setup` and `confirm` (§2.3), and the session is made when the second step is on. A person
  who has it on is asked as in §2.4.
- **A client organization of an agency account** (ADR-005 §12) follows the account that holds it: the
  switch of §12 does not ask again (the person already did the second step in this session), and a
  session made while acting for a client carries the same record (§2.8).
- A person with users in two accounts, one requiring it and one not, has it once (it is the person's)
  and is asked at every sign-in as soon as it is on.
- **Turning the requirement on does not revoke sessions** that already exist; it applies at the next
  first step. An owner who must close a session does so by the existing way (ADR-005 §2.3).

### 2.8 What a session records

`sessions` gets one nullable column, **`second_step_at`**: the time of the second step that made this
session, null when the person had none (including every session made before this ADR). `GET
/v1/session` answers `second_step: true | false` (never the time). A session made when acting for a
client organization (ADR-005 §12) copies the value of the session it replaces. Nothing in the API
changes its answer by this value in this release; it is there so a later route can ask for a recent
second step, and so the dashboard can say what the session had. The column is **not** a claim that a
person is who they say; it says that a second step was passed.

## 3. Data (C1)

Three new tables and one column of each of two existing tables, all behind the auth role (ADR-005a);
the runtime role has no grant on any of them:

- `person_second_steps`: `person_id` (primary key, references `people`), `secret_sealed` and
  `secret_key_id` (the secret **sealed** with the sealing key of ADR-040, with a purpose label of its
  own; a TOTP secret cannot be hashed, it has to be read), `pending boolean`, `created_at`,
  `enabled_at`, `last_step bigint`. A row with `pending` true older than 15 minutes is deleted by
  the hourly housekeeping.
- `person_recovery_codes`: `person_id`, `code_hash` (hex SHA-256), `used_at`; ten rows per person,
  unique `(person_id, code_hash)`.
- `second_step_tickets`: `id`, `ticket_hash` (unique, hex SHA-256), `person_id`, `purpose`
  (`verify` or `setup`), `org_id` (the organization whose first step this was, so the right session
  is made), `created_at`, `expires_at` (+5 minutes, a check), `tries`, `consumed_at`. Purged after a day
  by the same housekeeping.
- `sessions.second_step_at` (nullable); `organizations.require_two_step boolean not null default
false`.
- **Row level security and tenants.** `people` has no `org_id`; the new tables have none either, by
  the same reasoning, and the runtime role cannot read them at all. Every read and write goes through
  `SECURITY DEFINER` functions that take the person id from the first step's result or the session,
  **never from a request body** (hard rule 2). The one organization-level fact (`require_two_step`)
  has the ordinary RLS of `organizations`, and the function that sets it checks that the caller is the
  account's owner of **that** organization.
- **Same-tenant parent check.** A ticket's `org_id` must be an organization in which the ticket's
  person has a user (a composite foreign key to `users (person_id, org_id)`).
- **Two-tenant tests:** a person with users in two organizations has one second step; a person of
  organization A never reads, confirms, disables or resets that of a person of B; a requirement set
  by A's owner does not touch B's members.

## 4. Hard rules

- **Rule 1:** no money.
- **Rule 2 (tenant scope):** §3. **Rule 3:** every change of state has its event in the same
  transaction; events are append-only and carry no secret and no code.
- **Rule 6:** `second_step_at` is a stored fact of a passed step, not a claim of identity.
- **Rule 8:** this text first; no merge before the maintainer accepts it.
- **Rule 16:** secrets only through the sealing key; the key is read from the environment and rotates
  by ADR-040's steps; nothing assumes one organization.

## 5. Acceptance tests (two people, two organizations, a person in both)

1. A person with it on: the first step answers `second_step: "required"` and **no cookie is set**;
   the right code makes the session; a right code with another person's ticket does not.
2. The same for each first step: link, six-digit code, Google, GitHub (the OAuth callback redirects
   with the ticket in the fragment and sets no cookie).
3. A ticket works once: two concurrent right calls make exactly one session; the second answers
   `invalid_second_step`.
4. A wrong code, an expired ticket, a used ticket, a ticket of a person who turned it off: the same
   status, body and headers.
5. Five wrong codes in 15 minutes from any number of tickets: the sixth, with the right code, is `429`.
6. A time step accepted once is refused again, also across two parallel instances.
7. Recovery: a right code ends a ticket, is refused the second time, a mail is sent, and the second
   step stays on; a new set voids the old; five wrong recovery codes in an hour: `429`.
8. A pending secret expires after 15 minutes; a confirm with a wrong code does not turn it on.
9. Turning it off needs a right code, revokes every other session of the person and is refused when
   the account requires it.
10. A requirement: a member with no second step reaches only `setup` and `confirm`, and gets a session
    only after confirming; a member of another account is not asked.
11. An operator reset revokes every session of the person and sends the mail; no route reaches it.
12. A locked account gets `403` at the first step and no ticket.
13. `GET /v1/session` shows `second_step` true or false; a client switch keeps it.
14. No code, ticket, secret or recovery code is in a log line, an event, an error body or an
    error-report breadcrumb.
15. The new functions are in the auth-role sweep, and no other role can execute them; the runtime
    role has no grant on the three tables.
16. A real browser (Chromium): the setup page draws the QR from the address without a network call to
    any other host, and the code step works with the on-screen keyboard.
17. The owner's page still works with its own secret and cookie (its tests are unchanged).

## 6. Open questions for the maintainer

1. **Lost phone, no recovery code:** which checks does a person make before an operator reset (§2.5)?
   Until this is decided, the answer is that there is none, which is also a way for a customer to lose
   their account.
2. **May an account owner require it** (§2.7)? It is included because the maintainer named it, but
   it lets an owner lock a member out who has no phone at hand; the member is helped by the operator
   reset only.
3. **Is Google or GitHub sign-in asked a second step** (§2.2)? The text says yes, since the account of
   a provider is a mailbox in this respect.

## 7. Plan

1. This text, read by C14 (attack) and C9 (words); accepted by the maintainer.
2. **C1:** the migration and the functions (§3), with the two-tenant tests, on a branch.
3. **C2:** the routes and limits (§2.3 to §2.8), the move of the pure TOTP functions, the shared tests.
4. **C3:** the contract, `planned`. **C5** with **C12:** the screens. **C10:** the journey as `it.todo`,
   then live.
5. Deploy order: database, then API, then web; the requirement flag stays off in every account until
   the screens are live.

## 8. Rejected

- **A code by SMS or e-mail as the second step:** the mailbox is the first step; a phone number adds a
  new thing to hold and to lose.
- **A hardware key or a passkey now:** a better step, with its own enrolment and recovery questions;
  it can be added next to this one later as another kind of second step.
- **A QR drawn by an outside service:** the address contains the secret.
- **Storing the secret hashed:** a code is computed from the secret, so it has to be readable; it is
  sealed instead (§3). A leak of the database **and** the sealing key gives the second steps away,
  stated.
- **A per-ticket count only:** a new first step would give five new tries.
- **A recovery by mailed link:** it makes the mailbox enough again.
- **A half session that may only set up or confirm:** every route would have to know about it; the
  ticket is not a credential for anything else.
- **Asking again for single actions (keys, kill switch):** a possible later step, which needs
  `second_step_at` (§2.8) and its own text.
