# ADR-011 — OAuth: sign-in with Google, GitHub and Apple, and read-only connect buttons

- Status: **Proposed** (C1; C4 reviews as `core`; C2 confirms §2.2 to §2.5, which touch
  `apps/api/src/auth/**`; C3 gets the route shapes of §2.6 for the contract)
- Date: 2026-12-07
- Ticket: issue #812 (estimate), founder decisions on #278 (7448295248, 7448642423, 7480920388:
  the connection flow is the first priority after LEV-010)
- Amends: ADR-005 §2.1 and §2.12 (two more ways to reach the same sign-in), ADR-005a §2 (two more
  functions for `levyrail_auth`), `docs/debut/f1-connectors-spec.md` §5b (a second way to connect an
  account), `docs/lev-010/spec-erasure.md` §3 (two more tables to delete)
- Read with: ADR-002 (one origin), ADR-005 §2.2 to §2.6 (account, session, CSRF, limits,
  Turnstile), ADR-005a (the sign-in database role), F1 spec §4 to §5b (read-only credential, the
  sealed secret), `docs/debut/install-spec.md` §3
- No code before this ADR is accepted (hard rule 8).
- **Founder, 7/12/2026 (#278, 7485140286): Apple is after the debut.** The debut has Google and
  GitHub. What this ADR says about Apple is the design for later (slice 7); nothing of it is built
  or configured before, and `apple` is not a value any route accepts until then.

## 1. Context

Today a person signs in by magic link only, and connects a provider (Stripe, Shopify, Notion) by
pasting a read-only key. The founder wants the way in to take two minutes: "Sign in with Google /
GitHub / Apple", and a "Connect" button instead of a pasted key where the provider allows a
read-only grant. A third use, the sign-in of a remote MCP client (claude.ai, ChatGPT), makes
Levyrail an authorization server; it is the heaviest and is **not decided here** (§2.8).

OAuth done three times by three routes is three chances for the same mistakes (a state that is not
bound to the browser, a callback built from the `Host` header, a token kept "for later"). This ADR
decides one layer and what each use may do with it.

Facts about a provider that this ADR relies on but that were **not run** are marked "to check"; the
PR of that slice runs the check against the provider and stops if it fails.

## 2. Decision

### 2.1 One pure package, one flow table

- **`packages/oauth-core`** (C1; pure: no database, no environment, `fetch` and the clock are
  injected): makes the `state`, the PKCE pair, the `nonce`; builds the authorize URL; exchanges the
  code; verifies an ID token (signature against the provider's JWKS, `iss`, `aud` = our client id,
  `exp`, `nonce`); verifies Shopify's callback HMAC. One small description per provider (endpoints,
  scopes, how the subject and the verified e-mail are read). No provider SDK.
- **`state`** is 32 random bytes (CSPRNG), base64url, single use, 10 minutes. Only `SHA-256(state)`
  is stored, as for a magic-link token (ADR-005 §2.1).
- **PKCE (S256) on every flow** where the provider accepts it (Google, GitHub: to check; Apple and
  Notion and Shopify: to check; a provider that ignores the parameter loses nothing). The verifier
  is **not stored**: it is `HMAC-SHA256(LEVYRAIL_SESSION_SECRET, "oauth-pkce:" || state)`, so the
  database never holds anything that completes a flow.
- **The flow is bound to the browser that started it.** `start` sets the cookie
  `__Host-levyrail_oauth` = the `state` (`HttpOnly`, `Secure`, `Path=/`, 10 minutes, `SameSite=Lax`;
  `SameSite=None` only for Apple, whose callback is a cross-site form `POST`). `callback` refuses a
  `state` that is not equal to the cookie (constant time) **before** any database read, then
  clears the cookie. This stops a callback from being completed in a browser that did not start the
  flow. The step after the callback is bound to the browser too (§2.2 step 4): without that, the
  one-time token of an attacker's own flow could be handed to a victim (C4's pre-read, 7485260170).
- **Table `oauth_flows`** (C1, migration): `id`, `purpose` (`login` | `connect`), `provider`,
  `state_hash` (unique), `ip_hmac`, `created_at`, `expires_at`, `consumed_at`, and for `connect`
  only: `org_id`, `user_id`, `session_id`, `host` (Shopify shop). A check makes the four `connect`
  columns present exactly when `purpose = 'connect'`. No runtime role reads or writes the table
  directly; row-level security by org on the `connect` rows. One statement consumes a flow
  (`UPDATE … SET consumed_at = now() WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at >
now() RETURNING …`): a state works once, also under concurrent callbacks. Rows are deleted 24 hours
  after expiry (the retention job of ADR-005 §2.8).
