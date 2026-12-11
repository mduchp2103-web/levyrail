# ADR-011a — Remote MCP without a pasted key: Levyrail as an OAuth authorization server

- Status: **Proposed** (C3, 10/12/2026; `core`: C4 reviews; C2 confirms §2.4 and §2.5, which are
  `apps/api/src/auth/**`; C1 confirms §2.7, the schema)
- Date: 2026-12-10
- Ticket: founder, #278 7600484287 ("ADR kết nối agent không cần dán API key … ADR trước 16/12, code
  sau audit, một lượt audit riêng"); ADR-011 §2.8 reserved this number; install-spec §3.2
- Amends: ADR-005 §2.9 (a second kind of agent credential besides the agent key), ADR-005a §2 (the
  functions of §2.4 for `levyrail_auth`), `docs/integrations/mcp-server.md` (the HTTP entry takes a
  second kind of bearer), `docs/lev-010/spec-erasure.md` §3 (three more tables)
- Read with: ADR-011 §2.1 (the one OAuth layer: `state`, PKCE, fixed callback, closed error codes),
  ADR-005 §2.2 to §2.6 (session, CSRF, limits), ADR-014 (sandbox keys), `docs/integrations/mcp-server.md`
  (the HTTP entry today), `docs/debut/install-spec.md` §3.0 and §3.2
- No code before this ADR is accepted (hard rule 8). Code after the audit (19 to 23/12), with an
  audit pass of its own (founder).

## 1. Context

Today a remote agent reaches Levyrail through the MCP HTTP entry with an **agent key in a header**
(`Authorization: Bearer lr_…`). That works for Cursor and Claude Code. claude.ai and ChatGPT add a
remote MCP server by URL and sign the person in by OAuth; a person who does not use a terminal should
never copy a key. For that, Levyrail must be an **OAuth authorization server** that issues tokens to a
third-party client, which ADR-011 deliberately did not decide.

**What the MCP authorization rules require.** The specification's version `2025-11-25` is the one the
MCP SDK on `main` implements (`@modelcontextprotocol/sdk` 1.32.2, `LATEST_PROTOCOL_VERSION`). The SDK's
client (`dist/esm/client/auth.js`) is the reference read here, because the specification's site is not
reachable from the sessions; every point below is in that code, and the PR of §5 slice 1 re-reads the
specification text itself and stops if one differs:

1. **Discovery.** The MCP server answers a request without a token with `401` and
   `WWW-Authenticate: Bearer resource_metadata="<url>"`, optionally `scope="…"`. The client reads the
   **protected resource metadata** (RFC 9728) from that URL, or else from
   `/.well-known/oauth-protected-resource` (with the MCP path appended, then at the root). It names the
   `authorization_servers` and the `resource`.
2. **Authorization server metadata** (RFC 8414, or OpenID discovery): the client tries
   `/.well-known/oauth-authorization-server`, then `/.well-known/openid-configuration`, path-aware.
3. **Client identity, in this order:** a **client ID metadata document** (the `client_id` is an https
   URL the server fetches; advertised by `client_id_metadata_document_supported: true`), else
   **dynamic client registration** (RFC 7591), else a client id the person types.
4. **Authorization code with PKCE `S256` only**; a server that lists `code_challenge_methods_supported`
   without `S256` is refused by the client.
5. **`resource` (RFC 8707)** is sent on the authorize and token requests: the MCP server's canonical
   URL. The token is for that audience only.
6. **Scope:** from the `401`'s `scope`, else the metadata's `scopes_supported`. `offline_access` in
   `scopes_supported` makes the client ask for a refresh token.

**What the clients do (checked or to check).** Claude (claude.ai, Desktop, Cowork): custom connector
by URL; sign-in method OAuth with "Claude's OAuth client (CIMD)", "Automatic registration (DCR)" or
"your own client"; callback `https://claude.ai/api/mcp/auth_callback`; the server must issue refresh
tokens; it asks for `offline_access` when listed; reachable on port 443 from Anthropic's addresses
(support.claude.com, "Getting started with custom connectors using remote MCP", read 10/12/2026).
**ChatGPT: to check** (its developer documentation was not reachable from the sessions); the slice
that lists it runs the flow with it first.

