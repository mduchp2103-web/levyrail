# Debut feature 1b: Webflow, Search Console and Business Profile read-backs, and the connect buttons

Status: **proposal, for review (C4), C1's database and ADR answers (§7) and four founder decisions
(§8).** Owner: C3 (assigned on #278, 7533170019). Extends `docs/debut/f1-connectors-spec.md` (F1)
and ADR-011 §2.5; everything F1 says about the port, the evidence key, the receipt and the sealed
secret holds here unchanged unless a section below says otherwise. No code before this spec is
agreed (hard rule 8).

**Facts about a provider marked "to check" were written from memory and were not run.** The PR of
each slice runs them against the provider (or its current documentation) first and stops if one
fails, as ADR-011 §1 does.

## 1. What this adds

Three providers whose effect an agent of a marketing or web agency produces every day, read back
by Levyrail with a credential of the customer that cannot write, in `delegated` mode (F1 D1: the
agent writes with its own credential; Levyrail only reads):

| Provider         | What the agent does              | Levyrail reads back                   | How the customer connects                          |
| ---------------- | -------------------------------- | ------------------------------------- | -------------------------------------------------- |
| Webflow          | updates and publishes a CMS item | the **live** item                     | pastes a site token (F1 §5b) or the connect button |
| Search Console   | submits a sitemap                | the sitemap's last submission         | the connect button (Google), read-only scope       |
| Business Profile | publishes a post on a location   | the post, its state and its text hash | **decision D8** (§8): no read-only scope exists    |

And the connect buttons of ADR-011 §2.5 (`/v1/connectors/oauth/{provider}/start|callback`, today
`planned`) for Notion, Shopify and Webflow, built by C3 on C1's flow functions (§7).

## 2. Action types (version 1)

Each is one pure adapter in `packages/connectors-verified` with `modes: ["delegated"]`,
capabilities `execute: false, observe: true, verify: true, report_cost: false`, cost estimate `0`
(F1 §2a), a closed list of error codes (`422 invalid_payload`), `unknown_field` and
`missing_field` as everywhere, and an optional `account`.

| Type                            | Payload                                                                                                                                         | Target host                    | Verified by (one `GET`)                                                                    |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------ |
| `webflow.publish_item`          | `collection_id`, `item_id` (24 lower-case hex each, to check), `fields` (1 to 50 keys; string, safe integer or boolean, the limits of F1 §4a.4) | `api.webflow.com`              | `GET /v2/collections/{collection_id}/items/{item_id}/live` (to check)                      |
| `search_console.submit_sitemap` | `site_url` (`sc-domain:<host>` or an `https://` URL prefix ending in `/`), `feedpath` (an `https` URL under that site, ≤ 2048)                  | `searchconsole.googleapis.com` | `GET /webmasters/v3/sites/{site_url}/sitemaps/{feedpath}` (both path-escaped; to check)    |
| `business_profile.create_post`  | `location` (`accounts/<digits>/locations/<digits>`), `summary_sha256` (64 lower-case hex), `topic_type` (`STANDARD`, `EVENT`, `OFFER`)          | `mybusiness.googleapis.com`    | `GET /v4/{location}/localPosts/{post_id}`, the id the agent reports (to check); only if D8 |

Codes: Webflow `invalid_collection_id`, `invalid_item_id`, `invalid_fields`; Search Console
`invalid_site_url`, `invalid_feedpath` (not `https`, not under `site_url`, or a fragment);
Business Profile `invalid_location`, `invalid_summary_hash`, `invalid_topic_type`. The text of a
post is never in the payload (F1 §2: the agent sends its SHA-256 of the UTF-8 text).

## 3. What a read must prove (F1 §4a, per provider)

Common to all three: **made after the token** (the provider's stamp compared with the moment the
execution token was issued, at the provider's own precision; an object in the token's own second
or minute ends `unknown` / `same_second_as_token` unless a line below says otherwise), **belongs to
the payload**, **used once** (the `(org_id, provider, object_id)` key of F1 §5a.3). A read that
finds nothing never proves "not written"; 401 or 403 is `no_credential`; 429, 5xx and a time-out
are `provider_unavailable` (`inconclusive`, never `fail`).

1. **Webflow.** The live item's id is the payload's `item_id` and its collection the payload's
   (`wrong_parent`); it is neither a draft nor archived (`status`); `lastPublished` is after the
   token (`object_older_than_token`; precision to check: milliseconds would make the token's own
   second comparable exactly, as Slack's `ts`); every named field of `fields` equals the live
   value by the rules of F1 §4a.4 (`properties`). `object_id = "<item_id>@<lastPublished>"`, as
   Notion's page edit (F1 §4a.5), and the same stated limit (a) applies: fields that already held
   the values plus a publish after the token verify. Evidence: ids, `lastPublished`, status, a
   count of the fields checked; never a field name or value.
2. **Search Console.** The answer's `path` equals `feedpath` (`wrong_parent`); `lastSubmitted` is
   after the token (`object_older_than_token`); `isPending` or `errors > 0` is not a pass:
   `isPending` ends `unknown` / `pending` (the verifier's next observe reads again), `errors > 0`
   ends `mismatch` / `status`. `object_id = "<site_url>|<feedpath>@<lastSubmitted>"`. Evidence:
   the two times, `isPending`, the counts of errors and warnings. Stated limit: a resubmission of
   the same sitemap by a person after the token passes; Google keeps one record per sitemap.
3. **Business Profile (only if D8 is (a)).** The post's `name` is under the payload's `location`
   (`wrong_parent`); `state` is `LIVE` (`PROCESSING` ends `unknown` / `pending`, `REJECTED` ends
   `mismatch` / `status`); `createTime` after the token; the SHA-256 of the returned `summary`
   equals `summary_sha256` (`text`; the port hashes and discards the text, as Slack's, F1 §4b).
   With no reported id the action ends `unknown` / `reported_missing` (no search at the debut).

## 4. Credentials

1. **Webflow.** A **site token** created by the customer with read scopes only (`cms:read`,
   `sites:read`; to check), pasted as F1 §5b. The check before storing: one `GET` that names the
   token's own scopes (`/v2/token/introspect`, to check) must list no scope ending in `:write`
   (`credential_can_write`), and one that reads the site must answer 200 (`credential_refused`).
   `host` stays null (one fixed API host). The connect button (§5) asks for the same read scopes;
   the token is checked by the same code. A Webflow OAuth access token is stored only if it does
   not expire and comes with no refresh token (ADR-011 §2.5; to check).
2. **Google (Search Console, Business Profile).** There is no key to paste: Google issues a
   one-hour access token and a **refresh token** (to check). ADR-011 §2.5 says a slice that meets a
   refresh token **stops** until an amendment decides the refresh: so Search Console needs
   **ADR-011b** (C1, core, §7.2) before any code. This spec proposes its content: the refresh token
   is sealed exactly as a connector secret (F1 §5a.2, same AAD, `key_id`); the worker's port
   exchanges it for an access token on each read (`POST https://oauth2.googleapis.com/token`, the
   **only** non-`GET` call the port may make, to that one fixed host, with the refresh token and
   the client secret in the body, no redirect, 1 MiB, the same time-out); the access token lives in
   memory for that one read and is never stored or logged; `invalid_grant` makes the read
   `no_credential` and marks the account `needs_reconnect` (a revoked account in all but name; the
   person reconnects); Google's rotated refresh token, if one is returned, replaces the sealed one
   in the same call (to check whether Google rotates). Scope asked: only
   `https://www.googleapis.com/auth/webmasters.readonly`; the callback checks the granted `scope`
   lists it and **nothing else** (`scope_refused`), so a grant that can submit a sitemap is never
   stored. `host` = the `site_url` the person picks after the grant (one account per org and
   provider in the beta, F1 §5), and the port refuses a payload `site_url` that is not the
   account's (`account_mismatch`, at propose and at read time, F1 §5).
3. **Google's review (to check, decision D7).** `webmasters.readonly` is a sensitive scope: until
   Google verifies the app, the consent screen warns and only listed test users can connect.
   Verification takes weeks. The debut can run with the founder's own sites as test users.

## 5. The connect buttons (ADR-011 §2.5, built by C3)

Routes and answers as api-spec §6.6b, with `webflow` and `google` added to `notion` and `shopify`
(any other `404`; a provider whose environment pair is unset is `404` too, ADR-011 test 9). The
callback stores nothing that can write (§4), checks the session in the database call that stores
the account (ADR-011 §2.5), and always answers `303`. Error codes after `/connectors?error=`:
`oauth_failed`, `scope_refused`, `flow_invalid`, `connector_exists`, `provider_unavailable`.
Configuration (C2 names them): `LEVYRAIL_OAUTH_WEBFLOW_CLIENT_ID`, `…_WEBFLOW_CLIENT_SECRET`,
`LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_ID`, `…_GOOGLE_CONNECT_CLIENT_SECRET` (a separate Google
client from sign-in, so the sign-in consent screen never asks for Search Console).

## 6. Tests (written first, red first; providers are fakes behind the injected `fetch`)

1. Each adapter, pure: every code of §2; estimate `0`; plan `["connector_read"]`; target host.
2. Each judge against fakes: pass; each failed check of §3 → `mismatch` with that `failed`;
   `isPending` and `PROCESSING` → `unknown` / `pending`; 401/403, 429, 5xx, time-out; same object
   for a second action → `object_reused`; a Search Console `site_url` that is not the account's
   records **no** request at the fake.
3. Google refresh (after ADR-011b): the port makes exactly one `POST`, to the token host only; the
   access token is in no log, row or evidence; `invalid_grant` → `no_credential` and the account
   needs a reconnect; a rotated refresh token replaces the old one; a refresh token of org A never
   reads for org B (two tenants, two sites).
4. Connect routes, two tenants (ADR-011 test 8 for each provider): A's flow completed in B's
   browser; a revoked session; a lowered role; a Webflow grant with a `:write` scope and a Google
   grant with any scope beyond `webmasters.readonly` are refused and nothing is stored.

## 7. What this needs from others (asked on #278 before code)

1. **C1, migration:** `connector_accounts` and `connector_evidence_keys` accept `webflow`,
   `search_console` and (if D8 (a)) `business_profile`; `host` required for `search_console` (the
   `site_url`); `oauth_flows` accepts `connect` for `webflow` and `google`; the two connect
   functions of ADR-011 §2.4 for `connect` (`oauth_begin_connect`, `oauth_complete_connect`, which
   checks the session, the role and the org lock and calls `connect_connector_account` in one
   statement); a `needs_reconnect` mark for §4.2.
2. **C1, ADR-011b** (refresh tokens, §4.2), or C1 hands it to C3 to write and C4 reviews it.
3. **C1, worker:** the port's three new reads and the Google refresh, one registry line each.
4. **C2:** the variables of §5 in `render.yaml`, the Google and Webflow apps in
   `docs/runbook/oauth-apps.md`, and the connect screen's buttons.

## 8. Founder decisions asked

- **D6: order.** Proposed: Webflow (paste) → connect buttons (Notion, Shopify, Webflow) → Search
  Console (after ADR-011b) → Business Profile.
- **D7: Search Console at the debut with Google's warning screen and test users only**, until
  Google verifies the app? Proposed: yes.
- **D8: Business Profile.** Its only scope, `business.manage`, can write (to check). F1 D1/D2 say
  Levyrail holds no credential that can write. Proposed: **(b)** `business_profile.create_post`
  ends `self_reported` at the debut, as Gmail (F1 §4b), with no account; (a) — store a token that
  can write and rely on the port sending `GET` only — would reverse D1 for one provider. Google
  also grants the Business Profile API per project on request (to check), which may not arrive
  before the end of December.
- **D9: URL inspection** (is a page indexed) is a `POST` in Search Console's API (to check), which
  the port refuses (F1 §4). Proposed: not at the debut.
