# ADR-011b — Google connect: a sealed refresh token, exchanged by the worker on each read

- Status: **Proposed** (C3 writes; C4 reviews as `core`; C1 confirms the database part, §2.5).
  Decided by the founder that C3 writes it (#278, 7535917813).
- Date: 2026-12-09
- Ticket: F1b, `docs/debut/f1b-google-webflow-connectors-spec.md` §4.2 (Search Console)
- Amends: ADR-011 §2.5 ("only an access token that does not expire is stored": Google is the one
  exception, decided here), ADR-011 §2.7 ("API only": one pair also reaches the worker), F1
  `docs/debut/f1-connectors-spec.md` §4 ("the port refuses any method but `GET`": one fixed
  exception), ADR-011 §2.5 and F1 §5a ("one live account per org and provider": for
  `search_console` the live account is unique on `(org_id, provider, host)`, §2.1a, §2.5, F1b
  D10). ADR-011 is itself still Proposed; this amends it as proposed.
- Read with: ADR-011 §2.1 to §2.5, F1 §4, §5a, F1b §3.2, §4.2, §5.
- No code before this ADR is accepted (hard rule 8).

## 1. Context

Search Console (F1b) is read with a Google grant of the one scope
`https://www.googleapis.com/auth/webmasters.readonly`. Google issues no key that does not expire: an
access token lives one hour, and a **refresh token**, issued only with `access_type=offline` (and
reliably only with `prompt=consent`), gets new ones. ADR-011 §2.5 says a slice that meets a refresh
token stops until an amendment decides how it is kept, used and lost. This is that amendment, for
Google only. Facts marked "to check" were not run; the slice that needs one checks it first.

Two more facts shape it:

- **Google keeps a limited number of live refresh tokens per Google account per OAuth client.**
  Google's OAuth documentation gives 100 (to check). A grant past the limit silently revokes that
  account's oldest token for this client, with no notice to Levyrail. Every `prompt=consent` grant
  makes a new token, and so does each reconnect, even for a site already granted.
- **A disconnect in Levyrail does not end the grant at Google.** The grant lives until the person
  removes it, the token is revoked, or the limit above pushes it out.

## 2. Decision

### 2.1 What is stored

- **The refresh token only**, sealed exactly as a connector secret (F1 §5a.2: AES-256-GCM with
  `LEVYRAIL_CONNECTOR_SECRET_KEY`, the same AAD `levyrail:connector:v1|<org>|<account>|<provider>|<host>`,
  `key_id`), stored by `oauth_complete_connect` → `connect_connector_account` like any secret. The
  account's provider is `search_console`, its `host` the `site_url` (F1b §4.2).
- **No access token is ever stored.** The callback uses the one it received for the ownership read
  (F1b §4.2: `GET /webmasters/v3/sites/{site_url}`, `permissionLevel` not `siteUnverifiedUser`) and
  drops it. The worker's access tokens live in memory for one read.
- The callback refuses a grant whose `scope` is not exactly `webmasters.readonly`
  (`scope_refused`), and one with no refresh token (`oauth_failed`: the consent was not offline).
  `start` never sends `include_granted_scopes`. The exact-scope check would refuse a widened grant
  anyway.
- **One grant per site (F1b D10), with a stated limit and no shared grant.** An org has at most
  **50 live `search_console` accounts**. That is half of Google's per-account limit (§1), which
  leaves room for reconnects. `start` refuses the 51st with `409 connector_limit`, before any
  redirect to Google.
  - Levyrail cannot count per Google account. The scope grants no identity, and asking for
    `openid email` would break the exact-scope rule.
  - So one Google account used across several orgs, or a long run of reconnects, can still push
    out a live grant. That account then reads `invalid_grant`. Only that account is marked
    `needs_reconnect` (§2.3, §2.5), and its reads are `unknown`, never a false pass. The dashboard
    says to reconnect it.
  - Option (a), one stored grant per (org, Google account) with the sites referring to it, was
    rejected for the debut (§3).

### 2.1a The canonical `site_url`

The `site_url` is the account's `host`. It is part of the AAD, of the uniqueness
`(org_id, provider, host)` and of the `connector_secret_for(provider, host)` lookup. So it has
exactly one form, computed by one pure function, `canonicalSearchConsoleSite`, in
`packages/connectors-verified/src/search-console-submit-sitemap.ts`. It is the same code at every
place below.

- **Domain property:** `sc-domain:` followed by the domain. The domain is lower-case ASCII
  (punycode for IDN) with no trailing dot. `SC-Domain:Example.COM.` becomes
  `sc-domain:example.com`.
- **URL-prefix property:** the URL is parsed with WHATWG `URL`.
  - The scheme is `https` only (F1b §2); `http` properties are not supported at the debut.
  - The host is lower-case ASCII, with no default port.
  - The path is kept as written, and a `/` is added at the end if it is missing.
  - `https://Example.com:443` becomes `https://example.com/`.
- **Refused** (`invalid_site_url`): userinfo, a query, a fragment, another scheme, an IP literal,
  an empty host, whitespace or a control character, or anything over 2048 bytes.
  `invalid_site_url` is F1b §2's payload code; `start` answers it too (`422`). `connector_limit`
  (§2.1, `409`) is new. C3 adds both route answers to the contract and the API spec.
- **Where it is applied:**
  - At `start`, on the person's input, before the uniqueness check, the ownership read and
    `begin`. The flow row and the account keep only the canonical form.
  - At propose, by the adapter, on the payload. The plan carries the canonical form, and propose
    refuses a non-canonical value that cannot be canonicalised.
  - At the port. The port canonicalises the plan's value again, and refuses (`invalid_plan`, no
    call) if that changes it.