## 2. Decision

### 2.1 Roles and URLs

- **Resource server:** the MCP HTTP entry (`levyrail-mcp`), canonical resource URL
  `LEVYRAIL_MCP_PUBLIC_URL` (configuration, e.g. `https://mcp.levyrail.com/mcp`; never built from
  `Host`).
- **Authorization server:** the API, **issuer = `LEVYRAIL_APP_ORIGIN`** (the dashboard origin, where the
  session cookie lives; ADR-002 one origin: the site already rewrites `/v1/*` to the API). Its metadata
  is served at `<issuer>/.well-known/oauth-authorization-server` (one more rewrite, C2).
- **The consent page** is a page of the dashboard (`/oauth/authorize`, C5): the person must be signed
  in; the session is the credential (hard rule 2).

### 2.2 Discovery documents (fixed values, no request data)

- The MCP entry serves `GET /.well-known/oauth-protected-resource` and
  `GET /.well-known/oauth-protected-resource/mcp`: `resource` = `LEVYRAIL_MCP_PUBLIC_URL`,
  `authorization_servers` = [issuer], `scopes_supported` = §2.6, `bearer_methods_supported` = `["header"]`.
- `POST /mcp` without a bearer answers `401` with
  `WWW-Authenticate: Bearer resource_metadata="<public url of the document>", scope="levyrail.agent"`.
  A bearer that is neither an agent key nor a token of §2.5 is `401` with `error="invalid_token"`.
- The authorization server metadata: `issuer`, `authorization_endpoint`
  (`<issuer>/oauth/authorize`), `token_endpoint` and `revocation_endpoint` (`<issuer>/v1/oauth/token`,
  `…/revoke`), `registration_endpoint` (§2.3), `response_types_supported: ["code"]`,
  `grant_types_supported: ["authorization_code","refresh_token"]`,
  `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`
  (public clients; PKCE is the proof), `client_id_metadata_document_supported: true`,
  `scopes_supported` = §2.6.

### 2.3 Client identity

1. **Client ID metadata documents (first).** A `client_id` that is an https URL with a path is
   fetched through `packages/bounded-http` (ADR-001c: every address the host resolves to is checked
   **after** resolution and the connection uses that checked address, so a host that resolves, or
   rebinds, to a private, loopback, link-local or metadata address is refused; no redirect, 5 s, at
   most 16 KiB, JSON). The document is cached 24 hours; the cache key is the exact `client_id` URL. It must name the same `client_id`, `redirect_uris` (https, or `http` to a
   loopback address), `client_name`; `token_endpoint_auth_method` `none`. A document that fails any
   check is `invalid_client`, and the page shows no client name from it.
2. **Dynamic registration (second, limited).** `POST /v1/oauth/register`: public clients only,
   `redirect_uris` as above, at most 3 redirect URIs, `client_name` 1 to 80 printable characters
   (shown on the consent page as "says it is", never as verified). Limits of §2.8. A registered
   client that has no grant after 24 hours is deleted.
3. **No pre-registered clients and no client secrets.** Every client is public.
4. **Redirect URIs match exactly** (scheme, host, port, path; no wildcard, no query append beyond
   `code` and `state`). A mismatch never redirects: the page shows the error itself (no open
   redirect).

### 2.4 Authorize and consent

- `GET <issuer>/oauth/authorize` (web page) with `response_type=code`, `client_id`, `redirect_uri`,
  `code_challenge`, `code_challenge_method=S256`, `state`, `resource`, `scope`. Any missing or other
  value: an error page, no redirect, until `client_id` and `redirect_uri` are known to match; after
  that, errors go back to the `redirect_uri` with `error` and the client's `state`.
