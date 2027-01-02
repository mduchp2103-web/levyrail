# ADR-005 — Accounts, sessions, self-service API keys, the Free tier and the public receipt

- Status: **Accepted** (Brief 34 B0, founder approval of 29/11/2026)
- Date: 2026-11-29
- Ticket: LEV-006 (sign-up, session, keys), LEV-008 (quota, rate limits, Turnstile, account
  lock), LEV-005 (public receipt, dashboard sign-in) · F-IDs: F05, F06
- Replaces: `docs/lev-005/spec.md` §3.3 (seeded password accounts) — superseded by §2.1–§2.3
  below; founder question 1 of that spec is answered "magic link" (Brief 34)
- Amends: ADR-001 §2 (a person behind `users`), ADR-001 §10 (sessions act as a human
  principal), ADR-002 (session and CSRF details), `docs/lev-005/spec.md` §1.4 (new variables),
  §3.2 (public receipt gates for generic actions)
- Uses: ADR-008 §2.5 (the org kill switch is the account lock), ADR-007 §2.8 (`evidence_level`)
- Amended by: **ADR-005a** (the sign-in functions run as the database role `levyrail_auth`, on
  their own pool) and by **§7** below (30/11/2026: what the first implementation slices fixed).
  Where §2 and §7 differ, §7 is right.
- Amended by **ADR-005b** (25/12/2026): §2.1 (the e-mail also carries a six-digit code and a second
  route verifies it) and §2.5 (five tries per code, ten wrong codes a day per address, and the
  per-IP bucket shared with the link's route). The text of those sections is
  unchanged: read ADR-005b §2.1 to §2.3 with them.
- Public shapes (paths, fields, problem codes) are proposals for C3 (LEV-014,
  `docs/api-spec-v1.md`); C3 may rename before the 7–8 Dec freeze, the rules below may not
  change without amending this ADR.

## 1. Context

The beta opens to everyone on 22–24 December with self sign-up (docs/BETA_SCOPE.md §1). A
stranger must go from an e-mail address to a working API key and a first proposed action in
under ten minutes, without a password and without the founder doing anything by hand. At the
same time a free, open sign-up attracts abuse: scripted sign-ups, key farming, request floods,
and attempts to read another tenant's data. Today there is no sign-in at all: `users` rows and
human API keys are created by scripts, and the dashboard spec (LEV-005 §3.3) assumed seeded
password accounts.

## 2. Decision

### 2.1 Sign-up and sign-in by magic link

One flow for both: entering an unknown address creates the account on first verification.

**Request** — `POST /v1/auth/magic-link` `{ email, turnstile_token }`, no credential.

1. Turnstile is checked on the server first (§2.6). Failure → `400 turnstile_failed`.
2. Per-IP limit (§2.5) → `429 rate_limited` when exceeded.
3. The address is normalised: trimmed, lower-cased, at most 254 characters, one `@`, no
   whitespace. Sub-addresses (`+tag`) are **not** stripped. Invalid → `400 validation_failed`.
4. Per-address limit (§2.5). When it is exceeded **nothing is sent, and the answer is the same
   `202` as a success**: the limit must not reveal that someone asked for this address.
5. Otherwise a token is created and the e-mail is sent through the `EmailSender` port (§2.7).
6. The answer is always `202 { "status": "sent" }` with the same body and headers whether the
   address is known, unknown, throttled per address, or the provider failed. The e-mail text is
   the same for a new and a known address.

**Token**

- 32 random bytes (CSPRNG), base64url. Only `SHA-256(token)` is stored (`magic_link_tokens`),
  with the normalised address, `created_at`, `expires_at` = +15 minutes, `consumed_at`, and the
  HMAC of the requesting IP (§2.8).
- The link is `<LEVYRAIL_APP_ORIGIN>/auth/callback#token=<token>`. The token is in the
  **fragment**, so it never reaches a server log, a proxy or a `Referer`; the page posts it.
  A mail scanner that follows the link with `GET` cannot consume it.
- A new request for the same address does not invalidate earlier live tokens (each is single
  use and short), but at most 3 tokens per address can be live (the per-address limit).

**Verify** — `POST /v1/auth/magic-link/verify` `{ token }`, no credential, per-IP limit.

- One statement consumes the token: `UPDATE … SET consumed_at = now() WHERE token_hash = $1 AND
consumed_at IS NULL AND expires_at > now() RETURNING …`. Unknown, expired, already used, or
  malformed → the same `400 invalid_token`. **A token works once**, also under concurrent
  verifies (exactly one `UPDATE` returns a row).
- If no person has this address: provision the account (§2.2) in the **same transaction**.
- Then a session is created (§2.3) and its cookies set; the answer is `200 { user, org,
csrf_token, expires_at }`.
- A person whose account is locked (§2.4) gets `403 account_locked` and no session.

### 2.2 First sign-in creates the account and a sample workspace

New table `people` (`id`, `email` normalised and unique, `created_at`, `last_sign_in_at`,
`deleted_at`): the human being behind one or more `users` rows. `users` gains `person_id`
(nullable for rows from before this ADR). Tenant scope still comes from `users.org_id`
(ADR-001 §2); a person is never a tenant.

Provisioning is one `SECURITY DEFINER` database function, `provision_account(email)`, run in the
verify transaction. It creates, and commits all together or nothing:

| Row                                    | Value                                                                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `people`                               | the address                                                                                                                                      |
| account org (`organizations`, parent)  | name "`<local part>`'s account"                                                                                                                  |
| client org (child of the account org)  | name "Sample workspace" — **every** tenant row (`actions`, keys, budget, policy) is on this org, as ADR-001 §2 requires                          |
| `users` in the client org              | `person_id`, display name = local part of the address; this user is the approver, policy writer and kill-switch actor                            |
| `budgets` in the client org            | `USD`, `month`, limit `LEVYRAIL_FREE_BUDGET_MICROS` (default `5000000` = 5 USD). A counter for the customer's own spend; Levyrail holds no money |
| `policies` version 1 in the client org | `{ "schema": "levyrail.policy.v1", "default": "REQUIRE_APPROVAL", "rules": [] }`, created by that user (ADR-008 §2.1)                            |
| `action_agents` in the client org      | `sample-agent`, the agent of the sample workflow                                                                                                 |

- **The sample workflow is delegated** and needs no further row: the onboarding page gives a
  ready script (curl and Python) that, with an agent key of `sample-agent`, proposes an
  `http.request` action, waits for the approval in the dashboard, requests the execution token,
  performs the call itself and reports the result (ADR-007). No managed workflow, no site and
  no credential are created for a customer.
- No API key is created automatically: the key is shown once, so the user creates it on the
  onboarding page (§2.9) and sees it there.
- In the beta a person has exactly one `users` row (one client org). Several orgs per person,
  invitations and memberships are after the beta (LEV-006 later); nothing in the schema
  prevents them.
- Sign-up throttle: at most `LEVYRAIL_SIGNUPS_PER_IP_DAY` (default 5) new accounts per client
  (the keyed hash of the §7 subject, §13 item 4) per UTC day, counted inside `provision_account`; over it → `429 rate_limited` and the token is
  **not** consumed (the transaction rolls back).

### 2.3 Session

- **Cookie** `__Host-levyrail_session`: `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`, no
  `Domain` (the `__Host-` prefix makes the browser enforce these). Value:
  `<session id>.<32 random bytes, base64url>.<HMAC-SHA256(LEVYRAIL_SESSION_SECRET, id.secret)>`.
  The signature is checked before any database read (a forged cookie costs nothing); then the
  row is read by id and `SHA-256(secret)` is compared in constant time.
- **Server row** `sessions` (`id`, `org_id`, `user_id`, `person_id`, `secret_hash`,
  `created_at`, `expires_at` = +8 hours absolute, `revoked_at`, IP HMAC). No sliding renewal in
  the beta. Every request reads the row: a revoked or expired session is refused at once.
- **CSRF: signed double submit.** A second cookie `__Host-levyrail_csrf` (not `HttpOnly`,
  `Secure`, `SameSite=Strict`) holds `HMAC(LEVYRAIL_SESSION_SECRET, "csrf:" || session id)`,
  also returned as `csrf_token`. **Every request with a session cookie and a method other than
  `GET`/`HEAD`** must send header `X-CSRF-Token` equal to that value for **this** session
  (constant-time). Missing or wrong → `403 csrf_failed`, before the route runs. The value is
  bound to the session, so a cookie planted by another origin does not match.
- **What a session is.** A human principal of its user's org: the same as a human API key of
  that user with the scopes `actions:read`, `receipts:read`, `approvals:decide`,
  `policies:write`, `kill_switch:write`, plus the session-only routes of §2.9. The approval
  actor is the session's user (F06). Tenant scope is the user's org, never a body or query
  field (hard rule 2).
- **One credential per request.** A request with both a session cookie and an
  `Authorization` header → `400 ambiguous_credentials`. Routes for agents accept keys only.
- `GET /v1/session` → `{ user: { id, display_name, email }, org: { id, name }, expires_at,
locked }`. `DELETE /v1/session` (CSRF) sets `revoked_at` and clears both cookies; it answers
  `204` even for an already ended session.
- The browser never holds an API key for its own calls: the dashboard uses the session only.

### 2.4 Account lock = the org kill switch of ADR-008, set by the operator

- **Locking** is an operator command (database operator role, no public route):
  `lock_account(account_org_id, reason)` writes one ADR-008 `kill_switches` row with scope
  `org`, `state = on`, `actor_kind = operator` for **every** client org of the account, in one
  transaction. All ADR-008 effects follow at once: proposals and token requests refused, live
  tokens revoked, managed dispatch stopped.
- **On top of ADR-008**, an org is **locked** while its latest org-scope switch row is `on` with
  `actor_kind = operator`. For a locked org, authentication itself fails: every API key of the
  org (agent and human) and every session → `403 account_locked`; magic-link verify gives no
  session. The check reads the database on every request (no cache), so it takes effect on the
  next request after the commit. A switch the customer turned on themselves (`actor_kind =
user`) is **not** a lock: their keys keep reading and they can turn it off.
- **A user cannot lift a lock.** `set_kill_switch` must refuse `state = off` from a user when the
  latest org row was written by the operator (proposal to C1 by issue: ADR-008 owns the
  function). Only `unlock_account` (operator) writes the `off` row.
- Result reports under a lock: ADR-008 keeps the result route open so costs are not lost, but a
  locked org's keys cannot authenticate. A delegated action with a live token when the lock
  lands therefore ends `UNKNOWN` (`token_revoked`), as ADR-008 says, and is settled by the
  operator after unlock. We accept this: a lock is for abuse, and rule 5 is kept.

### 2.5 Rate limits, stored in the database

- **Fixed windows in PostgreSQL** so the limit survives restarts and holds across replicas:
  table `rate_limit_buckets` (`bucket` text, `window_start` timestamptz, `count` integer,
  primary key `(bucket, window_start)`), written only by `rate_limit_hit(bucket, window_s,
limit)` (`SECURITY DEFINER`; one `INSERT … ON CONFLICT DO UPDATE SET count = count + 1 …
RETURNING count`), which returns `allowed`, `limit`, `remaining`, `reset_at`. The runtime role
  has no other access. Rows older than one day are deleted by the worker's housekeeping.
- Buckets carry no address in clear: `ip:<HMAC(LEVYRAIL_IP_HASH_KEY, ip)>`, `key:<api key id>`,
  `email:<HMAC(…, normalised address)>`, `session:<session id>`.
- **Order on every request:** per-IP limit → authentication → account lock → per-key (or
  per-session) limit → scope → route. So an unauthenticated flood never reaches a key lookup,
  and a refusal happens before any work (no action, hold or token is written).

| Bucket                    | Default (environment variable, per minute unless stated) |
| ------------------------- | -------------------------------------------------------- |
| per IP, every `/v1` route | `LEVYRAIL_RL_IP_PER_MIN` = 120                           |
| per API key or session    | `LEVYRAIL_RL_KEY_PER_MIN` = 60                           |
| magic-link request per IP | `LEVYRAIL_RL_MAGIC_IP_PER_HOUR` = 10 (per hour)          |
| magic-link per address    | 3 per hour and 10 per day (silent, §2.1 step 4)          |
| magic-link verify per IP  | `LEVYRAIL_RL_VERIFY_IP_PER_HOUR` = 30 (per hour)         |
| public receipt per IP     | `LEVYRAIL_RL_PUBLIC_IP_PER_MIN` = 60                     |

- **Answer:** `429 rate_limited` (`retryable: true`) with `Retry-After` (seconds) and, on every
  limited route, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (seconds to reset)
  for the narrowest bucket that applied.
- **Client IP.** `LEVYRAIL_TRUSTED_PROXY_HOPS` (integer, default 0) says how many proxies in
  front of the API append to `X-Forwarded-For`; the client IP is the entry that many hops from
  the right. With 0 the socket address is used and the header is ignored. A spoofed header
  therefore only adds entries on the left, which are never read. Render's value is checked on
  staging (ADR-003 checks) and written in `render.yaml`.
- If the rate-limit write fails (database error), the request fails with `503
service_unavailable`: **fail closed**, never "allow because the counter is down".

### 2.6 Cloudflare Turnstile

- Checked **on the server** for the magic-link request (which is also the sign-up): `POST
https://challenges.cloudflare.com/turnstile/v0/siteverify` with `LEVYRAIL_TURNSTILE_SECRET`,
  the token and the client IP, 3 s timeout. Accepted only when `success` is true, `hostname`
  equals the host of `LEVYRAIL_APP_ORIGIN` and `action` is `magic_link`. Anything else —
  failure, timeout, network error, unexpected body — → `400 turnstile_failed` (fail closed).
  Turnstile tokens are single use on Cloudflare's side; the call is a read for us and is not
  retried.
- Behind a port `HumanCheck`; tests use a fake. With `LEVYRAIL_ENV=production` the API refuses
  to start without `LEVYRAIL_TURNSTILE_SECRET`, or with the fake selected (`LEVYRAIL_HUMAN_CHECK
= fake` joins the development-only list of LEV-005 §1.4).

### 2.7 E-mail

- Port `EmailSender.send({ to, subject, text, html })`. Implementations: `fake` (in memory, for
  tests: the test reads the link from it), `console` (development only: prints the message;
  **refused in production** like the other development variables), and the provider the founder
  chooses (Brief 34 B7; until then staging uses `fake` and no e-mail leaves the system).
- The token row is committed **before** the send. A send that fails or times out is logged
  (without the link) and **not retried automatically** (rule 5 applies to any external call
  with an unknown outcome); the user asks again. The answer stays `202`.
- Messages contain the link and nothing about the account. No marketing mail.

### 2.8 Minimal data, retention 90 days

- Stored about a person: the e-mail address, sign-in times, and HMACs of IPs (never the IP in
  clear). No name, no password, no phone. `LEVYRAIL_IP_HASH_KEY` is a server secret.
- Retention: magic-link tokens deleted 24 h after expiry; rate-limit buckets after 1 day;
  sessions and `auth_events` (account creation, sign-in, sign-out, key create/revoke, lock/unlock,
  receipt publish/withdraw, client add and switch (§12), operator link (below): append-only) deleted
  **90 days** after they end, by the worker's housekeeping through an operator-defined function (the
  only delete path). Action events, approvals and receipts follow the ledger rules, not this.