### 2.2 The exchange: the port's one `POST`

- On each `connector_read` of `search_console` the worker's port first calls
  `POST https://oauth2.googleapis.com/token` with the form body `grant_type=refresh_token`,
  `refresh_token`, `client_id`, `client_secret`, then makes the read with the access token.
- **The URL is a constant of the port.** No adapter `operation`, parameter or answer reaches or
  changes it; the port's `GET` rule for everything else is unchanged. Same limits as a read: no
  redirect, 1 MiB answer, the read's time-out, TLS only.
- The exchange is not a write to the customer's data: Google mints a token. Repeating it after a
  lost answer changes nothing of the customer's, so hard rule 5 is not engaged by a retry of the
  exchange (it still is never retried within one read: the read ends, the next observe reads again).
- **The client secret reaches the worker**: `LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_ID` and
  `…_GOOGLE_CONNECT_CLIENT_SECRET` are set on the worker as well as the API (C2, `render.yaml`).
  ADR-011 §2.7's "API only" stays true for every other pair. A worker without the pair reads
  `no_credential`, as a worker without the sealing key does (F1 §5a.4).

### 2.3 Failures (closed)

| Token endpoint answer                                                                 | The read ends                      | The account                     |
| ------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------- |
| `200` with `access_token`                                                             | the read goes on                   | unchanged                       |
| `400 invalid_grant` (revoked, expired, password reset, pushed out by the limit of §1) | `unknown` / `no_credential`        | marked `needs_reconnect` (§2.5) |
| `401 invalid_client`, any other 4xx, 5xx, 429                                         | `unknown` / `provider_unavailable` | unchanged                       |
| time-out, cut answer, redirect, > 1 MiB, not JSON                                     | `unknown` / `provider_unavailable` | unchanged                       |

The access token, the refresh token and the client secret are in no log line, event, error,
evidence or answer; a log line names the outcome code only.

### 2.4 Rotation: a stop condition, not a design

Google does not rotate refresh tokens today (to check). If a token answer carries a
`refresh_token`, the port **ignores it, uses the access token, and the worker logs the event code
`google_refresh_rotated`** (no value). Storing a rotated token needs a guarded function that
replaces a sealed secret, a per-account lock against two reads at once, and a rule for a lost answer;
those are decided by a further amendment before any code, if Google ever rotates.

### 2.4a Disconnect: no call to Google

`DELETE /v1/connectors/accounts/{id}` revokes the row and deletes the sealed refresh token, as for
any connector (F1 §5a.1). **Levyrail does not call Google's revoke endpoint.**

- Only the worker can open the sealed token (F1 §5a.2). A revoke from the API would need a second
  path to the secret.
- A revoke is also a second non-`GET` call, and its lost answer would be one more case to define.
- With the token deleted, nobody at Levyrail holds the grant any more. The grant itself is
  read-only.