- `resource` **must equal** `LEVYRAIL_MCP_PUBLIC_URL` (the only resource); else `invalid_target`.
- Not signed in: the page sends the person through the normal sign-in (magic link, Google, GitHub)
  and back; the pending request is kept only in the browser (a `__Host-` cookie: `Secure`,
  `Path=/`, no `Domain`, 10 minutes), never in the URL of the sign-in. The sign-in page's allowlist of
  internal return paths gains exactly `/oauth/authorize`, and nothing that leads off the origin (C2,
  with a test that no other target is accepted).
- **The consent screen** shows: the client's name (with "says it is" when not from a CIMD host the
  page can show), its redirect host, the **client org** the connection will act in (the session's
  client; ADR-005 §12), the agent it will act as (§2.6), and the scopes in plain words. Buttons
  "Allow" and "Deny". The page keeps `frame-ancestors 'none'` (it cannot be framed, so it cannot be
  clickjacked).
- **Allow and Deny are `fetch` `POST`s, not form posts** (C2, #1253 B1): the site's CSP has
  `form-action 'self' https://accounts.google.com https://github.com`, and a browser applies
  `form-action` to the target a form post redirects to, so a `303` to `https://claude.ai/…` or to a
  loopback client would be blocked without a clear error. The request carries the session cookie and
  the CSRF header (ADR-005 §2.3) and is answered `200 {"redirect": "<url>"}`; the page then calls
  `location.assign(url)`, which `form-action` does not govern. The URL is built **by the server** from
  the stored `redirect_uri` that matched exactly, plus `code` and `state` (or `error` and `state` for
  Deny); nothing of it comes from the request. The site's CSP is not widened; `connect-src 'self'`
  already allows the call.
- **Allow** creates the grant in one transaction (hard rule 3): the authorization code (32 random
  bytes; only its SHA-256 stored; 60 seconds; single use), bound to client, redirect URI,
  `code_challenge`, resource, scopes, org, agent, user; and an `auth_events` row
  `oauth_grant_created`. The answer is the `redirect` of the item above.
- A session switched to another client after the page loaded is refused (`session_changed`, ADR-005
  §9 item 4); a locked org is refused (`account_locked`).

### 2.5 Tokens

- `POST /v1/oauth/token` (`application/x-www-form-urlencoded`, no cookie, limits of §2.8):
  `authorization_code` checks code (constant time on the hash), client, redirect URI, PKCE verifier,
  resource; the code is consumed by one statement (works once, also under concurrent requests); a
  second use of a consumed code **revokes every token of that grant** (RFC 6749 §4.1.2).
- **Opaque tokens** (no JWT): access token `lroa_<32 bytes>` (1 hour), refresh token `lror_<32 bytes>`
  (30 days, absolute 90 days for a grant). Only SHA-256 hashes are stored. **Refresh tokens rotate**:
  each use returns a new one; reuse of a spent one revokes the whole grant. A refresh request must
  name the grant's `client_id`; another one is `invalid_grant` and revokes nothing (RFC 6749 §6).
- **A grant dies with its basis, checked on every use** (as for a key or a session, not only at
  revocation): a token stops working at once when the person no longer has a user in the grant's
  client org, the org is locked (`org_locked()`), the agent is deleted, or the account is erased. The
  read by hash of the next item returns nothing then.
- **What a token is to the API:** an agent credential of its grant's org and agent with the grant's
  scopes, exactly as an agent key of those scopes (ADR-005 §2.9): same tenant rules, same quotas,
  same idempotency, **never** an approval (no route that decides an approval accepts it, as no agent
  key does). **The bearer branch comes before the cookie branch and they exclude each other**: a
  request that carries both a session cookie and a `Bearer lroa_…` is refused (`401`), never served
  with the cookie's rights (no ambient authority). `/v1/oauth/token` and `/v1/oauth/revoke` take no
  CSRF header because they take no cookie, and they **refuse** a request that carries a session
  cookie. The API's key middleware gains one branch: `Bearer lroa_…` → the token's row (one
  indexed lookup by hash; revoked, expired, a dead basis, or a `resource` other than
  `LEVYRAIL_MCP_PUBLIC_URL` → the generic `401`). The lookup is `oauth_token_principal(hash)`, a
  `SECURITY DEFINER` function granted to `levyrail_app` that runs **before** any org is known (as
  `resolve_session` does) and returns the org, agent, scopes and sandbox flag.
- **Audience and passthrough.** The token's audience is the MCP resource. The MCP entry forwards it to
  the API, which is the same system behind that resource, not a third party; to keep it so, the API
  accepts an `lroa_` token **only** with the MCP entry's service proof: header
  `X-Levyrail-Mcp-Proof: t=<unix seconds>,v=<hex>` where `v` = HMAC-SHA256 under
  `LEVYRAIL_MCP_SERVICE_SECRET` of `method \n path \n t \n SHA-256(body) \n SHA-256(bearer)`,
  `t` within 60 seconds of the API's clock, compared in constant time. A proof is therefore bound to
  one request and one token: replaying it with another body or another token fails. Without a valid
  proof: `401`. **MCP entry and API act as one resource server for the audience
  `LEVYRAIL_MCP_PUBLIC_URL`; a token taken from MCP traffic is useless on the public API** (C4,
  #1253: the reading of the token-passthrough rule).
- `POST /v1/oauth/revoke` (RFC 7009): revokes a token and, for a refresh token, its grant; always
  `200`. The dashboard lists a person's grants per client org ("Connected agents") and revokes one.
- Errors are the RFC's codes only (`invalid_request`, `invalid_client`, `invalid_grant`,
  `unsupported_grant_type`, `invalid_scope`, `invalid_target`), with no description text.

### 2.6 Scopes and the agent

- One scope for the debut: **`levyrail.agent`** = the agent key scopes `actions:write`,
  `actions:read`, `receipts:read` (the six MCP tools need these). `offline_access` is listed so that
  Claude asks for a refresh token. Any other scope is `invalid_scope`.
- **Which agent.** The consent screen picks an agent of the session's client org, or creates one named
  after the client ("Claude connection", editable later). Created in the grant's transaction, with the
  same defaults as sign-up's agent. **Sandbox (ADR-014):** a checkbox "sandbox only" makes the grant's
  tokens act as a sandbox key would; the default is off, like keys.
- Free limits: a live grant counts as a key against `LEVYRAIL_FREE_MAX_KEYS` (ADR-005 §2.9), so OAuth
  does not multiply them.

### 2.7 Stored rows (one migration, C1)

- `oauth_clients`: `id`, `client_id` (the URL or the registered id, unique), `kind` (`cimd` | `dcr`),
  `client_name`, `redirect_uris`, `fetched_at`/`created_at`, `last_grant_at`. Not tenant data (no
  `org_id`): row-level security on with **no policy and no grant** to any runtime role (default deny);
  functions only. Text from outside is bounded by `CHECK`s: `client_id` at most 512 characters,
  `client_name` 1 to 80, 1 to 3 `redirect_uris` of at most 512 characters each. A `dcr` client with no
  grant is deleted 24 hours after `created_at` (§2.3); a `cimd` row is a cache, deleted 7 days after
  `fetched_at` when it has no live grant.
- `oauth_grants`: `id`, `org_id`, `agent_id`, `user_id`, `client` (FK), `scopes`, `sandbox`,
  `resource`, `created_at`, `revoked_at`, `revoked_reason`; RLS by org; same-org check on the agent
  and the user.
- `oauth_codes` and `oauth_tokens`: hash, grant (FK), kind, `expires_at`, `consumed_at`/`revoked_at`,
  `replaced_by`; `org_id` copied from the grant with a same-org check, RLS by org; no runtime role
  reads or writes them directly. The one read before any org is known is
  `oauth_token_principal(hash)` (§2.5).
- **Functions** (all `SECURITY DEFINER`; the `levyrail_auth` ones join `AUTH_ROLE_FUNCTIONS` and its
  sweep test; two-tenant tests for each):
  - `oauth_grant_create(...)` (`levyrail_auth`, called with the session's credential like
    `switch_session_client`): grant, code, agent if new, `auth_events`, in one transaction.
  - `oauth_code_redeem(code_hash, client_id, redirect_uri, verifier_check, resource)`
    (`levyrail_auth`): `UPDATE … SET consumed_at = now() WHERE hash = $1 AND consumed_at IS NULL`
    `AND expires_at > now() RETURNING …`, then the first access and refresh token. A code already consumed
    revokes the grant and writes `oauth_grant_revoked` (reason `code_reuse`).
  - `oauth_refresh_rotate(refresh_hash, client_id)` (`levyrail_auth`): locks the refresh row
    (`FOR UPDATE`), checks it is live and the client matches, marks it replaced (`replaced_by`) and
    inserts the new pair. A refresh token already replaced revokes the whole grant and writes
    `oauth_grant_revoked` (reason `refresh_reuse`).
  - `oauth_token_principal(hash)` (`levyrail_app`, before any org is known): the same caller and the
    same result shape as the API key lookup (0093), including the grant's `sandbox` flag as a sandbox
    key's. It looks up by the full SHA-256 (unique) and returns one row or nothing: unknown, expired,
    revoked and a dead basis are the same empty answer.
  - `oauth_grant_revoke(grant_id)` (`levyrail_app`, from the dashboard): the org is
    `app_current_org_id()` of the session, never an argument; another org's grant is "not found".
  - `oauth_revoke(token_hash)` (`levyrail_auth`, RFC 7009).
- Codes, tokens and a CIMD document's body are never logged; `auth_events` names the grant id,
  never a hash or a prefix of a token or code.
- Retention: codes deleted 1 hour after expiry; tokens 24 hours after expiry or revocation; grants
  kept for the audit trail until the account is erased.
- **Deletion order:** `oauth_grants.client` is `ON DELETE RESTRICT`; `replaced_by` references
  `oauth_tokens` itself. Every clean-up and the erasure delete tokens and codes first (`replaced_by`
  cleared in the same statement), then grants, then clients without grants.
- **Erasure** (ADR-010): `erase_account` deletes every grant **of the orgs it erases** (with their
  tokens and codes) and every grant **whose `user_id` is the person's** in any org it keeps (none
  today, since it erases every org where the person has a user; this keeps it right once
  invitations exist). `oauth_clients` holds no personal data. The `HANDLED` register of
  `erase-account.pg.test.ts` gains the four tables (a rule 9 change C1 asks C4 for).