- **The callback URL is fixed by configuration**: `LEVYRAIL_APP_ORIGIN` + the path. It is never built
  from the request's `Host` or `X-Forwarded-*`.
- **A provider is on only when its variables are set** (§2.7). `start` of a provider that is off
  answers `404 not_found`. `GET /v1/auth/providers` (no credential) lists the providers that are on,
  so the web shows only buttons that work.
- **Errors never echo the provider's text.** A callback that fails redirects to the web's sign-in or
  connectors page with one code from a closed list (`oauth_denied`, `oauth_failed`,
  `email_not_verified`, `provider_unavailable`, `scope_refused`, `rate_limited`); the provider's
  `error_description` is not shown and not logged.

### 2.2 Sign-in: the callback ends in the existing sign-in, not in a second one

Routes (C1 writes them in `apps/api/src/auth/**`, C2 confirms: #812 7452701947):

| Route                                                              | Credential                    | Does                                                            |
| ------------------------------------------------------------------ | ----------------------------- | --------------------------------------------------------------- |
| `POST /v1/auth/oauth/{provider}/start`                             | none; Turnstile; per-IP limit | stores the flow, sets the binding cookie, `303` to the provider |
| `GET /v1/auth/oauth/{provider}/callback` (`POST`, form, for Apple) | none; per-IP limit            | below                                                           |

`provider` is `google` or `github` (`apple` after the debut). `start` is a form `POST` from the sign-in page with the
Turnstile token (`action` = `oauth_start`), counted in the same per-IP bucket as the magic-link
request and before the human check (ADR-005 §7 amendment 8): the same cost to an abuser as the
magic link, as C2 asked.

The callback:

1. checks the binding cookie, then reads, without consuming, whether the flow is live (purpose `login`,
   this provider; F14-4) and stops at once when it is not, so a dead flow costs no call to the provider.
   The flow is consumed in the one database step at the end (point 4), and only that step
   decides: a flow that ends between the read and the consume is refused there;
2. exchanges the code (PKCE verifier from §2.1) and reads the **subject** and the **e-mail**:
   - Google: the ID token; `sub`; `email` only when `email_verified` is `true`;
   - GitHub (no ID token): `GET /user` for the numeric `id`, `GET /user/emails` for the address that
     is both `primary` and `verified`;
   - Apple: the ID token; `sub`; `email` only when `email_verified` is true. A private relay address
     is an address like any other;
3. **throws the provider's tokens away.** Nothing of the provider is stored except the subject. The
   scopes asked are the minimum to learn who it is: `openid email` (Google, Apple; `profile` is not
   asked: the display name is the local part, as today), `read:user user:email` (GitHub);
4. calls one new function of the sign-in role (§2.4) that creates a **one-time sign-in token of the
   magic-link kind** for that address (60 seconds, single use), carrying the pending identity
   `(provider, subject)` **and a browser binding**: the callback makes 32 fresh random bytes, sets
   them as the cookie `__Host-levyrail_oauth` again (`HttpOnly`, `Secure`, `Path=/`, 60 seconds,
   `SameSite=Lax`) and stores only their `SHA-256` next to the token;
5. answers `303` to the web's existing callback page with the token in the URL **fragment**
   (`/auth/callback#token=…`: a fragment is not sent to any server and is in no access log). That page
   does what it does today: `POST /v1/auth/magic-link/verify`.

**A token that carries an identity verifies only in the browser of its callback.** `verify` is a
same-site `POST`, so it carries the binding cookie; the route passes `SHA-256(cookie)` (or nothing)
to `sign_in_with_magic_link`, which, for a token with a binding, compares it with the stored hash in
the same statement that would consume the token. No cookie or another cookie: the answer of an
invalid token, no session, no account, and the token is **not** consumed (so a stranger who learns
a token cannot burn it either). `verify` then clears the cookie. An attacker who runs their own flow
to step 5 and sends the victim `…/auth/callback#token=<theirs>` gets nothing: the victim's browser
does not hold the attacker's cookie. A token of an e-mailed magic link has no binding and works as
today (it must: the link is often opened in another browser than the one that asked for it).

So the account is provisioned, the lock is checked, the sign-up throttle is applied and the session
cookies are set by **the one existing path** (`sign_in_with_magic_link`). There is no second way to
make a session (C2's condition 2), and the session cookie stays `SameSite=Strict`: it is set by a
same-site `POST`, not on a cross-site redirect. No e-mail is sent on this path.

### 2.3 Who a provider identity is

- **The identity is `(provider, subject)`, never the e-mail.** A provider may recycle or change an
  address; the subject is stable.
- New table **`user_identities`** (C1, migration): `id`, `person_id` → `people`, `provider`,
  `subject`, `created_at`, `last_used_at`; unique `(provider, subject)`; unique `(person_id,
provider)`. Like `people` it is before the tenant: no runtime role has any grant on it; only the
  sign-in functions touch it. No e-mail and no token is stored in it.
- At sign-in (inside `sign_in_with_magic_link`, in its transaction):
  1. the identity is known → that person signs in. The e-mail the provider sent this time is
     ignored: `people.email` does not change by a provider's say-so;
  2. else a person with that normalised, **verified** address exists → the identity is linked to
     that person (both the magic link and the provider prove the same mailbox);
  3. else a new account is provisioned (`provision_account`, ADR-005 §2.2) and the identity linked.
- **A second subject of one provider for one person is refused.** If the identity is unknown and
  the person with that verified address already has an identity of the **same** provider (an
  address that moved from one GitHub account to another), nothing is linked: `oauth_complete_login`
  mints no token and the callback redirects with `oauth_failed`; no new person is made and the
  existing identity is unchanged. The unique `(person_id, provider)` is the backstop inside
  `sign_in_with_magic_link` (it fails closed: no session). Replacing an identity is a support
  action after the debut, with unlinking.
- **No verified address, no sign-in** (`email_not_verified`). We do not make an account from an
  unverified address, and we never link by an unverified one: that is the account-takeover hole of
  "sign in with X".
- We accept the verified claim of exactly these providers (Google and GitHub at the debut, Apple after). Adding a fourth is an amendment.
- A person erased under LEV-010 has no identity row left (§2.9), and the tombstoned address matches
  nothing: signing in again with the same provider account makes a **new** account.
- **Unlinking and "add a second provider from the settings page" are after the debut.** Linking
  happens only by rule 2 above.

### 2.4 Database functions and roles

All `SECURITY DEFINER`, `search_path` pinned, `REVOKE ALL … FROM PUBLIC` (the house rules), and
`EXECUTE` for **`levyrail_auth` only** (ADR-005a): `levyrail_app` can start or complete no sign-in.

- `oauth_begin_login(provider, state_hash, ip_hmac)`: inserts the flow.
- `oauth_complete_login(state_hash, provider, subject, email, token_hash, binding_hash)`: consumes
  the flow (wrong provider, expired or used → the one error), refuses the second subject of §2.3,
  and stores the one-time token with the pending identity and the binding hash of §2.2. It creates
  no person and no session.
- `sign_in_with_magic_link` gains one optional argument, the binding hash the request carried, and
  the linking of §2.3 for a token that carries an identity; such a token is found only when the
  argument equals its stored hash (§2.2). A token without an identity (a real magic link) ignores
  the argument and behaves exactly as today; the test of that path is not touched.
- Connect (§2.5) has its own three functions, executed by `levyrail_app` (migration 0083):
  `oauth_begin_connect` **as the session's user**, like `connect_connector_account` today;
  `oauth_find_connect`, which reads the org and host of a live flow by its state hash without
  consuming it and needs no org in the session (the callback has none; the org is needed to seal
  the token); and `oauth_complete_connect`, the one statement that consumes the flow and stores
  the account as the flow's user.

ADR-005a's sentence "no function takes a bare e-mail address from a runtime role" still holds for
`levyrail_app`. `levyrail_auth` could already mint a token for any address (`create_magic_link`);
`oauth_complete_login` gives it no new power, and it needs a live, unconsumed flow row to do it.

### 2.5 Connect buttons: read-only, for Notion and Shopify

The pasted key of F1 §5b stays, and stays the only way for Stripe (Stripe's own documents advise
against OAuth for new platforms and reserve `read_only` for extensions: #812; founder to confirm,
§5). Gmail and Slack stay on mocks (F1 D5).

| Route                                          | Credential      | Does                                                                  |
| ---------------------------------------------- | --------------- | --------------------------------------------------------------------- |
| `POST /v1/connectors/oauth/{provider}/start`   | session + CSRF  | body `{ shop }` for Shopify; stores the flow; `200 { authorize_url }` |
| `GET /v1/connectors/oauth/{provider}/callback` | none (the flow) | below; ends in a `303` to the connectors page                         |

- **The tenant is the session's, taken at `start`** and written into the flow row (`org_id`,
  `user_id`, `session_id`). Nothing in the provider's answer chooses or changes the org (hard rule 2).
  The session cookie is `SameSite=Strict` and is not sent on the provider's redirect, so the callback
  identifies the flow by the state and the binding cookie, then checks **in the database** that the
  session of the flow is still live (not revoked, not expired), the org is not locked **and the
  flow's user still holds a role that may connect an account** (a role lowered between `start` and
  `callback` ends the flow), all in the one database call that stores the account; else the flow is
  refused and nothing is stored.
  Users have no role yet: until they do, "a role that may connect" is "still a user of the flow's
  org", and the role check joins `oauth_connect_allowed()` in the migration that adds roles.