The dashboard says, next to the disconnect button of a `search_console` account (the API answer
is unchanged): "Levyrail has deleted its access. To end the grant
at Google too, remove Levyrail under Google Account → Security → Third-party apps." The grant also
leaves Google's per-account count (§1) only when the person removes it or the limit pushes it out.

### 2.5 Database (C1, migration; issue #953 item 3)

- `connector_accounts`:
  - provider `search_console`, with `host` required and holding the canonical `site_url` (§2.1a);
  - the live-account uniqueness on `(org_id, provider, host)` for that provider (F1b D10);
  - a nullable `needs_reconnect_at`.
- The limit of §2.1 is checked inside the function that creates the account
  (`oauth_complete_connect`) under the org's lock, not only at `start`. Two flows begun at the
  same time cannot make a 51st account.
- `mark_connector_needs_reconnect(org_id, account_id, reason)`, tenant-bound (hard rule 2):
  - The worker calls it with the action's org, never an org read from an answer.
  - It refuses, and changes nothing, when the account is not that org's, is not a live
    `search_console` account, or the reason is not in its closed list (`invalid_grant`).
  - It sets `needs_reconnect_at` once and writes its event (`connector.needs_reconnect`) in the
    same transaction (hard rule 3). An account so marked is not read again (`no_credential` without a call) until the person
    revokes it and connects again (a new row, F1 §5a.1). The dashboard shows "reconnect".
- `connector_secret_for(provider, host)` resolves `search_console` by host; other providers ignore
  the host.

### 2.6 Google's consent screen (F1b D7)

Production mode, unverified, until Google verifies the app: at most 100 users, a warning screen,
refresh tokens that do not expire on that count. Testing mode is not used (its refresh tokens die
after 7 days: to check).

## 3. Rejected

- **Storing the access token and refreshing ahead of expiry:** a second secret at rest with a
  schedule to maintain, for a read made a few times per action.
- **The API refreshes and hands the worker an access token:** the API would read the sealed secret,
  which only the worker opens (F1 §5a.2).
- **One grant per (org, Google account), shared by that account's sites (C4's option (a)):** it
  stays within Google's limit however many sites there are. But knowing the Google account needs an
  identity scope beyond `webmasters.readonly`, and the schema needs a grant table that accounts refer
  to. Not for the debut. The 50-site limit (§2.1) is the stated bound instead; an org that needs more
  sites reopens this.
- **Calling Google's revoke endpoint on disconnect:** §2.4a.
- **A service account the customer adds to the property:** no customer secret, but any org could
  claim any property that added it; proving ownership would need a token per org, which is this
  design again.

## 4. Effect on the hard rules

Rule 2: the account and its host come from the session at `start` and the flow row; the port
resolves the secret by the action's org and the payload's site, never by a name. Rule 3: §2.5.
Rule 5: §2.2. Rule 6: unchanged, F1b §3.2. Rule 10: no secret in any output; the client secret only
in the environment. Rule 16: every value is configuration; several sites per org.

## 5. Acceptance tests (written first, red first; Google is a fake behind the injected `fetch`)

1. One read makes exactly one `POST`, to `oauth2.googleapis.com/token` only, then one `GET`; no
   operation or parameter can change the token URL.
2. Each row of §2.3, and a redirect and a 1 MiB + 1 answer; `invalid_grant` marks the account once,
   with its event, and the next read makes no call. An org with two sites whose one grant is pushed
   out: only that account is marked, and the other still reads.
3. No token or secret in a log capture, an event, an evidence row or an answer.
4. A refresh token of org A never reads for org B; a payload `site_url` with no live account of the
   org sends nothing (two tenants, two sites each). `mark_connector_needs_reconnect` called with
   org B's id and org A's account refuses and changes nothing, and the same goes for a non-
   `search_console` account or an unknown reason.
5. A rotated `refresh_token` in the answer is not stored, and the log names `google_refresh_rotated`.
6. The callback: a grant with another scope, or without a refresh token, stores nothing.
7. `canonicalSearchConsoleSite`: a table of spellings with their one canonical form, and a table of
   refusals (§2.1a). Two spellings of one site at `start` make one account: the second is
   `409 connector_exists`. A plan whose `site_url` is not canonical makes no call at the port.
8. The 51st live `search_console` account of an org is refused at `start` and at
   `oauth_complete_connect` (two flows at once), and another org is not counted.
9. Disconnect deletes the sealed token and makes no call to Google (the fake `fetch` sees nothing).