### 2.8 Limits and abuse

claude.ai and ChatGPT call `register` and `token` **from their own servers**: every user of one
platform arrives from a few addresses. So the limits count what belongs to one person, and the
address is only a high ceiling:

- `token` and `revoke`: per grant, keyed by the hash of the refresh token or the code (refresh: 60
  per hour), and per client (code exchange: 600 per hour); per
  address only a ceiling of 6000 per hour.
- `register`: per address, sized for a platform (1000 per hour), with the 24-hour clean-up of §2.3;
  a client that registers again with the same metadata gets its existing id back rather than a new
  row.
- The authorize page: per session (30 per minute) and per address as a ceiling.
- Per person: 20 live grants.
- The address of these routes is the one ADR-005 §13 chooses (the web rewrite of the issuer must not
  count every visitor as one address).

The MCP entry's own limits (#844) apply to `lroa_` tokens as to keys. A failed token request never
says which part failed. The numbers are configuration and are set from measurement in slice 2.

## 3. Rejected

- **JWT access tokens.** Revocation from the dashboard must work at once; an opaque token read by
  hash gives that, and the API already reads a key per request.
- **Client secrets or pre-registered clients.** Public clients with PKCE are what Claude and the SDK
  use; a secret per client would be a secret to keep for nothing.
- **Open dynamic registration without limits or clean-up.** Registration is the one unauthenticated
  write; it gets a limit and a 24-hour clean-up, and its client name is shown as unverified.