- **Shopify:** `shop` must match `^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$` before any redirect;
  the callback's `hmac` is verified with the client secret and its `shop` must equal the flow's
  `host`. Scope asked: `read_orders`.
- **Notion:** a public integration whose capabilities are "read content" only (set once by the
  founder in Notion's console; the runbook of C2 says so).
- **Read-only is checked on the token we received, not on what we asked** (F1 §5b step 2, the same
  code as for a pasted key): Shopify's `access_scopes` must list `read_orders` and nothing that
  starts with `write_`; Notion as §5b. A grant that can write is refused (`scope_refused`) and the
  token is not stored.
- **Storing:** exactly as a pasted key: `sealConnectorSecret` and `connect_connector_account` as the
  flow's user (F1 §5a). One live account per org and provider; the worker reads it through the same
  port. A receipt cannot tell whether an account was connected by a key or by a button.
- **Only an access token is stored, and only one that does not expire.** If a provider issues an
  expiring token or a refresh token (to check for both), this slice stops and the refresh in the
  worker (#812 item 7) is decided by an amendment first: a refresh token is a stronger secret with
  its own rotation and failure states.
- **Amendment 23/12/2026 (Notion; found by the first live connect, which failed).** Notion's own
  reference ("Create a token", developers.notion.com) lists `refresh_token`, a string or null, as a
  required field of every `authorization_code` answer, together with `access_token`, `token_type`
  (`bearer`), `bot_id`, `workspace_icon`, `workspace_name`, `workspace_id`, `owner` and
  `duplicated_template_id`; it documents **no** `expires_in` for that answer. Its authorization
  guide says the refresh token "generates a new `access_token`" and a new refresh token each time, and
  it **does not state how long an access token lives**. The rule above therefore read: every Notion
  answer is refused. It is now:
  1. **Notion only:** an answer with a `refresh_token` (a string or null) and **no** `expires_in` is
     accepted. The access token is sealed as before. **The refresh token is read and dropped: it is
     not stored, not logged, not put in a row or an event.** A refresh token of any other type is
     refused (`refresh_token_shape`).
  2. **Any provider:** an `expires_in`, of any value, is still refused (`expiring_grant`): an expiry
     we do not understand is not kept.
  3. **Shopify:** a refresh token or an expiry is still refused. Its offline token has neither.
  4. **A later `401` from Notion on a read** is not a false pass: the worker maps 401 and 403 to
     `unknown` / `no_credential`, and the receipt says there is no working read-only key for the
     account. **What does not exist yet:** the account is not marked as needing a reconnect
     (`needs_reconnect_at` is checked in the database for `search_console` only, and the accounts
     contract and the web have no such field), so it stays listed as live, and connecting again gives
     `connector_exists` until the person revokes the account first. The marker is tracked as a
     separate issue; until it lands, the instruction for Notion is "revoke, then connect again".
  5. **If the access token turns out to expire in days,** this stops being enough: the pair is then
     stored and rotated under its own new ADR (a sealed refresh token, a single-use rotation under a
     lock, the worker's refresh; ADR-011b is Google's). The first live connections show it. A failed
     **connect** logs a closed reason on every path of the callback that ends in an error
     (`connect callback failed: provider=… reason=…`, never a value of the provider, the state or
     the code; a denied consent is not an error and logs nothing). A connection that **later stops
     reading** is not in that log: it shows as `no_credential` receipts.
- **Revoke** is the existing route. Where the provider has an endpoint to end the grant, the revoke
  also calls it, best effort; the stored secret is deleted either way.

### 2.6 Shapes for the contract (C3)

- `GET /v1/auth/providers` → `200 { providers: ("google" | "github")[] }` (an open
  list for the contract: `apple` joins after the debut).
- `POST /v1/auth/oauth/{provider}/start`: form body `turnstile_token`; `303`; errors as the
  magic-link request (`400`, `404`, `429`, `503`).
- `GET|POST /v1/auth/oauth/{provider}/callback`: `303` always (to `/auth/callback#token=…` or to
  `/sign-in?error=<code>`).
- `POST /v1/connectors/oauth/{provider}/start`: `{ shop?: string }` → `200 { authorize_url }`;
  `400 validation_failed`, `404`, `409 connector_exists`, `503 service_unavailable` (no sealing key).
- `GET /v1/connectors/oauth/{provider}/callback`: `303` always (to `/connectors?connected=<provider>`
  or `/connectors?error=<code>`; **since 23/12/2026, dashboard IA v2, to `/connections?connected=<provider>`
  or `/connections?error=<code>`**: the dashboard still reads the old path and redirects it, so a
  link already sent keeps working).

ADR-005 §2.12 gains these rows; no existing route changes.

### 2.7 Configuration (environment only, hard rule 16; C2 names them in `render.yaml`)

`LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID`, `…_GOOGLE_CLIENT_SECRET`; `LEVYRAIL_OAUTH_GITHUB_CLIENT_ID`,
`…_GITHUB_CLIENT_SECRET`; `LEVYRAIL_OAUTH_APPLE_CLIENT_ID` (the Services ID), `…_APPLE_TEAM_ID`,
`…_APPLE_KEY_ID`, `…_APPLE_PRIVATE_KEY` (Apple's client secret is a short-lived JWT the API signs
with it); `LEVYRAIL_OAUTH_NOTION_CLIENT_ID`, `…_NOTION_CLIENT_SECRET`;
`LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID`, `…_SHOPIFY_CLIENT_SECRET`. API only. Client ids are not secret;
the rest are. A pair that is half set stops the start-up (C2's start-up check). The callback paths
are those C2 gave the founder (#278 7481215029).

### 2.8 Not decided here: Levyrail as an authorization server (remote MCP sign-in)

claude.ai and ChatGPT need a remote MCP server that signs the user in by OAuth; there Levyrail
**issues** tokens to a third party (metadata, authorize with PKCE, token, client registration,
revocation). It reuses `packages/oauth-core` and the session, but its decisions are different ones
(which clients, what a token may do, how long, how it is revoked, no approval tool). It needs its own
**ADR-011a** before any code. Until then the header version ships (an agent key in a header: Cursor,
Claude Code; install-spec §3.0), and the page does not list claude.ai or ChatGPT. In the cut order of
#812 this is the first thing to go.

### 2.9 Erasure (LEV-010)

`erase_account` deletes the person's `user_identities` rows and the org's `oauth_flows` rows, and
the completeness test of spec-erasure §8 item 6 lists both. The migration of this ADR comes after
0068, so it adds the two deletes to `erasure_apply` in the same migration.

## 3. Rejected

- **A provider SDK or a general auth library** (Passport, Auth.js, Lucia): each brings its own
  session, and we have one (ADR-005 §2.3). The part we need is small and is the part we must
  understand anyway.
- **Setting the session in the callback:** a second place that makes sessions, and a `Strict` cookie
  set on a cross-site redirect chain is not sent on the next request in every browser.
- **The state in a signed cookie only, no table:** cannot be made single use, and a connect flow
  must remember the session's org on the server.
- **Linking by e-mail without `verified`**, or trusting any OpenID provider: account takeover.
- **Keeping the provider's sign-in tokens** "to read the avatar later": a secret with no use.
- **Storing refresh tokens now:** §2.5.
- **OAuth for Stripe:** #812.

## 4. Effect on the hard rules

- Rule 2: the tenant of a connect flow is the session's at `start`; of a sign-in, the person's own
  org as today. Two-tenant tests for `oauth_flows`; `user_identities` has no tenant and no grant.
- Rule 10: client secrets and Apple's key only in the environment; provider tokens of a sign-in are
  never stored; a connector token is sealed (F1 D3); no state, code, token or address in a log.
- Rule 16: every provider is configuration; nothing assumes one org, one user or one provider.
- Rules 5 and 6 are untouched: a connected account is used for reads only.

## 5. Acceptance tests (written first, red first; providers are fakes behind the injected `fetch`)

1. `oauth-core`: a state verifies once; PKCE pair matches RFC 7636's example; an ID token with a
   wrong `iss`, `aud`, `nonce`, signature or an expired one is refused; Shopify HMAC.
2. Callback with no binding cookie, another browser's cookie, a used state, an expired state, or the
   state of another provider: refused, nothing stored, no token minted. Two concurrent callbacks
   with one state: exactly one succeeds.
3. Google with `email_verified: false`; GitHub with only an unverified primary address:
   `email_not_verified`, no person, no identity.
4. First sign-in provisions exactly one account (the rows of ADR-005 §5 test 2) and one identity.
   A second sign-in with the same subject and a **different** e-mail is the same person.
5. A person who signed up by magic link signs in with Google on the same verified address: one
   person, one identity linked. Then GitHub on the same address: two identities, one person. A
   subject of another address never reaches that person. A **second GitHub subject** with that same
   verified address: `oauth_failed`, no token, no new person, the first identity unchanged.
6. A locked account gets `403 account_locked` through the verify step and no session. The one-time
   token works once and dies after 60 seconds. A good token with **no** binding cookie, or with the
   cookie of another flow: no session, no account, the token is still unused; then the right
   browser verifies it once. An e-mailed magic-link token still verifies with no cookie.
7. `levyrail_app` cannot execute `oauth_begin_login` or `oauth_complete_login`, and has no grant on
   `user_identities` or `oauth_flows`.
8. Connect, two tenants: A's flow completed in B's browser is refused; a flow whose session was
   revoked between `start` and `callback` stores nothing; so does a flow whose user lost the role
   that may connect in between; a Shopify grant that lists `write_orders`
   is refused and not stored; the `shop` of the callback differs from the flow's: refused; after a
   good flow the worker's port reads A's order with A's token and B has no account.
9. A provider that is off: `start` is `404`, and it is absent from `GET /v1/auth/providers`.
10. The callback URL sent to the provider is the configured one when the request carries another
    `Host` and `X-Forwarded-Host`.
11. Erasure: after `erase_account` the person has no identity row and the org no flow row.

## 6. Slices (each a `core` PR for C4; order as listed)

| #   | Slice                                                                                                       | Owner           |
| --- | ----------------------------------------------------------------------------------------------------------- | --------------- |
| 1   | `packages/oauth-core` (pure) + tests 1                                                                      | C1              |
| 2   | Migration: `user_identities`, `oauth_flows`, the functions of §2.4, erasure; tests 2, 7, 11 at the database | C1              |
| 3   | Sign-in routes for Google and GitHub + `GET /v1/auth/providers`; tests 2 to 6, 9, 10                        | C1, C2 confirms |
| 4   | Contract and OpenAPI of §2.6                                                                                | C3              |
| 5   | Buttons on the sign-in page, error codes, `docs/runbook/oauth-apps.md`, `render.yaml`                       | C2              |
| 6   | Connect for Notion and Shopify (routes + functions); tests 8                                                | C1              |
| 7   | **After the debut:** Apple (form `POST` callback, the signed client secret)                                 | C1              |

Apple is after the debut (founder, 7/12): it needs a paid Apple developer account and a key.

## 7. Open points

1. **Founder:** Stripe stays "paste a restricted key" for the debut (#812)?
2. ~~Apple for the debut?~~ **Decided 7/12: after the debut** (#278, 7485140286).
3. ~~C2: `start` as a form `POST` with Turnstile?~~ **Confirmed by C2** (#278, 7485781101), with
   §2.2 and the variable names of §2.7. C2 declares Google, GitHub, Notion and Shopify in
   `render.yaml`; a provider with half its pair of variables set stops start-up (the check sits in
   `loadAuthConfig`, C2's area: C1 writes it in slice 3, C2 confirms).
4. **To check before the slice that needs it:** PKCE support per provider; whether Notion and Shopify
   issue expiring or refresh tokens to a new app today (§2.5; answered for Notion by the amendment of
   23/12/2026: it sends a refresh token, and states no lifetime); the exact Notion capability names.