- `user_linked` (amendment of 17 Dec 2026, requested by C1 in #1533 for #1523, before its migration,
  rule 8): an operator linked a person to an existing client org with the owner-only script
  `link-person` (no sign-up, no sample workspace). It is written in the same transaction that
  creates the person and the user. It names the new user (`user_id` is required, as for a sign-in)
  of the same org. Only the owner connection writes it (the `link-person` script); no runtime role
  or function does. It is append-only and deleted after 90 days like the other kinds.
- Two more short-lived tables (C1's proposal on #278, 10 Dec 2026), deleted by the same housekeeping
  function (`auth_housekeeping()`, as 0098 does for `oauth_flows`):
  - `chat_link_codes` (the HMAC of a link code): every row **24 h after expiry**, used or not.
  - `email_checks` (the address being confirmed and a token hash): rows that were **never used**
    (`used_at IS NULL`), 24 h after expiry. A **used** row is not short-lived: it is the lasting
    proof that the address was confirmed, which `set_notification_settings` (0075) requires for
    every saved e-mail destination on each save. It stays until the erasure of the account (or
    until a later ADR moves that proof elsewhere, e.g. onto `notification_destinations`).
    Before this change only the erasure of an account deleted either table.
- Deletion on request (LEV-010) is an operator script: it sets `people.deleted_at`, replaces the
  address with a tombstone, revokes keys and sessions, and locks the account; ledger rows keep
  only the opaque user id.

### 2.9 Self-service API keys (session only)

| Route                           | Does                                                                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/api-keys`              | Keys of the session's org: `id`, `prefix`, `kind` (`agent` \| `human`), agent name or user, `scopes`, `created_at`, `revoked_at`. Never a secret or hash. |
| `POST /v1/api-keys`             | `{ kind: "agent", agent_name }` or `{ kind: "human" }`; `201` with `key` **shown once**. The agent is found or created by name in the org.                |
| `POST /v1/api-keys/{id}/revoke` | `revoke_api_key` (existing). `200`; already revoked → `200` with the same body. Another org's id → generic `404`.                                         |

- Only a **session** may call these (a key never mints or revokes keys): a Bearer key →
  `403 session_required`. All three need CSRF.
- Scopes are fixed by kind, not chosen: agent → `actions:write`, `actions:read`,
  `receipts:read`; human → `actions:read`, `receipts:read`, `approvals:decide`,
  `policies:write`, `kill_switch:write`. A human key belongs to the session's user.
- Prefix `lr_live_` when `LEVYRAIL_ENV=production`, `lr_test_` elsewhere.
- At most `LEVYRAIL_FREE_MAX_KEYS` (default 10) unrevoked keys per org → `409 key_limit_reached`.
- **No `Idempotency-Key`** on key creation: the stored replay would hold the secret. A retried
  create makes a second key, which the user can revoke.
- **Revocation is immediate:** `verifyApiKey` reads `revoked_at` on every request (no cache),
  so the next request with that key is `401`.
- Every create and revoke writes an `auth_events` row with the user (the actor) in the same
  transaction (rule 3).

### 2.10 Daily action quota (Free)

- A Free org may create at most `LEVYRAIL_FREE_DAILY_ACTIONS` actions per UTC day (default 100,
  which is also the launch value of 25/12; B6 had planned a lower first week and it was not kept). The unit is **an action created** (a row in `actions`):
  an idempotent replay or a refused body costs nothing; an action decided `DENY` (ADR-008) is
  created, so it counts.
- Enforced **in the propose transaction, as its first write**, by `take_action_quota(org_id,
day, limit)` on table `org_daily_usage` (`org_id`, `day`, `actions`, primary key
  `(org_id, day)`; RLS; `UPDATE … SET actions = actions + 1 WHERE actions < limit`). No row
  updated → the transaction rolls back and the answer is `429 quota_exceeded` (`retryable:
true`, `Retry-After` = seconds to the next UTC midnight). Nothing else is written: no action,
  no hold. Concurrent proposals at the limit cannot pass it (row lock). The call is added to
  the propose route by C1 (C1's file); the function and table come by `need-migration`.
- `GET /v1/usage` (any key with `actions:read`, or a session) →
  `{ plan: "free", day, actions: { limit, used, remaining, resets_at } }`. Numbers here are
  counts, not money.

### 2.11 Public receipt

The gates of LEV-005 §3.2 and `docs/lev-002/api-spec.md` §4.3 stay, extended to generic
actions:

- **Selection:** `POST /v1/actions/{id}/publication` `{ public: true | false }`, **session
  only** (a user of the action's org; CSRF). Each change is an append-only row of
  `receipt_publications` (`org_id`, `action_id`, `public_id` (128 random bits, base64url) for
  `true`, `actor_user_id`, `occurred_at`). Publishing again after a withdrawal mints a **new**
  `public_id`; the old one stays 404 for ever.
- **Eligible only when all hold, checked at selection and again at every public read:** the
  action's execution is `SUCCEEDED`; `evidence_level = verified` (ADR-007 §2.8) — so
  `self_reported` and `observed` are never public; every evidence row the `VERIFIED` event rests
  on passed with `address_class = public`. **`dev_allowed` evidence is never public** and never
  makes a receipt eligible. (Clarification 10/12, C2, agreed with C1 for `receipt_publications`:
  among verification evidence (`verification_results`) only `public_url` and `http_check` rows
  carry an `address_class`; `rest_readback` and `connector_read` rows have none. Read as written, no WordPress action could ever be public.
  The rule is: every row **that has** an `address_class` has `public`, **at least one** such row
  exists, and **every** row the event rests on is `pass`. An action verified only by
  `connector_read` evidence is `not_publishable` until a later ADR says otherwise: its public
  projection would have no host and no check to show. Rows without an `address_class` are never
  projected, except the passing `rest_readback` row of a `cms.publish_post` receipt (api-spec
  §6.6.1); a `connector_read` row never is. For `cms_post`, api-spec §4.3 point 3 still applies
  on top: both `rest_readback` and `public_url` pass.) A selection of an ineligible action → `409 not_publishable`.
- **A locked account publishes nothing (26/12/2026, C-1 of round 3, decided by the maintainer):** one more
  condition of the list above, **the action's org is not locked** (§2.4). It is checked at every public
  read, like the others: while a lock stands, the public page and the evidence pack answer the same generic
  `404`; on unlock they come back under the **same** `public_id`, and no row is written (the selection
  rows of `receipt_publications` are not touched by a lock). A locked org's sessions are already refused
  at sign-in, so the selection route needs no change.
- `GET /public/receipts/{public_id}`: no credential, per-IP limit, `Cache-Control: no-store`.
  Read through one `SECURITY DEFINER` function that returns the action only when the latest
  publication row is `true` with this `public_id` and the gates still hold. **Unknown id,
  withdrawn, never selected, ineligible, dev-allowed, other tenant: the same generic `404`**,
  same body, no timing branch on the id format beyond a length check.
- **Projection by copying an allowlist** (never by deleting fields): for `cms_post` actions the
  table of api-spec §4.3; for `generic` actions `schema` (`levyrail.public_receipt.v1`),
  `action_id`, `type`, `snapshot.hash`, the public `host` of the target, and for each passing
  public check its `check`, `result` and `checked_at`. Never: tenant, user, agent or key ids,
  payload, cost, policy, request headers, credentials. C3 writes the exact schema.

### 2.12 Which credential each route takes (for C3, issue #173 point 6)

| Routes                                                             | Credential                  |
| ------------------------------------------------------------------ | --------------------------- |
| magic-link request and verify                                      | none (Turnstile on request) |
| `GET`/`DELETE /v1/session`, `/v1/api-keys/**`, `…/publication`     | session only                |
| `GET /v1/usage`                                                    | session or any key          |
| every existing and ADR-006/007/008 route that a human key may call | session or human key        |
| agent routes (propose, token, result)                              | agent key only              |
| `GET /public/receipts/{public_id}`, `GET /health`, `GET /ready`    | none                        |

### 2.13 New environment variables (amends LEV-005 §1.4)

`LEVYRAIL_APP_ORIGIN` (api; the dashboard origin), `LEVYRAIL_SESSION_SECRET` (api, secret,
already listed), `LEVYRAIL_IP_HASH_KEY` (api, secret, 32 bytes), `LEVYRAIL_TURNSTILE_SECRET`
(api, secret), `VITE_TURNSTILE_SITE_KEY` (web, public, read at build time; first written here as
`LEVYRAIL_TURNSTILE_SITE_KEY`, corrected 3/12 to the name the code reads), `LEVYRAIL_EMAIL_PROVIDER` and its
key (api, secret), `LEVYRAIL_TRUSTED_PROXY_HOPS`, the limits of §2.5, `LEVYRAIL_FREE_*` (§2.2,
§2.9, §2.10). In production the API refuses to start when a secret is missing or shorter than
32 bytes, or when `LEVYRAIL_EMAIL_PROVIDER=console|fake` or `LEVYRAIL_HUMAN_CHECK=fake`.

## 3. Rejected

- **Passwords** (LEV-005 §3.3 draft): one more secret to store, reset and protect; the beta has
  no reason to hold one.
- **Token in the link's query string, consumed by `GET`:** mail scanners consume it, and it
  lands in logs and `Referer`.
- **Stateless signed session (JWT) without a server row:** cannot be revoked at once, and a
  locked account would keep working until expiry.
- **Rate limits in process memory:** reset on every deploy and differ per replica.
- **Counting the quota in a middleware before the route:** a refused or replayed request would
  burn quota, and the count and the action would not commit together.
- **A separate "locked" flag on orgs:** a second stop mechanism next to ADR-008 with its own
  audit trail; the kill switch already stops every execution path and is append-only.
- **Letting a key create keys:** a leaked agent key could mint more keys and survive its own
  revocation.
- **Fail-open Turnstile or rate limit when the dependency is down:** an outage would open the
  sign-up to scripts.

## 4. Effect on the hard rules

| Rule           | Effect                                                                                                                                                                                                                                                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 (money)      | The sample budget is a bigint micro-unit string; quota and limits are counts, never money.                                                                                                                                                                                                                                                                                           |
| 2, 16 (tenant) | Scope from the session's user or the key; no body field names a tenant. New tenant tables (`sessions`, `org_daily_usage`, `receipt_publications`, `auth_events`) have RLS, same-org checks and two-tenant tests. Pre-tenant lookups (token, session, public id, rate limit) only through `SECURITY DEFINER` functions that return one row. Default deny: no session, no key → `401`. |
| 3 (events)     | Account provisioning, key create/revoke, lock/unlock, publication each commit with their `auth_events` or append-only row in one transaction.                                                                                                                                                                                                                                        |
| 4 (approval)   | A session approves the displayed snapshot hash exactly like a human key; CSRF protects the approve request.                                                                                                                                                                                                                                                                          |
| 5 (no resend)  | E-mail sends and Turnstile checks are never retried automatically.                                                                                                                                                                                                                                                                                                                   |
| 6 (verified)   | Only `evidence_level = verified` with public evidence can be public; self-reported never.                                                                                                                                                                                                                                                                                            |
| 8 (ADR first)  | This ADR before any code of LEV-006/LEV-008 and the public receipt.                                                                                                                                                                                                                                                                                                                  |
| 10 (secrets)   | Only hashes of tokens, session secrets and keys are stored; IPs only as HMACs; no secret in the bundle (bundle scan in LEV-005 §3.4).                                                                                                                                                                                                                                                |

## 5. Acceptance tests

Real PostgreSQL; every tenant test uses two accounts (two client orgs) and, where actions are
involved, two sites or two targets.

1. Magic link: unknown, known and throttled-per-address requests give byte-identical answers;
   the token works once (two concurrent verifies → exactly one session); expired → `400
invalid_token`; a reused token → `400 invalid_token`; the database holds only the hash.
2. First verify provisions exactly one account (people, two orgs, user, budget, policy v1
   `REQUIRE_APPROVAL`, `sample-agent`); a failure in any insert leaves nothing; a second
   sign-in provisions nothing; the per-IP sign-up limit rolls back without consuming the token.
3. Session: cookie flags (`HttpOnly`, `Secure`, `SameSite=Strict`, `__Host-`); a tampered
   signature, an expired or a revoked session → `401`; a write without or with another
   session's CSRF value → `403 csrf_failed`; cookie plus `Authorization` → `400`.
4. Tenant: a session or key of account A reads, approves, publishes, lists keys of and revokes
   keys of nothing in B (generic `404`); the usage of A does not count B's actions.
5. Keys: created key shown once and never again by any route; revoked → next request `401`; a
   key calling `/v1/api-keys` → `403 session_required`; the 11th key → `409`.
6. Quota: at the limit, N concurrent proposals create exactly `limit` actions and the rest get
   `429 quota_exceeded` with no hold and no action row; an idempotent replay does not count.
7. Rate limits: per IP and per key at the limit → `429` with `Retry-After` and the headers; the
   counters survive an API restart; two API instances share one counter; a spoofed
   `X-Forwarded-For` entry does not change the bucket.
8. Turnstile: missing, failing, timed out, wrong hostname or wrong action → `400
turnstile_failed` and no token row.
9. Lock: after `lock_account`, every key and session of the account → `403 account_locked` on
   the next request; proposals and tokens refused; a user cannot switch the lock off; another
   account is unaffected; a user-set org switch does not block reads.
10. Public receipt: unselected, withdrawn, `self_reported`, `observed`, `dev_allowed`-only,
    other tenant's selection attempt and unknown id → the same `404`; the projection contains
    only allowlisted fields (exact key set); a new publication after withdrawal has a new id.
11. Start-up: production with a missing secret or a development e-mail / human-check setting →
    exit non-zero before any connection.

## 6. Expected migration (by C1, from the `need-migration` issue)

`people`; `users.person_id`; `magic_link_tokens`; `sessions`; `auth_events` (append-only);
`rate_limit_buckets` and `rate_limit_hit`; `org_daily_usage` and `take_action_quota`;
`receipt_publications` and the public lookup function; `provision_account`; `lock_account` /
`unlock_account` (operator role only) and the `set_kill_switch` refusal of §2.4; the housekeeping
delete function of §2.8. Forward-only. The exact columns, RLS and tests are written in the issue.

## 7. Amendments of 30/11/2026

Recorded after the first slices of LEV-006/LEV-008 were written and reviewed (migrations 0027,
0029; PRs #266, #267, #275). Each item changes or sharpens a sentence of §2; none widens what a
caller may do.

1. **Sign-in database role (ADR-005a).** `create_magic_link` and the single sign-in function
   `sign_in_with_magic_link` (consume the token → provision when new → create the session, one
   transaction) are executable only by `levyrail_auth`. (`consume_magic_link`, the first form, lost
   that right in migration 0105: no route called it, and it stays for the owner only.) The API holds a second pool for the auth
   routes (`DATABASE_URL_AUTH`); outside development it refuses to start when that variable is
   missing or equal to `DATABASE_URL`. So §2.2's `provision_account(email)` and a separate
   "create session" call do not exist: no function takes a bare e-mail address from a runtime
   role. `resolve_session` and `revoke_session` stay with the tenant role.
2. **Per-address limit (§2.1 step 4, §2.5 table).** It is enforced **inside
   `create_magic_link`**, under a per-address lock (at most 3 live tokens, 3 per hour, 10 per
   24 hours), not as a `rate_limit_buckets` bucket. A busy address lock (SQLSTATE `55P03`)
   answers like a throttled address: the same `202`, nothing sent.
3. **Address normalisation (§2.1 step 3).** Unicode **NFC** is applied before trimming and
   lower-casing, so one address typed in composed and decomposed form is one person and one
   limit (review of #266). The length limit is **254 bytes of UTF-8**, as the database counts.
   Whitespace, control and invisible format characters anywhere refuse the address.
   **One plain address (round 3, F13-29, 26/12/2026).** The local part may not contain
   `< > ( ) [ ] \ , ; : "`, `=?` (an RFC 2047 encoded word), a leading, a trailing or a doubled dot, nor
   any of these in its NFKC form (`＜`, `＠`, `﹐`); no invisible code point (default-ignorable, such as a
   variation selector or the combining grapheme joiner) may be anywhere in the address; and the domain
   is dot-separated labels of letters, digits and inner hyphens, each at most 63 characters, **in the
   canonical form that IDNA gives** (`domainToUnicode(domainToASCII(d)) === d`: full-width or
   superscript forms and the `xn--` form of a name that has a Unicode form are refused). So an
   address that a mail provider could read as two (`a,b@x.com`), as a name with an address
   (`x<b@x.com>`), as a quoted name or as an encoded word is refused, and one mailbox is one string
   with one set of limits. Every other character of a real address stays: sub-addresses,
   apostrophes, underscores, the other characters of RFC 5322 `atext` and non-ASCII letters.
   **Effect on what exists:** a person already stored with a refused address can no longer ask for a
   link or a code (`400 validation_failed`; OAuth answers `email_not_verified`) once their session
   ends; such addresses are almost surely abuse, and a count of them is read before the deploy. The
   database check is looser and is not changed; the contract's `EmailIn`, `docs/api-spec-v1.md` §6.2,
   the OpenAPI text and the operator copy `normalizeAddress` of `packages/db/src/ops/link-person.ts`
   keep their wider check until a contract change and C1's copy are aligned (tracked in an issue).
4. **Request shape (§2.1).** `POST /v1/auth/magic-link` accepts only `Content-Type:
application/json`, at most 4 KiB read with a bound (also for a chunked body), with exactly
   `email` and `turnstile_token`, and no `Authorization` header. A cross-site form cannot send
   it. The e-mail is sent after the answer is decided and is not awaited, so the answer's timing
   does not depend on a send.
5. **Rate-limit buckets (§2.5).** Names are `<class>:<64-hex HMAC or uuid>`: `ip:` for `/v1`,
   `ip_public:` for `/public` (its own counter, `LEVYRAIL_RL_PUBLIC_IP_PER_MIN`, default 60),
   `key:<api key id>`, `session:<session id>`. The HMAC key is `LEVYRAIL_IP_HASH_KEY`, at least
   32 bytes, with the purpose in the input. One client is one IPv4 address or one **IPv6 /64**;
   an IPv4-mapped IPv6 address is its IPv4 address. Counting happens on the tenant pool, outside
   any transaction. `/health` and `/ready` are not counted.
6. **Rate-limit answers (§2.5).** `Retry-After` and `RateLimit-Reset` are whole seconds between
   **1 and the window length**, never 0. Fail closed has three cases, all `503
service_unavailable` with the route not run: the client address cannot be established (the
   `X-Forwarded-For` chain is shorter than `LEVYRAIL_TRUSTED_PROXY_HOPS`), the counter cannot be
   written, or it takes longer than its budget (2 s).
7. **Request budget (§2.13).** `LEVYRAIL_REQUEST_TIMEOUT_MS` (default 10 000) is both the time
   budget of a request and the `statement_timeout` / `lock_timeout` of the pool, so a request
   that ran out of time gives its connection back. `LEVYRAIL_DB_POOL_MAX` bounds the pool.
8. **Order.** §2.5's order is unchanged (per-IP limit → authentication → account lock → per-key
   or per-session limit → scope → route). In §2.1 steps 1 and 2 swap: the per-IP limit of the
   magic-link request (10 per hour) is counted **before** the human check, so a flood cannot make
   the API call Cloudflare once per request.
9. **Session routes (§2.3, §2.12), from the reviews of #303 and #313.**
   - The cookie's signature is HMAC-SHA256 over exactly `<session id>.<secret>`; the CSRF token
     is HMAC over `csrf:<session id>` with the same key. The inputs cannot collide (a uuid never
     starts with `csrf:`).
   - A request has one of three session states: no session cookie; a cookie that is not a live
     session (forged, unknown, expired, revoked, sent twice, person deleted); a live session. The
     second is always `401` with both cookies cleared, with one body for every reason, and is
     never treated as "no cookie" (it must not fall through to another credential).
   - `DELETE /v1/session` with a cookie that is not a live session answers `204` and clears the
     cookies **without** the CSRF token: there is nothing to protect, and a stale cookie must not
     lock a user in. With a live session the token is required (`403 csrf_failed`).
   - On a session-only route, an `Authorization` header alone is `403 session_required`; together
     with a session cookie it is `400 ambiguous_credentials`.
   - `GET /v1/session` answers `user.email` once the database exposes it to the tenant role
     (issue #321); until then the route is not wired in the running API.
10. **Human check input (§2.6).** `turnstile_token` missing or not a string is `400
validation_failed`; any string, the empty one and one over 2048 characters included, is
    judged by the human check: `400 turnstile_failed` (empty and oversized tokens are refused
    without a call to Cloudflare).
11. **One limit per answer (§2.5).** When a route applies a narrower limit than the per-IP one
    (the magic-link request's hourly limit), its answer states that bucket's `RateLimit-*` and
    `Retry-After`; the outer limiter does not overwrite them. A client the database has refused
    is refused from the process's memory until the window ends, without database work; a refusal
    given only because as many hits as the limit are already waiting to be counted asks to retry
    in one second and is not remembered.
12. **Start-up (§2.13).** Outside development the API refuses to start when `DATABASE_URL_AUTH`
    is missing or equals `DATABASE_URL`, when `LEVYRAIL_SESSION_SECRET` or `LEVYRAIL_IP_HASH_KEY`
    is shorter than 32 bytes or the two are equal, when `LEVYRAIL_APP_ORIGIN` is not an `https`
    origin, or when the e-mail sender is `console`. In production it also refuses the `fake`
    sender and the `fake` human check; staging may use both until a provider and Turnstile keys
    exist (B7). So production cannot start before a real e-mail provider is configured.
13. **Still open, owners named:** deletion of old `rate_limit_buckets`, tokens, sessions and
    `auth_events` rows (§2.8; C1, issue #191 point 12; needed before staging); the problem codes
    of §2 in the shared table (C1, issue #261); the public paths and names (C3, before the
    freeze).

## 8. Amendments of 30/11/2026, second set (founder answers in issue #278)

1. **E-mail sender `outbox` (§2.7), for the end-to-end test (issue #260; founder answer 6).**
   - `LEVYRAIL_EMAIL_PROVIDER=outbox`: the message is **not sent anywhere**. The API keeps it in
     the memory of the process: at most 100 messages, each for at most 15 minutes (the lifetime
     of the token), newest first. Nothing is written to the database, so the rule of §2.1 that
     only the token's hash is stored stays true; nothing is logged.
   - One route reads it: `GET /internal/e2e/outbox?to=<address>` with
     `Authorization: Bearer <LEVYRAIL_E2E_SECRET>`. It answers the newest message for that
     address (normalised as in §2.1): `200 { to, subject, text, created_at }`, or `404`. A missing
     or wrong secret is the same `404` as an unknown path (compared in constant time). The route
     is not part of API v1 and is not in the OpenAPI document. Reading does not consume the
     message or the token.
   - **Where it may run.** Only with `LEVYRAIL_ENV=development` or `staging`. The API refuses to
     start when: the provider is `outbox` and `LEVYRAIL_ENV=production`; the provider is `outbox`
     and `LEVYRAIL_E2E_SECRET` is missing, shorter than 32 bytes, or equal to
     `LEVYRAIL_SESSION_SECRET` or `LEVYRAIL_IP_HASH_KEY`; or `LEVYRAIL_E2E_SECRET` is **present at
     all** with `LEVYRAIL_ENV=production` (also when empty). The route is registered only when the
     provider is `outbox`.
   - The outbox lives in one process: the environment that runs the end-to-end test has **one**
     API instance.
   - **Tests required before the code merges** (rule 8): each start-up refusal above; production
     with the variable set to an empty string; the route absent (`404`) with any other provider;
     wrong, missing and right secret; another address's message is never returned; the 100
     message and 15 minute bounds; and, on real PostgreSQL, the whole path request → outbox →
     the link's token consumed once.
   - **Consequence for the deployment (C7, docs/lev-005/deploy-spec.md §4).** Today the staging
     stack runs with `LEVYRAIL_ENV=production`. The end-to-end test on staging needs the staging
     API to run with `LEVYRAIL_ENV=staging`; production keeps `production` and can never have an
     outbox.
2. **`fake` sender and `fake` human check (§2.6, §2.13, §7 item 12).** As §7 item 12 says: both
   are refused with `LEVYRAIL_ENV=production` and allowed in development and staging. The
   end-to-end test on staging uses the `fake` human check (a real Turnstile challenge cannot be
   solved by a test) together with the `outbox` sender, so no e-mail leaves the system and the
   per-IP limits of §2.5 still apply. `console` stays development only. The code of #346 is
   stricter than this (it refuses both outside development) and is brought in line in the PR
   that adds `outbox`.
3. **Sign-ups switch (§2.13; docs/lev-005/deploy-spec.md §9).** `LEVYRAIL_SIGNUPS_ENABLED`
   (`true` by default, `false`): with `false` the magic-link request answers `503
service_unavailable` (`Retry-After: 3600`), no e-mail provider, human check, origin or auth
   pool is needed, and sessions that exist keep working. Production runs with `false` until a
   real e-mail provider is configured (§7 item 12). `LEVYRAIL_TRUSTED_PROXY_HOPS` must be set
   explicitly outside development (`0` is accepted when written).
4. **Scopes of a self-service agent key (§2.9; founder answer 8).** Unchanged: `actions:write`,
   `actions:read`, `receipts:read`. `workflows:write` is **not** added: `POST /v1/workflows` is
   the managed WordPress run of the internal demo, not a customer route. A customer's first
   workflow is the delegated action of §2.2.
5. **Human keys (§2.9; founder answer 1 to C1).** `policies:write` and `kill_switch:write` are
   added to the database's scope list by C1; until that migration is on `main`,
   `POST /v1/api-keys` with `kind: "human"` answers `400 validation_failed`.
   **Done (LEV-006, #465):** migration 0036 is on `main`; `POST /v1/api-keys` with
   `{ kind: "human" }` answers `201` with a key of the session's own user (scopes `actions:read`,
   `receipts:read`, `approvals:decide`, `policies:write`, `kill_switch:write`), shown once, counted
   in `LEVYRAIL_FREE_MAX_KEYS`; a body with anything else is `400`. A session has the same five
   scopes (`SESSION_SCOPES` equals `HUMAN_KEY_SCOPES`, tested).
6. **The real e-mail provider is Resend (§2.7, §2.13; Brief 34 B7, founder answer of 2/12 in the
   C2 session).** `LEVYRAIL_EMAIL_PROVIDER=resend` selects it, in every environment. It needs
   `LEVYRAIL_RESEND_API_KEY` (api, secret: a Resend key with **sending access** only, limited to
   the sending domain) and `LEVYRAIL_EMAIL_FROM` (api, not secret: an address of the domain
   verified at Resend, `login@mail.<domain>` or `Name <login@mail.<domain>>`).
   - One `POST https://api.resend.com/emails` per message (`from`, `to`, `subject`, `text`; no
     `html`: the message is the link and two sentences). The address is fixed in the code; a
     redirect is refused, so the key goes to that host only.
   - Timeout 5 s. The send runs after the route has answered (§2.1), so this is not part of the
     request budget of §7 item 7: it bounds how long a stalled provider holds a socket. The
     provider's body is never read (it may repeat the recipient). **Never sent again**, whatever the
     answer (timeout, cut connection, `429`, `5xx`): §2.7 and hard rule 5. No idempotency key is
     sent, because nothing is ever resent.
   - A failure is an `EmailSendError` with fixed text and the HTTP status: never the key, the
     recipient, the link or the provider's body. The route logs its own fixed line (§2.7) and
     the answer stays `202`.
   - Tests inject `fetch`; no test and no CI run reaches the network. The first real message is
     sent on staging by the founder's own sign-in.
   - Order of work: the sender (this item), then start-up configuration and wiring (the API
     refuses to start with `resend` when the key or the address is missing or malformed), then
     `render.yaml`.
   - **Start-up (done with the wiring):** with sign-ups on and `resend`, the API refuses to start
     unless `LEVYRAIL_RESEND_API_KEY` is 16 to 256 visible ASCII characters without a space (it
     travels in a header) and differs from the session, IP hash, Turnstile and end-to-end
     secrets, and `LEVYRAIL_EMAIL_FROM` is one address of at most 200 characters,
     `login@mail.example.com` or `Name <login@mail.example.com>` (name: ASCII letters, digits,
     space, `.`, `_`, `-`, starting with a letter or digit, up to 63 characters; no label of the
     domain starts or ends with a hyphen, the last one is letters). The diagnostic names the
     variable, never the value. With sign-ups off neither is read.

## 9. Amendment of 3/12/2026: a session tag on answers (issue #340)

**Problem (C5, #340).** The session cookie is shared by every tab. Tab 1 shows tenant A; in tab 2
the person signs in as tenant B. Until tab 1 learns of it, its requests carry B's cookie: B's
data can be drawn under the heading "Client A", and a write is done as B. Nothing leaks on the
server (the browser holds B's cookie), and the CSRF token does not help: the dashboard reads the
CSRF cookie when it sends, so the token always fits the new session. The dashboard already asks
`GET /v1/session` again on focus and on a message from another tab (#319, #320); a window stays.

**Decision.** An additive change of the contract (allowed after the freeze, spec §1.9; C3
answered so in #340).

1. **Session tag.** `tag = base64url(HMAC-SHA256(LEVYRAIL_SESSION_SECRET, "tag:" + session id))`,
   43 characters. The same for the whole life of one session, different between two sessions,
   not the CSRF token (`"csrf:"`) and not reversible to the session id, the org or the user. It
   carries no tenant id, so a proxy log or a cache holds nothing a second time (C3's preference).
2. **On answers.** Every answer to a request whose session cookie named a **live** session
   (active, or locked: §2.4) carries `Levyrail-Session: <tag>`, whatever the status (`200`, `403`,
   `404`, `409`, `429`, …), on every route that takes a session. The answer of
   `POST /v1/auth/magic-link/verify` that sets the cookies carries the tag of the **new**
   session. Not on an answer to a request without a cookie, with an invalid cookie (`401`), or
   with an API key: a key is not shared between tabs. `DELETE /v1/session` carries the tag of the
   session it ended.
3. **Reads (dashboard, C5).** The dashboard remembers the tag of the session it is showing (from
   `GET /v1/session` or from verify). An answer with another tag, or with none where one is
   expected on a `2xx`, is dropped and the session is asked again.
4. **Writes.** A write (any method but `GET` and `HEAD`: a read is guarded by item 3, and the
   contract declares the header on writes only) **may** send `Levyrail-Expected-Session: <tag>`.
   When the header is present on a write authenticated by a session and it is not that session's tag (compared in
   constant time; a malformed value is a mismatch), the answer is `409 session_changed`
   (`retryable: false`), nothing is written, and the answer carries the tag of the session that
   was found. The check runs after the session is resolved and the lock answered, and before
   CSRF, the per-credential limit, the scope and the route. With an API key the header is
   ignored. The dashboard sends it on every request that is not `GET` or `HEAD`.
   - Hard rule 2 holds: the tenant still comes from the credential only. The header can make a
     request fail; it can never widen or redirect one.
   - It is optional so that the contract change is additive: a client that does not send it
     behaves as today. The dashboard is the client that needs it.
5. **Not a secret, not a credential.** The tag proves nothing; it is sent by the server to the
   holder of the cookie and compared. Responses with it are already `Cache-Control: no-store`.
6. **Order of work.** C3: spec §6.1, the response header on every operation with
   `x-levyrail-kind: session` (and on verify), the request header, problem code `session_changed`
   (`packages/contracts`). C2: the session layer (`apps/api/src/auth/**`), after the code exists
   in the contract. C5: the check in `apps/web/src/api.ts` with a two-tenant test.
7. **Acceptance tests (C2).** Two tenants, two sessions in one cookie jar: (a) every session
   route answers with the tag of the session that was used, also on a `403` and a `404`; (b) two
   sessions of the same user have different tags; a key-authenticated answer has none; (c) a
   write with A's tag while the cookie is B's → `409 session_changed`, no row written in A or B,
   the answer carries B's tag; (d) the same write with B's tag, or with no header, succeeds;
   (e) a locked org's session answers `403 account_locked` with its tag; (f) the tag is not the
   CSRF token and does not contain the session id.
8. **Same origin (C3's note, #705).** The API has no CORS configuration, and the dashboard is
   served from the same origin as the API (§6, `LEVYRAIL_APP_ORIGIN`), so the browser lets the
   page read `Levyrail-Session` and send `Levyrail-Expected-Session` as they are. If the
   dashboard ever moves to another origin, the API must then answer with
   `Access-Control-Expose-Headers: Levyrail-Session` and
   `Access-Control-Allow-Headers: Levyrail-Expected-Session`; that is a new ADR, not a patch.
9. **Rotating `LEVYRAIL_SESSION_SECRET`.** It changes every tag at once (and, as before, signs
   out every session whose cookie it signed). A dashboard that holds an old tag drops the
   answer (item 3) and asks `GET /v1/session` again; this is the intended behaviour, not a
   fault.

**Rejected.** Org and user ids in headers (#340's first form): tenant ids repeated in every
answer for no gain. An `Expected-Org` request header: two sessions of the same org (two people
on one machine, or the same person signing in again) would not be told apart. Binding the CSRF
token harder: the dashboard has to read it from the cookie after a reload, which is exactly the
value that changed.

## 10. Amendment of 7/12/2026: a trial agent key that expires after 24 hours

**Problem.** The install prompt (`docs/debut/install-spec.md` §3.1) puts an agent key into the
user-level configuration of an agent, which also copies it into chat history, clipboard history and
the model provider's logs. §2.9 gives keys no expiry, so the safety of that path depends on the
person remembering to revoke the key. Founder decision, 7/12/2026 (#278 7480920388, item 4): a
trial key that expires after 24 hours is **approved**; this ADR is the amendment the spec asked for
(install spec §7.2). Where §2.9 and this section differ, this section is right for trial keys only.

**Decision.**

1. **Request.** `POST /v1/api-keys` accepts an optional `trial: true` with `kind: "agent"`. With
   `kind: "human"`, or with `trial` present but not a boolean, the answer is `400 validation_failed`
   and no key is made. Without `trial`, or with `trial: false`, nothing changes from §2.9: no expiry.
2. **Lifetime.** A trial key's `expires_at` is `created_at + 24 hours`, set by the server from its
   own clock in the same transaction that inserts the key. The client chooses nothing about the
   time. `expires_at` never changes after the insert (the same rule as `revoked_at`, one function
   writes it: the create function). There is no "extend": a person who needs the key longer makes an
   ordinary agent key on purpose.
3. **Check.** `verifyApiKey` treats a key with `expires_at <= now()` exactly like a revoked key: the
   same `401`, the same body, on every request, no cache (§2.9 revocation rule). The comparison uses
   the database clock of the statement that reads the key, never the API process's clock. A key that
   expired is **not** revoked in the table; nothing sweeps it. `revoked_at` stays what the person did.
4. **Same powers.** A trial key has the scopes of an agent key (§2.9) and is in the same rate-limit
   bucket class (`key:<id>`, §2.5). It is not a sandbox key and says so nowhere else: the expiry is
   its only difference. A trial key can be revoked early like any key.
5. **The limit.** An expired key does **not** count toward `LEVYRAIL_FREE_MAX_KEYS`: the count is
   "unrevoked and not expired", so a person who presses the install button each day never reaches
   `409 key_limit_reached` through trial keys they no longer use.
6. **List.** `GET /v1/api-keys` returns `expires_at` (`null` for a key with none), and the dashboard
   shows "expires in …" or "expired". Never a secret or hash, as before.
7. **Audit.** The `auth_events` row written by create carries `trial: true` and `expires_at`, in the
   same transaction (hard rule 3). Expiry writes no event: no event is written by the clock.
8. **Tenant.** Nothing here reads a tenant from the request: the org still comes from the session
   (§2.9), and an expired key of one org changes nothing for another.

**Order of work.** C1 (migration, core): a nullable `api_keys.expires_at timestamptz` with
`CHECK (expires_at IS NULL OR expires_at > created_at)`, immutable after insert, the create function
taking the trial flag, `verify` treating `expires_at <= now()` as not found, and the key count
excluding expired keys. C3: the contract (`trial` on the request, `expires_at` on `ApiKey`, OpenAPI,
additive). C2: the route, the list, the dashboard text. C4 reviews every step as `core`.

**Acceptance tests (C2, with C1).** Two tenants, two sites: (a) a trial key works at 23 h 59 min
and answers `401` at 24 h 00 min on a controlled clock, with the body identical to a revoked key's;
(b) org B's keys and quota are unchanged while org A's trial key expires; (c) an ordinary key and a
human key have `expires_at = null` and never expire; (d) `trial: true` with `kind: "human"` or with a
non-boolean → `400`, no row, no `auth_events` row; (e) with the limit at N, N expired trial keys
leave room for a new key, and an unexpired one counts; (f) `expires_at` cannot be changed by any
function the runtime role can call; (g) the list shows `expires_at` and no secret.

**Rejected.** A client-chosen lifetime (a long one defeats the purpose and invites a bug of
units). A sweep job that revokes (a second writer of `revoked_at`, and a window in which the key
still works). Making every agent key expire (it breaks long-running n8n and cron setups). Founder decision of
7/12/2026 (#278, item 2): ordinary agent keys do **not** expire at the debut (the person revokes them);
a choice of 30 or 90 days may follow after the debut as its own amendment.

## 11. Amendment of 7/12/2026: a client-address check for staging (issue #871)

**Problem.** On staging (7/12/2026) both per-IP limits of §2.5 did not hold from one outside
address: the sign-up throttle of 3 a day let in 8 accounts, and 15 magic-link requests in a row
(limit 10 an hour) were all accepted. With `LEVYRAIL_TRUSTED_PROXY_HOPS=0` the limits count the
socket address, which behind Render is a proxy's. Whether that address is stable, and how many
entries `X-Forwarded-For` holds on the path through the web service and on the direct path, is
the founder's check W (`docs/lev-005/runbook-staging.md`). With hops at 0 the API neither reads nor
logs the header, so today the check needs a log edit on Render. Nothing in the code shows what
the limits would count.

**Decision.**

1. **One more internal route**, next to §8 item 1: `GET /internal/e2e/client-address` with
   `Authorization: Bearer <LEVYRAIL_E2E_SECRET>`. A missing or wrong secret is the same `404` as an
   unknown path (compared in constant time, as the outbox route). Not part of API v1, not in the
   OpenAPI document, `GET` only, `Cache-Control: no-store`.
2. **Where it may run.** Exactly where the outbox route runs (§8 item 1: `LEVYRAIL_ENV` development
   or staging, provider `outbox`), and only when the per-IP limit settings exist. No new start-up
   rule, no new variable.
3. **Answer** `200`:
   `{ hops, socket, forwarded_for_count, forwarded_for_tags, counted_tag }`.
   `hops` is `LEVYRAIL_TRUSTED_PROXY_HOPS` as the limits read it; `socket` is the peer address of
   the connection (the proxy's, or the caller's on a direct path); `forwarded_for_count` is the
   number of non-empty `X-Forwarded-For` entries; `forwarded_for_tags` is one tag per entry, in
   order; `counted_tag` is the tag of the address the limits count with `hops` (`null` when the
   chain is shorter than `hops`, the case in which the limits answer `503`).
4. **Tags.** A tag is the first 8 hex characters of an HMAC of the address under
   `LEVYRAIL_IP_HASH_KEY` with its own prefix, so it is not a limit bucket key and cannot be turned
   back into an address; equal tags mean equal addresses. An `X-Forwarded-For` entry is **never**
   returned in clear (it is whatever the caller sent). An entry that is not an address has a `null`
   tag; an IPv4-mapped IPv6 address has the tag of its IPv4 form (as `canonicalIp`).
5. **Use.** Send a few requests on each path and compare: one `socket` value or several; the
   `forwarded_for_count` of each path; whether `counted_tag` differs between two requests from the
   same machine. That decides `LEVYRAIL_TRUSTED_PROXY_HOPS`; then §2.8 and §2.9 of
   `docs/runbook/staging-verification.md` are run again.
6. **Tenant.** Nothing reads a tenant, a user or a key; no table is read or written.

**Acceptance tests (C2).** The answer has exactly the five fields; no `X-Forwarded-For` entry in
clear; with 0 hops the header is ignored and another socket address gives another `counted_tag`;
with N hops `counted_tag` is the tag of the entry N from the right and `null` when the chain is
shorter; a non-address entry and a mapped IPv6 entry; another key gives other tags; a wrong or
missing secret, any other method and a missing outbox are the unknown-path `404`; registered only
with the outbox and the limit settings; absent from the OpenAPI document. Two tenants: N/A (no
tenant data).

**Rejected.** A log line of the headers (it prints client addresses into logs, and needs a deploy
for every look). A public route (it would tell anyone the proxy layout). Returning the entries of
`X-Forwarded-For` (the caller's own text is not worth echoing; tags answer the only question).

## 12. Amendment of 9/12/2026: an agency chooses its client by switching the session (spec `docs/debut/f3b-f5-db-interfaces-spec.md` Part A)

**Problem.** A person has one `users` row, so one session org, so one client (§2.2: "In the beta a
person has exactly one `users` row"). An agency cannot yet have a second client in its account, and
no way exists to move between clients. The per-client report (F3b), the budget, approvals,
branding and the policy are all "the session's org" (§2.3); the missing piece is how a person
picks which client org the session is bound to. Part A of the spec (C3, `docs/debut/f3b-f5-db-interfaces-spec.md`,
merged in #1094, corrected in #1095) proposes the switch; this section decides it, before any code (hard rule 8). C1 and C3 sign off on #278.

**Decision.**

1. **A session stays bound to exactly one org.** The client is chosen by **replacing the session**
   with a new one bound to the chosen client org (same account, same person). Nothing in the API
   lets one session act in two orgs, and `app.org_id` is still set from the session row only (hard
   rule 2). `GET /v1/report` and every other session route are unchanged.
2. **Which clients a session may choose.** The orgs of `kind = 'seller'` whose parent is the parent
   of the session's org (same account) **and** where the session's person has a `users` row
   (`UNIQUE (person_id, org_id)`, 0027). Nothing else: not another account, not the account org,
   not a client where the person has no user. An API key never lists, adds or switches.
3. **`POST /v1/session/client { client_id }`** (session only, CSRF, closed body). One transaction
   in `levyrail_auth` (ADR-005a §8): the old session gets `revoked_at`; a new session row is
   inserted for the person's user in the chosen org; an `auth_events` row `session_client_switched`
   is appended (hard rule 3; the IP only as the HMAC of §2.5). Answer `200` as at verify: the body
   of `GET /v1/session` for the **new** session plus `csrf_token`, both cookies set, header
   `Levyrail-Session` with the **new** tag (§9). Switching to the session's own client is allowed
   and behaves the same (a new session).
4. **The new session does not live longer than the old one.** Its `expires_at` is the **old**
   session's `expires_at` (§2.3: +8 hours absolute, no sliding renewal). A switch is not a renewal
   and must not be a way to stay signed in for ever. The function returns that value.
5. **New secret, new tokens.** The new session has a new id and a new secret, so a new CSRF token
   (§2.3: `HMAC("csrf:" || session id)`) and a new tag (§9). The old cookie is `401` at once. Another
   tab sees a tag that is not its own on its next answer and asks `GET /v1/session` again (§9
   item 3); a write from it with `Levyrail-Expected-Session` is `409 session_changed` (§9 item 4). A connect
   flow started before the switch is bound to the old session, so its callback is refused
   (`oauth_connect_allowed`, 0083): that is right, and the dashboard (C5) must not offer the switch
   while a connect is in flight, or must say why the connect failed.
6. **Not visible is one answer.** Another account's client, a client of the same account where the
   person has no user, and an id that does not exist all give the generic `404 not_found` (api-spec
   §1.4), the same body apart from the per-request id. The function does **one** lookup of "allowed target", so
   there is no second query that only runs for an existing client (no timing branch). Never `403`:
   a `403` would say the client exists. A malformed id is `400 validation_failed` before the
   function (a uuid is not a secret).
7. **Lock (§2.4).** A switch is refused with `403 account_locked` when the current **or** the target
   org is locked (`org_locked()`); nothing is written. `lock_account()` locks every org of the
   account, so in practice both. Adding a client to a locked account is refused the same way.
8. **`GET /v1/clients`** (session only; **CSRF header required on this read**, as `/v1/report` and
   `/v1/api-keys`, because it lists tenants) answers `{ clients: [{ id, name, current }] }`, ordered
   by name then id. It is the only route that returns client ids to a session; `GET /v1/session` is
   unchanged.
9. **`POST /v1/clients { name }`** (session only, CSRF, closed body, `Idempotency-Key` required,
   scoped to the **account org** (the parent of the session's org) and the route, not to the session's
   current client: adding a client is an act of the account, so a retry sent after a switch is a
   replay, not a second org). It
   creates, in one `levyrail_auth` transaction, exactly what sign-up creates for a client org
   (§2.2): a child org of the account, a `users` row for the same person with `person_id` set (the
   function sets it, as `guard_users_person` requires), the budget, the default policy and the
   agent; and appends `client_added`. Answer `201 { id, name }`. It does **not** switch: the
   dashboard sends item 3 next. `name` follows the checks of `display_name` (api-spec §4.12a: 1–80
   characters, one line, NFC). A replay answers `200` with the same body as the `201` (api-spec §1.6) and adds no second org.
10. **Free limit.** At most `LEVYRAIL_FREE_MAX_CLIENTS` client orgs per account, **counting the
    sample workspace of §2.2**; default **3**; read once at start-up, an integer ≥ 1, anything else
    stops the start-up (fail closed, like `LEVYRAIL_FREE_MAX_KEYS`). One more is
    `409 client_limit_reached` and nothing is written. `add_client_org` counts the account's client
    orgs **under a lock on the account org** (`SELECT … FROM organizations WHERE id = <account>
FOR UPDATE`), in the same transaction that inserts the new org, so two concurrent adds with
    different `Idempotency-Key` values at cap − 1 cannot both succeed. The budget amount and currency come from the
    server configuration (`LEVYRAIL_FREE_BUDGET_MICROS`), never from the body. The other free limits
    stay **per client org** (§2.9, §2.10, the preview's 120 per hour): each client multiplies
    them, bounded by this cap of 3 (spec question A-Q2: option (a), accepted for the
    debut; a per-account count is a later ADR if abuse shows).
11. **Rate limits (§2.5).** Both routes take the per-session bucket and the per-IP bucket like any
    session route. In addition `POST /v1/session/client` and `POST /v1/clients` share one bucket
    `clients:<person id>` of `LEVYRAIL_RL_CLIENTS_PER_HOUR` = 30 per hour (each switch writes a
    session row and an event; the bucket bounds that churn). Over the limit: `429 rate_limited`;
    a failed rate-limit write is `503` (fail closed).
12. **Sign-in lands on the oldest user of the person** (`ORDER BY u.created_at, u.id LIMIT 1`, 0072):
    the first client. Kept; the dashboard offers the switch. The session of a new client is only
    created by the switch.
13. **Erasure.** `erase_account` erases every org where the person has a user, plus their children
    (0068). With this section that is every client of the account. Right while one person owns the
    account; the day a second person can share a client (invitations, after the beta) it would
    erase that client too, so that day needs its own ADR. v1 keeps today's rule.
14. **Branding** stays per client org (A-Q3: per org in v1; a fallback to the account org after
    the debut needs a SECURITY DEFINER read, because a child cannot see its parent).
15. **api-spec §1.4** gains one exception, in these words: "A session chooses its client only
    through `POST /v1/session/client`, among those its credential allows; no other route takes a
    tenant id." Reports, budget, approvals, branding and policy read "the session's client".
16. **Credentials of each route (§2.12):** `GET /v1/clients`, `POST /v1/clients`,
    `POST /v1/session/client`: session only. An agent key is `403 wrong_principal_kind`, a person's
    key `403 session_required`, as on the other session-only routes.
17. **New variables (amends §2.13):** `LEVYRAIL_FREE_MAX_CLIENTS` (default 3) and
    `LEVYRAIL_RL_CLIENTS_PER_HOUR` (default 30), both optional with a default, so a deploy needs no
    `render.yaml` change.

**Order of work.** C3: contracts, OpenAPI, api-spec text (§1.4, §4.12, §4.12a, §6.3, the three
routes, `client_limit_reached`), with the status `planned` until the routes are served (hard rule:
the flip rides with the route). C1: the migration (three SQL functions, two `auth_events.kind`
values, grants to `levyrail_auth`, ADR-005a §8) and the db wrappers. C2: the routes, the auth pool
use, the web client's `CSRF_READ` list and its drift test (`apps/web/test/csrf-read-drift.test.ts`
fails closed until `/v1/clients` is on it). C5: the client picker in the dashboard.

**Effect on the hard rules.** 2, 16: the tenant is still only the session row; the switch accepts a
client id from the body but only one the credential already allows, and answers one generic `404`
otherwise. 3: the revoke, the new session and the event commit together. 4–7: not touched.
10: no new secret. 16: two optional variables from the environment, no single-org assumption.

**Acceptance tests.** As spec Part A.6, in `levyrail_auth` and API form, plus:

1. Two accounts × two clients × two sites each, actions in the month; A's person has users in A1 and
   A2, a second person (owner-role fixture) in A1 only. `listSessionClients`: A's session lists A1
   and A2 and never B1 or B2; the second person lists A1 only.
2. Switch A1 → A2: `GET /v1/report` counts only A2's actions and its budget; back to A1 and the
   totals add up to both clients' receipts.
3. Switch to B1, to A2 by the second person, and to a random uuid: the same `404` body (apart from the
   per-request id); the session row count and the event count are unchanged.
4. After a switch the old cookie is `401`; the new session has another tag and another CSRF token;
   the old CSRF token is `403 csrf_failed` on the new session; **`expires_at` of the new session
   equals the old one's** (a switch made 7 hours into a session does not give 8 more).
5. A key (agent: `wrong_principal_kind`; person's: `session_required`) cannot list, add or switch.
6. Lock: switch from a locked org, to a locked org, and add on a locked account are `403
account_locked` and write nothing.
7. Add: creates exactly what sign-up creates for a client, with the configured budget; at the cap
   `409 client_limit_reached` and nothing written; an `Idempotency-Key` replay answers `200` and adds
   no second org, **also when the retry is sent after a switch to the new client**; 8 concurrent adds
   with different keys at cap − 1 give exactly one `201`, the rest `409 client_limit_reached`; a body
   field `budget`, `currency` or `org_id` is `400`.
8. `GET /v1/clients` without the CSRF header is `403 csrf_failed`; the web drift test fails if the
   client does not send it.
9. The rate-limit bucket `clients:<person id>` answers `429` after 30 and `503` when its write
   fails.
10. A client added in A is invisible to B (RLS and the allowed-target rule); `erase_account` of A's
    person erases A1 and A2 and nothing of B.

**Rejected.** A `client_id` query on `GET /v1/report` (spec A.3): it changes §1.4 for one route
only, covers the report but not approvals or the budget, and puts a tenant id in a query. A session
that acts in several orgs (a parent-org session): it breaks "one org per request" under RLS. A new
session with a fresh +8 hours on every switch: a way to keep a session alive for ever. A `403` for
a client that is not yours: it confirms the id exists. An account-wide total in v1: a second report
meaning that needs its own spec.

## 13. Amendment of 10/12/2026: through the web, every visitor was counted as one address (staging sign-in block)

**Problem (measured on staging, 10/12/2026).** `app.levyrail.com` is a Render static site whose
`/v1/*` and `/public/*` are rewrites to `levyrail-api.onrender.com`. `LEVYRAIL_TRUSTED_PROXY_HOPS=2`
was measured on the **direct** API host (staging, 7/12/2026, `render.yaml`; `X-Forwarded-For` =
[client, Render edge]) with the §11 check. A request through the web passes one more Render proxy (its answer carries two `rndr-id`),
so the entry that is second from the right is a Render proxy, not the visitor. Observed on
`GET /v1/auth/providers`: five direct calls counted 119, 118, 117, 116, 115 (one bucket, mine alone);
the same calls through the web counted 111, 110, 109, **107**, 106 (a bucket that was already used
and that another caller also drew from). A spoofed `X-Forwarded-For` prefix changed neither bucket
(a left entry is never counted, §2.5, as designed). Consequence: **every visitor of the app shares
the buckets that are keyed by address**: `ip` (120/min), `ip_public` (60/min, the `/public/*`
rewrite), `magic_ip` (10/h, shared by the e-mail
link request and the Google/GitHub start), `verify_ip` (30/h, opening a link) and
`LEVYRAIL_SIGNUPS_PER_IP_DAY` (5/day, a first sign-in is a sign-up). One person (or one smoke
script) can lock every other visitor out, and a fresh phone address is refused when it opens its first link (`verify_ip`, or the sign-up
limit, both already used up by other visitors).
No setting of `LEVYRAIL_TRUSTED_PROXY_HOPS` fixes both paths: 3 would be right for the web and let a
caller of the direct host choose the counted address (the case C3 pointed out for the MCP, #278
7582229982); 2 is right for the direct host and wrong for the web.

**Interim (staging only, no code).** The four limits above raised for one tester
(`LEVYRAIL_RL_MAGIC_IP_PER_HOUR`, `LEVYRAIL_RL_VERIFY_IP_PER_HOUR`, `LEVYRAIL_SIGNUPS_PER_IP_DAY`,
`LEVYRAIL_RL_IP_PER_MIN`), put back after the fix. Not a production setting: it moves the shared
bucket, it does not give anyone their own.

**Interim production exception (decided 25 to 26/12/2026, in force from the 28/12 deploy).** The three
limits above that count the shared address and the limit of `/public` (`LEVYRAIL_RL_PUBLIC_IP_PER_MIN`) are
set on `levyrail-api` only, to `LEVYRAIL_RL_MAGIC_IP_PER_HOUR=100`, `LEVYRAIL_RL_VERIFY_IP_PER_HOUR=300`,
`LEVYRAIL_RL_IP_PER_MIN=600` and `LEVYRAIL_RL_PUBLIC_IP_PER_MIN=300`, because the defaults would refuse real
visitors who all arrive as one address. It raises the price of an attack and does not give anyone their own
bucket, so it is not the fix. `LEVYRAIL_SIGNUPS_PER_IP_DAY` is deliberately not raised. It ends when
`LEVYRAIL_CLIENT_ADDRESS_SOURCE` (item 5) is set to the source the measurement chose and the four values go
back to their defaults; until the measurement is done and that is set, sign-ups stay closed (`existing` or
`false`).

**Decision.**

1. **A measurement before the fix, behind the secret of §8 item 1.** One diagnostic route,
   `GET /public/diag/client-address`, needs `Authorization: Bearer <LEVYRAIL_E2E_SECRET>` (the
   same secret, 32 bytes or more, different from the session secret and the IP hash key; a wrong or
   missing one is the same `404` as any unknown path) **and** `LEVYRAIL_CLIENT_ADDRESS_DIAG=true`.
   It is never registered in production: with the flag set and the environment production the API
   refuses to start, with a fixed message that names the variable (§8 item 1 rule). Unlike §11's
   `/internal` route it sits under `/public/*` only so that the web's existing rewrite reaches it
   without a Blueprint change; the rewrite forwards the `Authorization` header. It answers `hops`,
   the number of `X-Forwarded-For` entries, **one tag per entry**, for each of `True-Client-IP`,
   `CF-Connecting-IP` and `X-Real-IP` the tag of its value or `null`, and `counted_tag`. A tag is
   `keyedHash(ipHashKey, "ip", "e2e-client-address\n" + address)` cut to 8 characters, with the
   prefix of §11 point 4, so it does not equal the start of any stored `ip_hmac`: "same" or
   "different", never an address, never a header value. It reads no tenant data and sets nothing; it
   is counted in `ip_public` like any `/public/*` call. The tag of the caller's own address from a
   direct call (counted at hops 2) is compared with the tags of a call through the web: that shows
   which entry or header carries the visitor. It is removed (or left off) when the fix is in.
2. **The fix is chosen by what the measurement shows, and is recorded here before its code.**
   In both cases **only `clientIp` (identity.ts) changes**, so every consumer follows: the classes
   `ip`, `ip_public`, `magic_ip`, `verify_ip`, the stored `ip_hmac`, the sign-up count and Turnstile's
   `remoteip`; `ipSubject` keeps counting IPv6 per /64 and a mapped IPv4 address as its IPv4 form.
   (a) If a header that Render's edge sets itself (`True-Client-IP` or `CF-Connecting-IP`) carries
   the visitor on **both** paths, and a fake value sent by the caller is overwritten (tested with a
   fake header **through the web as well as on the direct host**: on the second hop the header may
   be Render's own proxy), the API counts that header when present and the chain count otherwise; no
   secret, no new service. (b) Otherwise the web gets a **trusted forwarder**: the front that the
   browser talks to (a Cloudflare Worker on `app.levyrail.com/v1/*` and `/public/*`, or a small Render
   web service) sets two headers, `X-Levyrail-Forwarder: <secret>` and
   `X-Levyrail-Client-Address: <its connection address>`, and never copies either from the incoming
   request. The API counts that address, for every class above, **only** when the secret equals
   `LEVYRAIL_WEB_FORWARD_SECRET` (SHA-256 digests compared with `timingSafeEqual`, so a wrong
   secret of another length neither throws nor leaks its length). With no match both headers are
   ignored and the call is answered, and counted at the proxy-chain address, as if they were not
   there (a wrong secret is not a different answer). With a match and an address that `canonicalIp`
   does not accept the answer is `503 service_unavailable` (§7 item 6), not a fall-back to the chain.
   The secret is one variable on the API and on the front, 32 bytes or more, `sync: false`, different
   from every other secret (§2.13); a set value that is too short or equal to another secret stops the
   start-up with a fixed message that names the variable and not the value. One log line per mismatch
   (counter and fixed text, no value). It lets its holder name the address the API counts: if it
   leaks, one flood can be spread over invented addresses; per-key limits, the account lock and the
   daily quota are unaffected, and rotating it on both ends ends it. The remote MCP's own request
   (#844) is a separate decision with its own secret, so a leak of one front does not give the powers
   of the other. If the front is down the web is down: the API is not reached through another path
   by the browser. (c) Rejected: a bigger hops value (spoofable on the direct host); an API domain of
   its own for the web (the session cookie is `__Host-` and the page calls the API same-origin,
   ADR-011); raising the limits (it moves the shared bucket, it does not split it).
3. **What does not change.** The bucket names, limits and order of §2.5; the per-address rule of
   `create_magic_link` (3 links an hour, 10 a day, 3 live: it is per e-mail address and
   not changed here); the per-key limits; Turnstile still receives the address the API counted.

4. **One subject, everywhere (F14-3, 26/12/2026).** §7 says one client is one IPv4 address or one
   IPv6 /64. The rate-limit buckets already counted that subject (`ipSubject`); the daily sign-up
   limit (`signup:<ip_hmac>`, migration 0167) counted the full address, so six addresses of one /64
   made six accounts. Every `ip_hmac` the API passes to the database (sign-in by link, code, GitHub
   and Google, the client's session) is now the keyed hash of that subject, so the limit and the
   stored value are one value, and a person who moves inside a /64 is one client. Sessions stored
   before this change keep their old value; no stored row is rewritten.
5. **One function, chosen by one setting (26/12/2026).** Both variants of item 2 are one function,
   `countedClientAddress` (`apps/api/src/auth/client-address.ts`), and `LEVYRAIL_CLIENT_ADDRESS_SOURCE`
   picks the source: `chain` (the default, today's count, so nothing changes until it is set),
   `true-client-ip` or `cf-connecting-ip` (variant (a): that header when it is an address, the chain
   otherwise), or `forwarder` (variant (b), needing `LEVYRAIL_WEB_FORWARD_SECRET`: 32 bytes or more,
   different from every other secret, `sync: false`). Unset or empty is `chain`; any other value stops
   the start-up, so a typo is not read as `chain`. The secret, whenever it is set, is 32 or more visible
   ASCII characters (it travels in a header) and different from every other secret, also with
   `chain`, so one set without its source is not silent. The measurement of item 1 decides which value is set, and it is set only when
   the call with invented headers shows that a caller cannot choose its own address on any path.
   A forwarder secret that does not match is one log line with a counter and no value; a matching one
   with an address that is none is `503`, never the chain. **A header source is read on every path,
   including a direct call to the API's own host, and start-up cannot check that** (round 3, R7): it is
   chosen only when the call with invented headers shows that the header was not changed **and** the API's
   host is reachable only through the edge that overwrites it; otherwise it stays `chain` or becomes
   `forwarder`.
6. **The MCP service names the address it counted (round 3, F13-25 / R7-2, #844; 26/12/2026).** Every
   request that `levyrail-mcp` makes for a user reaches the API from the MCP's own egress, so one
   per-address bucket would be shared by every MCP user of every tenant. The MCP therefore sends
   `X-Levyrail-Mcp-Secret` and `X-Levyrail-Client-Address` (the address it counted, from its own
   forwarded-for rule, in its raw form, not the /64 bucket; with no address it sends neither header). The API counts that
   address **only when the secret equals `LEVYRAIL_MCP_FORWARD_SECRET`** (SHA-256 digests with
   `timingSafeEqual`, as in item 5), whatever `LEVYRAIL_CLIENT_ADDRESS_SOURCE` says; with no secret, or a
   wrong one, both headers are ignored (a wrong one is the same one log line with a counter and no value)
   and the source rule applies, so no direct caller can choose its bucket. A matching secret with an
   address that is none is `503`, never the chain. The secret is a secret of its own: 32 or more visible
   ASCII characters, different from every other secret **and from `LEVYRAIL_WEB_FORWARD_SECRET`**, set on
   `levyrail-api` and `levyrail-mcp` only, `sync: false`; unset, nothing changes (the bucket stays shared,
   and the MCP is not announced before the value is set). It does not make many users behind one hosted
   client's address independent of each other: they share that address's bucket at the API (the per-address
   limit runs before the key lookup, so it counts accepted keys too) and the MCP's own per-address limits.
   **Pending, in other PRs:** the MCP sending the two headers (C3, after this ADR line) and
   `LEVYRAIL_MCP_FORWARD_SECRET` typed on `levyrail-api` and `levyrail-mcp` at the deploy (the deploy guide;
   not declared in `render.yaml`). **Not chosen:** a per-key limit after a valid key instead of the per-address one,
   because the key lookup would run before the count that protects it.

**Acceptance (C2, two tenants/visitors).** The probe answers `404` with the flag off; with it on, its
output holds no address and no header value (a canary address sent in each header never appears).
After the fix: visitors A and B behind two addresses through the web are counted apart (A at its
limit gets `429`, B is served), through the web and on the direct host; a caller-sent
`True-Client-IP`/`X-Levyrail-Client-Address` changes nothing; the same two visitors on the direct
host are counted as today. **Through the MCP (item 6):** users A and B behind one egress are counted apart (A at its limit gets `429`, B is served); the same headers with no or a wrong secret buy no new bucket.

**Rejected as the whole answer.** Raising the limits for everyone: one visitor could still exhaust
the shared bucket for all, only later.

## 14. Amendment of 16/12/2026: `LEVYRAIL_SIGNUPS_ENABLED=existing` (sign-in on, new accounts off)

Amends §8 item 3. Until the debut, the landing links to the app so that people with an account can
sign in, and no stranger may create one. The switch had two values: `true` (sign-in and sign-up on)
and `false` (sign-in off for everyone: the magic-link request answers `503`, no provider, human
check, origin or auth pool is read, and the Google and GitHub routes are not registered). `false`
therefore also closes sign-in for an address that already has an account.

1. **A third value, `existing`.** Sign-in is configured exactly as for `true` (an e-mail provider, a
   human check, the origin, the auth pool, the Google and GitHub variables), with the same checks at
   start-up and the same refusals in production. Any other value stops the start-up with
   "LEVYRAIL_SIGNUPS_ENABLED must be true, false or existing".
2. **What `existing` does.** Every sign-in ends in `POST /v1/auth/magic-link/verify` (magic link,
   Google, GitHub; ADR-011 §2.2). With `existing` the route calls `sign_in_with_magic_link` with a
   per-IP daily limit of `0`. That function already refuses an address with no account when the limit is `0`
   (`LRS01`, the whole statement rolled back: no person, organization, user, budget, policy or
   session is written, and the token is kept) and signs in a known address exactly as before, locked
   accounts included (§2.4). No migration.
3. **The answer.** For a refused new address the route answers `503 service_unavailable` with
   `Retry-After: 3600`, no cookie, the same answer the magic-link request gives when sign-ups are `false`.
   It is not `429`: the person cannot wait out a daily limit. No new error code, no contract change.
   The magic-link request and the provider `start` routes still accept any address (the answer to
   them must not tell whether an address has an account, §2.1), so a stranger can receive a link
   that does not sign them in; the e-mail and Turnstile limits of §2.5 are unchanged.
4. **`true` and `false` keep their meaning**, so a Blueprint that sets `false` still needs no
   provider. `render.yaml` keeps `false` as its typed default; `existing` is a hand edit in the
   dashboard, as `true` is (`docs/lev-005/deploy-spec.md` §9).
5. **At launch** the value goes back to `true`: one edit and a deploy of the same commit.

**Acceptance (C2, two tenants).** On real PostgreSQL: an address with an account signs in with
`existing` by magic link and by GitHub and reaches its own organization, never another; a new address
gets `503` and no row in `people`, `organizations`, `users` or `sessions` changes, the token stays
valid, and the same token makes its own, different account once the value is `true`. Through `main()`:
the setting reaches the route, the provider list is not empty, and `false` still registers no
sign-in route.

**Rejected.** (a) Changing `false` to mean "existing only": merged tests pin it as "off", and a stack
with `false` and no provider would fail to start. (b) A new column or function parameter: the
function already refuses at limit `0`, and a migration for the same effect has no benefit.
(c) Refusing at the provider callback instead of at verify: it needs a lookup of the address before
the token exists and a new sign-in error code in the closed list of ADR-011 §2.1.

## 15. Amendment of 27/12/2026: the per-address limit of the magic link counts the asker apart (F13-26)

**Status:** accepted for implementation by the coordinator (levyrail-ops #5, 8119536216 item 3). Amends §2.1 step 4 and §13 item 2 only for the three caps of `create_magic_link`.

**The problem.** The caps of `create_magic_link` (migration 0166) did not tell askers apart. The finding is F13-26 (round 3, R1; chain C-2 step 2).

**Decision.**

1. **The three caps count the asker's own tokens.** `live`, `last_hour` and `last_day` of §2.1 step 4 are counted among the tokens of the address with the **same `ip_hmac`** (the keyed hash of the client subject of §7). The limits themselves do not change: 3 live, 3 an hour, 10 a day, for one asker of one address. A second asker at another address is not refused by the first asker's tokens.
2. **An e-mail-wide bound across all askers.** So that many askers cannot flood one mailbox, the same function also refuses when the tokens of the address, from all `ip_hmac` together, reach **3 times the live cap (9 with the route's 3), 9 an hour or 30 a day**. This is the new bound on mail to one person; before, it was 10 a day, so the worst case rises from 10 to 30 mails a day and needs 3 or more different client subjects, each of which is held by the per-IP buckets of §2.5.
3. **What does not change.** The signature, the grants, the answer (`true` when a token was made, `false` when refused, never an error for a limit), the lock that serialises one address (`55P03` answers like a refusal), the order of the checks, the `202` of the route, and everything about the sign-in code (ADR-005b §2.1: one live code per address, a refused request voids nothing).
4. **The asker is the client subject of §7**, as the client-address source of §13 gives it.
5. **No table change.** `magic_link_tokens.ip_hmac` already exists (0027); the table is small (rows older than 24 hours are purged, §2.8), so no index is added. Migration: one `CREATE OR REPLACE FUNCTION` for the six-argument function; the five-argument wrapper is unchanged.

**Acceptance (C2, real PostgreSQL, two e-mail addresses, two askers).** (a) One asker makes 10 requests for A's address and is refused from the 4th in an hour (3 an hour), the 11th in a day; **another asker's request for A's address is still accepted** and sends. (b) The same asker's first request for B's address is accepted (an address's allowance never depends on another address). (c) Askers at 3 different subjects fill A's e-mail-wide bound (9 an hour): the 10th is refused, whatever the asker. (d) The per-asker limits are as before for one asker (the existing tests do not change). (e) A refused request voids no earlier code (ADR-005b §2.1 point 13).

**Rejected.** (a) Letting a request from a signed-in or recently confirmed device pass: the sign-in page has no session and the owner may be on a new device, so it needs a cookie and new state for the case that matters least. (b) Counting by client address alone and dropping the per-address cap: one asker could then mail one person without bound from many subjects. (c) A per-address wrong-code budget change: the verify side (ADR-005b §2.2) is not part of this finding.

## 16. Amendment of 28/12/2026: a ceiling on requests in flight (L2-1)

**Status:** accepted for implementation by the coordinator (levyrail-ops #5, 8133381280; finding L2-1, round 5, ops #2 8127903366). Adds one rule to §2.5; no table, no migration, no change to any answer that is not a refusal for load.

**The problem.** Nothing limits how many requests one API process holds at once. At 3,000 open requests (a local run held to the CPU and memory of the `starter` plan, 0.5 CPU and 512 MB) the process grew past its memory and was killed: every request in flight was lost, and Render needed time to bring it back. A slow answer is better than a dead process, and a clear refusal is better than a slow answer.

**Decision.**

1. **A ceiling.** One process handles at most `LEVYRAIL_MAX_IN_FLIGHT` requests at the same time (default **200**, an integer from 10 to 5,000; anything else stops the start with an `ApiConfigError` naming the variable). A request that arrives when the ceiling is reached is refused at once with `503 service_unavailable`, the header `Retry-After: 1` and the detail "the service is busy, try again". It is refused before any database call and before the per-address counter of §2.5, so a refusal costs almost nothing. (A request with a body has its body received first, point 6; that is bounded, and it holds no slot.)
2. **What is counted.** A request counts from the moment it is **complete** (its headers and, if it has one, its whole body have arrived) until its answer is ready (including the 503 of the time budget). A request that is still being sent does not hold a slot: see point 6. The 200 default is 20 times the pool of 10 database connections: past that the waiting only adds latency and memory. **A request that waited for its time budget is no longer counted**, although its handler may still wait for a connection (the budget answers the client, it does not cancel the work); so the pool gives up waiting for a connection after the request budget (`connectionTimeoutMillis` = `LEVYRAIL_REQUEST_TIMEOUT_MS`), and abandoned work ends by itself within one more budget. Holding the slot until the handler ends was rejected (below).
3. **What is never refused.** `GET /ready` and `GET /health` (the probe and the platform must be able to ask a busy service whether it is alive). Nothing else is exempt: not a signed-in person, not a key, not a kill switch call; the ceiling protects the process, and a refused caller sends the request again; nothing was done, since the refusal comes before any database call.
4. **A refusal for load is not a fault.** It is a `503` like the others the API sends on purpose, so it does not move the error count of `/ready` (issue #302). The process writes one log line a minute at most, when a refusal happens and the last line is a minute old ("in-flight ceiling reached", with the number refused since the last line and the ceiling), no address, no key, no path.
5. **It is not a fairness rule.** One heavy caller can take every slot for a while; the fairness between callers stays with the per-address and per-key limits of §2.5, which run after the ceiling. A tenant's own limits are unchanged. No tenant data is read or written by the check (two tenants: not applicable).
6. **The body is received before the slot is taken (review of #2631).** A slot held while the client is still sending would let 200 slow senders, who need no credential and cost one byte each, close the API for everyone. So a request with a body is read **first**, in this process and into memory, then counted. The read is bounded: at most **512 KiB** (the largest body any route accepts; more is answered `400 validation_failed`, "body too large", as the routes do), within **2 seconds** (`400 validation_failed`, "the body did not arrive in time"), and in at most **2,048 pieces** (a body sent byte by byte is "too large" whatever its size; honest clients send pieces of 256 bytes or more at that size). The bytes are copied into one buffer that grows. When a read fails, the connection is closed once the answer is out, so the sender's bytes stop arriving. Reads that are still waiting for their bytes are gated: **1,000** for bodies announced as 64 KiB or less and **20** for anything else (a longer or missing length), so the memory of requests that wait is bounded. **A full gate ends the oldest waiting read** (`400`, as for a late body) and takes the new one: honest senders finish in milliseconds, so the oldest is almost always a stalled one, and the newest request is never the one refused. The routes then read the same bytes they read before: nothing about a body's meaning changes, and the client's disconnect still reaches the route. A length announced over 512 KiB is refused without reading. `GET`, `HEAD` and a request without a body are not read. **Residual risk, stated:** a sender who keeps more than 1,000 (or 20 larger) connections open and slow makes honest senders of bodies wait their turn at the gate for at most the 2 s deadline, and the oldest of them can be ended with a 400 that an honest client then retries (no handler ran, so nothing was done); it costs the attacker a connection each, and it never holds a slot of point 1 (so reads without a body, `/health` and `/ready` are not affected). A client that cannot send a 512 KiB body within 2 seconds (about 2 Mbit/s of upload) is refused with 400; a smaller body needs proportionally less.
7. **Nothing to type at the deploy.** The default stands; a different value is set on `levyrail-api` only (each process counts its own requests). It is not a secret.

**Acceptance (C2, no database).** (a) With the ceiling at 2, two requests that wait on the database hold the two slots; the third `/v1/...` request is refused at once with 503, `Retry-After: 1`, `application/problem+json`, the four security headers, and no database call. (b) `/ready` and `/health` still answer 200 while the two slots are held. (c) When one of the two requests ends, the next request is served. (d) A request that ends by the time budget frees its slot. (e) The refused request does not move the error count shown by `/ready`. (f) With the ceiling at 2, two requests whose bodies never finish do not hold the slots: a third request is served. (g) A body over 512 KiB, or one that takes more than the deadline, is answered 400 with no slot taken and no handler run; the bytes a route reads are those the client sent. (h) A full gate ends the oldest waiting read with 400 and serves the new request; a body of one-byte pieces is cut after 2,048 pieces and its connection is closed. (i) `LEVYRAIL_MAX_IN_FLIGHT` of `9`, `5001`, `abc` or an empty value stops the start; unset means 200.

**Rejected.** (a) Holding the slot until the handler ends, not until the answer: after a database stall the answers would all be refusals for a full budget longer, and the pool timeout above already bounds the abandoned work. (b) A cap per address for slow senders: the web's callers still share one address (§13), so it would refuse everyone behind it. (c) A ceiling per tenant or per key: it needs the credential, which is read after the work this rule must avoid. (d) Queuing the surplus: a queue is the memory growth again. (e) A limit on the size of the request body alone, without receiving it first: the 3,000-request run died on many small requests, not on large ones (a body limit may follow as its own change). (f) Exempting the kill switch: the ceiling comes before the credential is read, so an exempt path would let anyone past it by naming that path; a kill switch call refused for load is sent again, and the ceiling is reached by in-flight work, which ends within the request budget.

## 17. Amendment of 28/12/2026: nothing under `/v1` is kept by a cache (F13-27, F10-3, F8-7)

**Status:** accepted for implementation by the coordinator's rule that every finding of rounds 1 to 4 is fixed or dated (levyrail-ops #5, 8116993404); findings F13-27 (ops #2 8096361861), F10-3 (8091199855) and F8-7 (8093284053). Adds a response header to answers that already exist; no route, table or contract changes.

**The problem.** Several private answers carry no `Cache-Control`: `GET /v1/actions`, `/v1/policy`, `/v1/kill-switch`, `/v1/notifications/settings`, `/v1/wallets/limits`, `/v1/anomaly/*`, `/v1/report/branding`, `/v1/chat/identities`. A browser may keep them and show them again (the back button of a shared computer), and a cache in between may store them. Routes that already say `no-store` (the report, the export, the keys) are not affected; the rest depend on each route's author remembering.

**Decision.**

1. **One rule for the whole prefix.** An answer to a request whose path (decoded, as the router reads it) starts with `/v1/` carries `Cache-Control: no-store` **unless its route set a `Cache-Control` of its own**. It applies to every status: a refusal, a `404`, the `503` of the time budget and of the closed gate, a `500`. A route's own value wins, so an answer that is cacheable on purpose keeps its value. Paths outside `/v1/` (`/health`, `/ready`, `/openapi.json`, `/.well-known/*`, `/public/*`, the anchor and receipt-key lists) are not touched.
2. **Where.** One middleware in `apps/api/src/app.ts`, at the layer of the security headers (outside the time budget and the limiters), in `apps/api/src/no-store.ts`. The header is set in place; an answer with immutable headers is copied, as for the security headers.
3. **What it does not do.** It adds no `Vary` (a `no-store` answer is not stored, so the cache key does not matter), changes no status or body, and reads no tenant data (two tenants: not applicable). A new route under `/v1` is covered without anyone remembering it.

**Acceptance (C2).** (a) A `401`, a `404` and the `503` of the time budget under `/v1/` carry `no-store`. (b) A route under `/v1/` that sets `public, max-age=60` keeps it. (c) `/openapi.json` keeps `public, max-age=300` and a `404` outside `/v1/` has no `Cache-Control`. (d) Every existing test of the API still passes.

**Rejected.** (a) Adding the header route by route: that is how eight routes went without it. (b) `no-store` on every path: the public lists are cacheable for five minutes on purpose (§2.11, anchor addresses). (c) `Cache-Control: private`: a cache that honours `private` may still keep the answer in the browser, which is the case of a shared computer.

## 18. Amendment of 28/12/2026: the owner's page of totals (access and second step)

**Status:** accepted for implementation by the coordinator's assignment (levyrail-ops #5, 8137919352 and 8137951338); design on levyrail-ops #5 (8138073313); the gate (C14, 8138114752, 8138981369) said yes with four changes, which are in the text below. The maintainer asked for one private page with the totals of the whole service (levyrail-ops #5, 8137919352 and 8137951338). This section is only about **who may read it and how**. The read itself (one function, its own database role, totals only) is a database change of its own; the page is a web change of its own. No table of this section.

**The problem.** The service has no role above a tenant (§2.12): every credential names one organization. A page that shows totals of the whole service is read by no tenant, so it needs an identity that is not a tenant's, and it must not exist for anyone else, not even as an error that tells the page is there.

**Decision.**

1. **Who.** One user, named by `LEVYRAIL_OWNER_USER_ID` on `levyrail-api` (a UUID). Unset, empty or not a UUID means nobody: every route below answers as in point 4. The same holds when `LEVYRAIL_OWNER_TOTP_SECRET` is unset, not base32 or shorter than 160 bits; the API still starts (a wrong value on the evening of a deploy must not stop the service), and writes one log line at start naming the variable, never its value. The value is never in a table, a flag on a user, an organization or a key, and no route can set it.
2. **The second step is a code from an authenticator app** (TOTP, RFC 6238: HMAC-SHA1, 30 seconds, 6 digits, the previous, the current and the next step), against `LEVYRAIL_OWNER_TOTP_SECRET` (base32, at least 160 bits), held on `levyrail-api` only. A code sent by mail is not used: whoever holds the mailbox holds the session's first step too. A time step that was accepted once is refused again; it is kept in the rate-limit table of §2.5, so a restart or a second instance does not forget it. The counter has fixed windows aligned on the epoch, so one window could turn over inside the 90 seconds a code is valid and let it be used again; the step is therefore claimed **in two buckets of the same name with windows of 86,400 and 86,399 seconds** (`owner_used:<hash of the owner's id and the step number>`, one use each; the length is part of the key, so they are two counters), used if either refuses. Their boundaries come within 90 seconds of each other only for about six months in every 86,399 days (236 years; next around 2206).
3. **Two routes**, under `/v1/owner/`, in no OpenAPI document, SDK or public list (this section is their entry in §2.12: the ordinary session and, for the second route, the cookie; and the three variables are their entry in §2.13). They sit outside the per-session limiter and the session tag (`Levyrail-Session` is not added under `/v1/owner/`, since a tag on a `404` would tell an owner's session from a stranger's); the per-address limit of every `/v1` request applies as for any path:
   - `POST /v1/owner/step-up`, body `{"code": "<6 digits>"}`. The checks run **in this order**: (a) the request's ordinary session (a missing or revoked one, a locked organization, a session cookie together with an `Authorization` header, a mismatch of `Levyrail-Expected-Session` and a session made while acting for a client organization (§12; user ids are per organization) are all the answer of point 4); (b) the session's user id equals `LEVYRAIL_OWNER_USER_ID` (a constant-time comparison); (c) **the session's `X-CSRF-Token`** (§2.3), a missing or wrong one being the answer of point 4 and **not** counted; (d) **the count**: every try of this route by the owner is counted in the rate-limit table (bucket `owner_code:<owner id>`), **5 tries in 15 minutes for the owner, not for the session**: a sixth try is refused with `429` and `Retry-After`, even with the right code, until the time is over (the window is a fixed one, so up to 10 tries can fall across its boundary; stated); a body that is not the shape above counts as a try and answers as in point 4; a counter write that fails or is slow answers `503` with no detail and the code is not looked at; nobody but the owner's own session gets this far, so nobody else can fill the count, and a new session made from the mailbox does not reset it; (e) only then the code, against the secret and the used steps (constant-time comparisons for the code and for the cookie's HMAC). A wrong code answers `404` as in point 4. Success: `204` and the cookie `__Secure-levyrail_owner` (`HttpOnly; Secure; SameSite=Strict; Path=/v1/owner`; the `__Host-` prefix needs `Path=/`, which could not then be narrowed to `/v1/owner`), whose value is a version, an expiry (**10 minutes, never renewed**) and an HMAC of the owner's user id, a hash of the session id and that expiry (the first two are not in the value), with a key derived from the TOTP secret with a label of its own (`levyrail owner cookie v1`), so a change of the secret or of the owner ends every cookie.
   - `GET /v1/owner/totals`. The cookie must verify (HMAC, expiry, the owner's id as now configured), belong to this session id, and the session must be live and its user the owner. Then one call of the totals function, which takes nothing from the request, on its own database connection and role, with a statement time limit; its answer is kept in the process for a minute.
4. **Everyone else gets the same `404`** as for a path that does not exist: the same status, body and headers (the router's own not-found answer, not a copy of it). The time is not claimed to be the same: the repository is public, so that the route exists is no secret; what must not leak is who is the owner and whether a code was right. This holds for a person not signed in, a session that ended, a customer, the owner with a wrong code, the owner with an expired or forged cookie, and when the environment variables are not set. Only the owner's own session sees another answer: `429` over the limit of point 3, or `503` when the counter or the totals cannot be read. The `404` carries no `RateLimit-*` header of the owner's buckets.
5. **Nothing leaks around the answer.** The answers carry `Cache-Control: no-store` (§17). The log has one line, "owner totals read", with no number and no address; an error answers `503` with no detail. Nothing of the totals is in an error report.
6. **The page** is a separate entry of the web build that the main bundle does not name and does not route to; it holds no data and no secret, and asks for the code first. A static file's existence can be guessed; what it shows needs the cookie, and its data route is point 4.
7. **At the deploy** the maintainer types three values on `levyrail-api` (the owner's user id, the TOTP secret, the login of the totals role); a lost phone is a change of the secret.

**Residual risk.** An attacker who holds the owner's mailbox **and** authenticator reads the totals; they are totals only (no name, address or receipt content) and the page has no button. A rotation of the secret ends every cookie at once.

**Acceptance (C2, two users).** (a) A right code with the owner's session: `204` and the cookie. (b) A right code with another user's session, with no session and with a revoked one, a wrong code with the owner's session, and unset variables: each answers the router's `404` (the same status, body and headers, leaving out the limiter's `RateLimit-*` and the request path in `instance`), and none of them but the owner's wrong code touches the owner's count; a request without the CSRF header is not counted either. (c) A code used once is refused the second time, also when a window of the counter turns over between the two uses. (d) An expired, forged or other-session cookie, and a cookie made for another owner id, on `totals`: `404`. (e) The cookie of a session that has ended: `404`. (f) Five tries in 15 minutes count; the sixth, with a right code, is `429`. (g) `totals` answers `Cache-Control: no-store` and the log has the one line and no number. (h) Totals when the database is slow or away: `503` with no detail, and no other route is slowed. (i) The cookie is accepted by a real browser (Chromium, a local test) with this name and path. (j) A locked organization, a session cookie with an `Authorization` header and a client switch each answer `404`.

**Rejected.** (a) A role or flag on a user or organization: a route could set it. (b) A mailed code as the second step: a taken-over mailbox is both steps. (c) The hosting's access check in front of the page: Render's static site has none, and the data route would still need its own gate. (d) A longer cookie life: the page is for a glance, and a stolen cookie ends in 10 minutes. (e) A count per session: whoever holds the mailbox makes a new session for five more tries.

## 19. Amendment of 28/12/2026: revoking a key also cancels the actions it proposed that have not started (L1-3, R7-C7-1)

**Status:** proposal by C2 for the gate (C14), the contract owner (C3) and the owner of the database function (C1); no code of this section is written. It adds a side effect to one route and changes no request, no response and no table.

**The problem.** `POST /v1/api-keys/:id/revoke` (§2.9, ADR-017 §2.2 and §2.3) ends the key's use at once, but an action the key proposed earlier and that has not started (authorization `PENDING` or `AUTHORIZED`, execution `NOT_STARTED` or `QUEUED`) stays open. A person can still approve it, and the worker can still dispatch a managed one, after the person who revoked a stolen key believes everything the key could do is stopped. The database function `cancelOpenActionsOfKey` (L1-3, `packages/db/src/actions/cancel-key.ts`) cancels such actions, one ordinary cancel each (its own event, its jobs closed, its hold released); no route calls it yet.

**Prerequisite in C1's function (named here, written by C1).** An undo copies the key of the action it undoes and has a person as its proposer (ADR-020). The function must leave those alone: its filter gets `proposed_by_user_id IS NULL`. Otherwise a person who requested undos of what a stolen key did, and then revoked the key, would see their own undos cancelled under a reason that is false. The test: a person's open undo of the key's action survives the first and the second revoke. **A second line in the same function: SQLSTATE `55P03` (a lock wait that ran out) joins the set of races that skip one action** (`RACE`, next to `40001`, `40P01` and `23514`; the savepoint is already there), so that one locked action is counted as skipped, the cursor moves past it and the actions after it are looked at. `57014` (the statement's own limit) stays an error that ends the loop.

**Decision.**

1. **When and who.** After the revocation has committed (the revocation never waits for the cancels and never fails because of them), and **only when the revocation step returned the key** (not for the handler's `404` and `403` refusals), the route calls the function as the signed-in person of the session's organization, **each batch in its own `withOrg` of the session's organization** (the function must run inside it for row-level security; `withOrg` is itself the transaction). Whoever revokes an agent key is at least `admin` (§2.3), which already includes the right to cancel; the route nevertheless checks that the role is at least `approver` (ADR-017 §2.2: a person cancels as an `approver`) as defence in depth, and with a lower role (`viewer`) cancels nothing. A key of another organization reaches nothing: the function filters by the principal's organization.
2. **How much, and inside the request's budget.** In batches of the function's own limit (50 actions) until it returns no cursor, for **at most 20 batches (1,000 actions)**, and **inside the request's time budget** (`LEVYRAIL_REQUEST_TIMEOUT_MS`, 10 seconds by default, which also covers the session read and the revocation): the loop's deadline is **half of the configured budget, measured from the request's start**; no batch starts after it; each batch sets a transaction-local `statement_timeout` no longer than the time left to that deadline (as the kill switch's setter does) and a **short `lock_timeout` for each lock (250 ms, never more than the time left)**, so that one locked action does not use up the batch. A batch that fails ends the loop; it is logged, it does not change the answer, and its own cancels (up to 50) are rolled back with it.
3. **Again.** The loop also runs when the key was **already revoked**: a second `revoke` starts again from the oldest action still open (no cursor is stored; skipped actions are looked at again) and catches what a bounded, failed or raced first call left. Nothing is cancelled twice: a cancelled action is no longer open. This is the way to finish a long list from the API; each action can also be cancelled one by one (`POST /v1/actions/:id/cancel`). A sweep by the worker, or a dashboard control that offers the second revoke for an already revoked key (today `apps/web/src/ApiKeys.tsx` offers it only for a live key), would be changes of their own (C1, C5) and are not part of this section.
4. **What is written.** Every cancelled action has its own event (the person as actor, reason "the key that proposed it was revoked", as the function writes it). The route writes **one log line** per call, at the level `info` through the API's logger (the route's dependencies gain it), with counts only: cancelled, skipped (an action that ended or was claimed in the meantime, or lost a race; it may still be dispatched), whether a cursor or the deadline left more, whether the role did not allow it, whether an error stopped the loop. **No action id, address or key value is in the line.**
5. **What does not change.** The request has no new field and no new header; the answer is the same `200` with the key's view (the same `404` and `403` as before); no status code, field or `Levyrail-*` header is added; the OpenAPI schema and the SDKs do not change. **One sentence is added by C3 to `docs/api-spec-v1.md` §6.4 and the OpenAPI summary** (revoking a key also cancels the actions it proposed that have not started); that is the contract owner's text. If the counts are wanted in the answer, that is an API meaning change with its own ADR line by C3, not part of this section.
6. **Not covered, stated.** Actions already claimed by the worker, dispatching, or holding an execution token (they end by report or expiry); actions with no `api_key_id`; **a proposal that was authenticated just before the revocation and commits after the loop's last read** (the action insert does not look at the key again; a second `revoke` cancels it; closing it in the database is a `need-migration` item for C1); and, for a delegated action, another live key of the same agent. A key revoked while its action is being claimed can still dispatch that one action. The kill switch (ADR-008) stops managed dispatch within one worker poll, and an attempt already recorded is not undone; a guide line for the person who revokes a stolen key is a task of C2 once this is built.
7. **A planned change of keys loses the waiting actions of the old key.** Someone who makes a new key and revokes the old one, with no theft, loses every action of the old key that waits for an approval or has not started. That is accepted, and there is no switch in the request. The person must know it before the press: the guide says "let its open actions finish, or approve them, before you revoke", and **the confirm text of the dashboard's Revoke** (`apps/web/src/ApiKeys.tsx`, words by C9) says that the actions it proposed that have not started are cancelled. **It ships no later than the route** (in the same release, never before it).

**Acceptance (C2, two organizations, two agent keys each, and an agency with a client).** (a) A revoke by an `admin` cancels the key's `PENDING`, `AUTHORIZED` and `QUEUED` not-started actions, with the session's user as the actor, the reason, the jobs closed and the hold released, and no action of the same organization's other key and none of the other organization. (b) A `viewer`'s session cannot revoke an agent key (`403`, as today) and cancels nothing; the role guard is tested by calling the cancel step with a `viewer` principal and an open action under a person key inserted in the database. (c) An action claimed, or ended by a person, in the meantime is skipped and counted, not retried, not an error. (d) With the batch size and the bound injected small (the production values are 50 and 20), the first call stops at the bound and a second `revoke` continues; the deadline is tested with a fake clock. (e) One action's advisory lock held from another connection: the call answers `200` inside the budget, that action is counted as skipped, and **the actions after it are cancelled in the same call.** (f) A failing batch leaves the revocation in place and the answer `200`; the batches before it stand (each batch commits on its own). (g) For every case above the status, the header names and the body (except `revoked_at`) are those of today. (h) The revoke of an unknown id, of another organization's key, **of a client's key by the client's agency session** and by a `viewer` for another person's key answers as before and cancels nothing. (i) A person's open undo of the key's action survives the first and the second revoke. (j) An action inserted after the first call is cancelled by the second. (k) The log line holds the counts and no action id, address or key value.

**Rejected.** (a) A new field in the request ("also cancel"): the person who revokes a stolen key always wants it, and a switch is one more thing to forget. (b) Doing the cancels in the revocation's own transaction: 50 locks held for the length of a long list, and a failure would undo the revocation. (c) A cancel by the system with no person: this cancel follows a person's act, so its event names that person, and the role check keeps a lower role from cancelling what an `approver` must decide. (d) Counts in the answer: see point 5.

## 20. Amendment of 1/1/2027: one ceiling on the sign-in mails of a day (R7-6)

**Status:** accepted by the maintainer, 1/1/2027. Amends §2.1 step 4 and §2.5. The limits for each address and each asker (§15) do not change.

**The problem.** The limits count one address or one asker. Nothing counted all sign-in mails together, so the mail plan's day could be used up, and then nobody gets a sign-in mail. One plain ceiling would bring that moment closer.

**Decision.**

1. **One setting, `LEVYRAIL_SIGNIN_MAIL_PER_DAY` = N** (10 to 999 999). Unset: no ceiling, as before. N must leave room in the mail plan for the address checks and the confirmation mails, which have limits of their own and are not counted here.
2. **One count for each UTC day, and the step it may reach for who asks:**

   | Who asks                                                                               | A mail is made while the count is below |
   | -------------------------------------------------------------------------------------- | --------------------------------------- |
   | an address without an account                                                          | 50 % of N                               |
   | an address with an account, from an asker with no sign-in to it in the last 30 days    | 80 % of N                               |
   | an address with an account, from an asker that has signed in to it in the last 30 days | N                                       |

   Both parts are rounded down. What one kind leaves unused, the kinds below it can use. "Asker" is the keyed hash of §15; a sign-in is a row of `sessions`, kept 90 days (§2.8), by whatever way it was made.

3. **In the database, with the token.** `create_magic_link_capped` takes the caps of §15 first, then the count, then voids and writes as before, in one transaction. The count is a row of `rate_limit_buckets`, locked until the commit; a request that finds its step reached does not wait for it, and `rate_limit_hit` refuses the row's name. A mail that fails after that is not given back. The six-argument function stays, without a ceiling, so that an API of the release before keeps working.
4. **The answer does not change.** Every outcome is the same `202`. A refusal by the ceiling voids no earlier link or code. A count that cannot be locked within 2 s is `55P03`, which is answered like a busy address. Any other database error is `503`, as before.
5. **The log** says three things, each once for a UTC day and process, with counts only: the first refusal, 70 % of N, and N.
6. **The sign-in page** always says, when a provider is switched on: "No e-mail after a few minutes? Sign in with Google or GitHub."

**What it does not do.** Until the client address is measured and `LEVYRAIL_CLIENT_ADDRESS_SOURCE` is set (§13), all web visitors count as one asker, so the second step does not hold; the first one does. Somebody with many accounts of their own is a returning asker for each of them, and is bounded by the caps of §15 and the sign-up limit only. All kinds share one count, so a person who uses up a large part of a day can see its effect on requests of their own; that is accepted, and the log of point 5 shows such a day. The count does not know of mail that other programs send through the same plan.

**Acceptance (real PostgreSQL, two people, two askers).** (a) Strangers stop at half, and a person with an account still gets a mail. (b) At 80 % a new network is refused, and the person's own goes on to N; one person's network is no returning network for another. (c) The same answer in every case. (d) Fifty requests at once do not pass a step. (e) The next UTC day is free. (f) A refusal voids nothing. (g) Unset behaves as before.

**Rejected.** (a) Fixed shares for each kind: what strangers leave unused would be lost to customers. (b) A `429` when the ceiling is reached: it tells a stranger that an address is unknown. (c) Counting after the send: requests at the same moment would pass the ceiling together.

## 21. Amendment of 2/1/2027: a slow sign-in does not spend the link or the code (R7-7)

**Status:** proposed. Amends §2.1 (verify) and ADR-005b §2.2. No migration; no new field, code or header.

**The problem.** The request's time budget (`LEVYRAIL_REQUEST_TIMEOUT_MS`) answers `503` and cannot stop the handler. When the database was slow, the sign-in could commit after that answer: the link or code was used, and nobody held the session.

**Decision.** Only for `POST /v1/auth/magic-link/verify` and `POST /v1/auth/sign-in-code/verify`, with the pattern of §19:

1. First in the sign-in's transaction, after the wait for a connection, the route looks at the time since the request's start. Once half of the budget is gone it stops, before the link or code is used.
2. Otherwise it gives the transaction a `statement_timeout` of the time left to that half. The statement so begins in the first half and ends before the budget does; one that is longer is rolled back.
3. Both answer the `503` that exists: `retryable: true`, `Retry-After: 5`. The same link or code works again.

A wrong code whose statement is rolled back is not counted, and the answer does not say that it was wrong.

**What it does not do.** There is no cancel signal for other routes (api-spec §1.8 says how to send again). A commit, or the read of the new session after it, that is slow enough to pass the whole budget can still cost the link; that is accepted.

**Acceptance (real PostgreSQL, two people).** For the link and for the code: (a) a statement that waits for a lock is answered inside the budget, writes no session, also after the lock is free, and the same link or code then signs in; (b) so does one whose connection comes after half of the budget; (c) the limit does not stay on the connection.