- **Letting the MCP entry hold an agent key and act for the token.** It would make the MCP entry a
  holder of credentials; today it holds none.
- **A token usable on the public API.** It would make a token taken from the MCP traffic a key to
  the whole API (§2.5, the proof).
- **An approval over OAuth.** An agent never approves its own action; the token is an agent
  credential, nothing more.

## 4. Effect on the hard rules

- Rule 2: org, client and agent come from the session at consent and from the token row afterwards,
  never from the client or a body; two-tenant tests on every table.
- Rule 3: grant, code and its event in one transaction; revocation and its event in one.
- Rule 4 and 5: unchanged; the token acts as a key, approvals stay with people.
- Rule 10: no secret in the repository; tokens and codes stored as hashes; the service secret only
  in the environment.
- Rule 16: no code assumes one client, org or agent; `LEVYRAIL_MCP_PUBLIC_URL` and the issuer from
  the environment.

## 5. Delivery (after the audit, each slice with its tests first)

1. C1: the migration and functions of §2.7 (re-read the specification text first; stop on a
   difference from §1).
2. C2: metadata, register, token, revoke routes and the key-middleware branch (`apps/api/src/auth/**`);
   `LEVYRAIL_MCP_SERVICE_SECRET` (`sync: false`, the same value on api and mcp, 32 to 256 letters and
   digits, different from every other secret, with a test like the Slack signing secret's) and
   `LEVYRAIL_MCP_PUBLIC_URL` on both services in `render.yaml` and the runbook, deployed in the order
   migrate → api → worker → web → mcp.
3. C5: the consent page and "Connected agents".
4. C3: the MCP entry (protected resource metadata, the `401`, the proof header), contracts, OpenAPI,
   api-spec and `docs/integrations/mcp-server.md`; then Claude, and ChatGPT once checked, on the
   install page.
5. C4: an audit pass of its own over slices 1 to 4 (founder).

## 6. Tests that define "done"

Two tenants and two clients throughout. Discovery documents match §2.2 byte for byte; `401` carries
`resource_metadata`. A CIMD document with a redirect host other than its own `client_id` host is
accepted only if listed; an unlisted redirect never redirects. PKCE: no verifier, a wrong one, or
`plain` fails. `resource` other than the MCP URL fails. A code works once; its second use revokes the
grant's tokens. A refresh token works once; its reuse revokes the grant. Tenant A's token never reads
B's actions; a token of a sandbox grant acts as a sandbox key. A revoked grant's access token is `401`
on the next request, and so is a token whose person left the client org, whose org is locked, whose
agent is deleted or whose account is erased. B's session cannot revoke A's grant. A request with both A's session cookie and B's token is
refused; the token route refuses a request with a session cookie. Allow answers `200` with a redirect
built from the stored URI, and the consent page works under the site's unchanged CSP. A refresh naming
another `client_id` fails and revokes nothing. A proof replayed with another body or another token
fails; a token whose `resource` is not the MCP URL is `401`. Many grants of one platform address are
not refused by an address limit below the ceiling. A token without the MCP proof is `401` on the public API. No route that decides an
approval accepts a token. Erasure deletes grants, codes and tokens. The real flow with the SDK's client
(`auth()` of `@modelcontextprotocol/sdk`) against a running API and MCP entry ends with `tools/list`.

## 7. Open points

1. ChatGPT: which client identity it uses (CIMD, DCR or a typed id) and its callback URL: run it.
2. Whether Claude sends `resource` on the token request as the SDK does: run it.
3. Settled (C4, #1253): the bound proof of §2.5 is the reading of the token-passthrough rule.
4. Founder: the 30-day refresh / 90-day absolute lifetime, and whether "Connected agents" may be
   revoked by any person of the client org or only by the person who granted.
