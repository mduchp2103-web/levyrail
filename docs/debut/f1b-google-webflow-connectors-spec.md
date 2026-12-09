# Debut feature 1b: Webflow, Search Console and Business Profile read-backs, and the connect buttons

Status: **agreed by the founder (§8); C4 pre-reads §3 and §4.2 (not a merge gate of this docs PR: each slice is a `core` PR for C4); C1 confirms §7 (database).** Owner: C3 (assigned on #278, 7533170019, which moves the connect routes of ADR-011 §6
slice 6 from C1 to C3; C1 keeps the database functions and the worker port, §7). Extends `docs/debut/f1-connectors-spec.md` (F1)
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

| Provider         | What the agent does              | Levyrail reads back           | How the customer connects                          |
| ---------------- | -------------------------------- | ----------------------------- | -------------------------------------------------- |
| Webflow          | updates and publishes a CMS item | the **live** item             | pastes a site token (F1 §5b) or the connect button |
| Search Console   | submits a sitemap                | the sitemap's last submission | the connect button (Google), read-only scope       |
| Business Profile | publishes a post on a location   | nothing at the debut (D8 (b)) | **decision D8** (§8): no read-only scope exists    |

And the connect buttons of ADR-011 §2.5 (`/v1/connectors/oauth/{provider}/start|callback`, today
`planned`) for Notion, Shopify, Webflow and Google (Search Console), built by C3 on C1's flow functions (§7).

## 2. Action types (version 1)

Each is one pure adapter in `packages/connectors-verified` with `modes: ["delegated"]`,
capabilities `execute: false, observe: true, verify: true, report_cost: false`, cost estimate `0`
(F1 §2a), a closed list of error codes (`422 invalid_payload`), `unknown_field` and
`missing_field` as everywhere, and an optional `account`. At the debut (D8 (b)), `business_profile.create_post`
is like `gmail.send_message` (F1 §4b): capabilities `observe: false, verify: false`, an empty plan,
no `account`, always `self_reported`; its "verified by" column is the design for after the debut, once Google grants the API access.

| Type                            | Payload                                                                                                                                         | Target host                    | Verified by (one `GET`)                                                                          |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------ |
| `webflow.publish_item`          | `collection_id`, `item_id` (24 lower-case hex each, to check), `fields` (1 to 50 keys; string, safe integer or boolean, the limits of F1 §4a.4) | `api.webflow.com`              | `GET /v2/collections/{collection_id}/items/{item_id}/live` (primary locale; to check)            |
| `search_console.submit_sitemap` | `site_url` (`sc-domain:<host>` or an `https://` URL prefix ending in `/`), `feedpath` (an `https` URL under that site, ≤ 2048)                  | `searchconsole.googleapis.com` | `GET /webmasters/v3/sites/{site_url}/sitemaps/{feedpath}` (both path-escaped; to check)          |
| `business_profile.create_post`  | `location` (`accounts/<digits>/locations/<digits>`), `summary_sha256` (64 lower-case hex), `topic_type` (`STANDARD`, `EVENT`, `OFFER`)          | `mybusiness.googleapis.com`    | `GET /v4/{location}/localPosts/{post_id}` (`post_id` `^[0-9]{1,30}$`, reported); after the debut |

Codes: Webflow `invalid_collection_id`, `invalid_item_id`, `invalid_fields`; Search Console
`invalid_site_url`, `invalid_feedpath` (not `https`, not under `site_url`, or a fragment);
Business Profile `invalid_location`, `invalid_summary_hash`, `invalid_topic_type`. The text of a
post is never in the payload (F1 §2: the agent sends its SHA-256 of the UTF-8 text).

## 3. What a read must prove (F1 §4a, per provider)

Common to all three: **made after the token** (the provider's stamp compared with the moment the
execution token was issued, at the provider's own precision; an object in the token's own second
or minute ends `unknown` / `same_second_as_token` unless a line below says otherwise), **belongs to
the payload**, **used once** (the `(org_id, provider, object_id)` key of F1 §5a.3). A read that
finds nothing never proves "not written"; 401 is `no_credential`; 403 is `no_credential` except a
Google 403 whose error reason is `rateLimitExceeded`, `userRateLimitExceeded` or `quotaExceeded`,
which is `provider_unavailable` with 429, 5xx and a time-out (`inconclusive`, never `fail`).
**Reasons and the receipt contract.** `pending`, `same_second_as_token` and `no_credential` exist in
the closed `error` list of `ConnectorReadEvidence` (api-spec §4.9). Three are new; each provider's
slice adds its own to that list (contract, OpenAPI, all three generated clients: TypeScript SDK,
web, Python) in the same PR: Webflow `item_not_found` (a `404`) and `not_published` (a null
`lastPublished`); Search Console `malformed` (a count that is not an integer string). Before that
addition a receipt would show them as `unrecognised`, so no adapter emits them before it.

1. **Webflow** (every field name, path and format below: to check). The item body carries no
   collection id, so the parent rests on the path alone:
   the port reads only the payload's `collection_id` and `item_id`, a `404` is `unknown` /
   `item_not_found` (never a pass, never `fail`), and the answer's `id` must equal `item_id`
   (`wrong_parent`). The read is of the default (primary) locale (to check); a field written only
   in another locale is not read, a stated limit of the debut. It is
   neither a draft nor archived (`isDraft`, `isArchived` → `status`); `lastPublished` is not null
   (null is `unknown` / `not_published`) and is after the token (`object_older_than_token`;
   Webflow stamps milliseconds (to check), so the comparison is exact, as Slack's `ts`); every named field of `fields` equals the live
   value by the rules of F1 §4a.4 (`properties`). `object_id = "<item_id>@<lastPublished>"`, as
   Notion's page edit (F1 §4a.5), and the same stated limit (a) applies: fields that already held
   the values plus a publish after the token verify. Evidence: ids, `lastPublished`, status, a
   count of the fields checked; never a field name or value.
2. **Search Console.** The answer's `path` equals `feedpath` (`wrong_parent`); `lastSubmitted` is
   after the token (`object_older_than_token`); `isPending`, a missing `lastDownloaded` or
   `lastDownloaded` earlier than `lastSubmitted` (the status describes an older download) ends
   `unknown` / `pending` (the verifier's next observe reads again); `errors > 0` ends `mismatch` /
   `status`. `errors` and `warnings` come as int64 strings and are parsed strictly (`^[0-9]{1,19}$`,
   else `unknown` / `malformed`). `object_id = "<sha256(site_url ‖ 0x00 ‖ feedpath)>@<lastSubmitted>"`
   (hex; no customer domain in the key or the receipt, and no `|` or `@` of a URL to confuse it).
   Evidence: the three times, `isPending`, the counts of errors and warnings, never the URL. Stated limit: a resubmission of
   the same sitemap by a person after the token passes; Google keeps one record per sitemap.
3. **Business Profile (after the debut, not built now, D8).** The post's `name` is under the payload's `location`
   (`wrong_parent`); `state` is `LIVE` (`PROCESSING` ends `unknown` / `pending`, `REJECTED` ends
   `mismatch` / `status`); `createTime` after the token; the SHA-256 of the returned `summary`
   equals `summary_sha256` (`text`; the port hashes and discards the text, as Slack's, F1 §4b;
   the evidence holds neither the text nor its hash).
   With no reported id the action ends `unknown` / `reported_missing` (no search at the debut).

## 4. Credentials

1. **Webflow.** A **site token** created by the customer with read scopes only (`cms:read`,
   `sites:read`; to check), pasted as F1 §5b. The check before storing is an **allowlist**: one `GET` that
   names the token's own scopes (`/v2/token/introspect`, to check that it answers for a site token
   and in what format) must list scopes that are a subset of {`cms:read`, `sites:read`} and include
   `cms:read`; any other scope, an unknown one included, is `credential_can_write`; and one read of
   the site must answer 200 (`credential_refused`). If introspection does not answer for a site
   token, the check falls back to `read_only_confirmed` alone, as Notion (F1 §5b, D2), and this
   section says so in the slice's PR.
   `host` stays null (one fixed API host). The connect button (§5) asks for the same read scopes;
   the token is checked by the same code. A Webflow OAuth access token is stored only if it does
   not expire and comes with no refresh token (ADR-011 §2.5; to check).
2. **Google (Search Console).** There is no key to paste: Google issues a one-hour access token
   and, only with `access_type=offline` (and reliably only with `prompt=consent`, both sent at
   `start`), a **refresh token**. ADR-011 §2.5 says a slice that meets a refresh token **stops**
   until an amendment decides the refresh, so Search Console needs **ADR-011b** (written by C3, reviewed by C4 as `core`, database part confirmed by C1; §8)
   before any code. Its content, as agreed here:
   - **Storing.** The refresh token is sealed exactly as a connector secret (F1 §5a.2, same AAD,
     `key_id`); the access token of the callback is used for the ownership read below and dropped.
   - **The refresh.** The worker's port exchanges the refresh token for an access token on each
     read with `POST https://oauth2.googleapis.com/token`: the **only** non-`GET` call the port may
     make, to a URL that is a constant of the port (no adapter `operation` or parameter reaches or
     changes it), with the refresh token and the client secret in the form body, no redirect,
     1 MiB, the same time-out. The access token lives in memory for that one read and is never
     stored, logged or put in evidence. This needs the Google client secret in the **worker** too:
     ADR-011 §2.7 ("API only") is amended for that one pair, and C2 adds it to the worker in
     `render.yaml`.
   - **Failures.** Only `invalid_grant` makes the read `no_credential` and marks the account
     `needs_reconnect` (a guarded function, its event in the same transaction, hard rule 3; the
     person reconnects). `invalid_client`, 429, 5xx, a time-out or a lost answer is
     `provider_unavailable`; the exchange is not a mutation of the customer's data and is simply
     made again at the next read.
   - **Rotation.** Google does not rotate refresh tokens today (to check). If an answer carries a
     new refresh token, the slice stops: replacing a sealed secret needs a new guarded function
     (no runtime role writes `connector_secrets`, F1 §5a), a per-account lock against two reads at
     once, and a rule for a lost answer (`needs_reconnect`, never a retry with the old token, hard
     rule 5); ADR-011b decides them before that code.
   - **Scope.** Only `https://www.googleapis.com/auth/webmasters.readonly`; the callback checks the
     granted `scope` lists it and **nothing else** (`scope_refused`), so a grant that can submit a
     sitemap is never stored.
   - **Which site, and proof of it.** `site_url` is in the `start` body (as Shopify's `shop`,
     `sc-domain:<host>` or an `https://` prefix ending in `/`, ≤ 2048) and goes into the flow's
     `host`. In the callback, before storing, `GET /webmasters/v3/sites/{site_url}` with the new
     access token must answer 200 with a `permissionLevel` other than `siteUnverifiedUser`, else
     `credential_refused` and nothing is stored. The account's `host` is that `site_url`; the port
     refuses a payload `site_url` that is not the account's (`account_mismatch`, at propose and at
     read time, F1 §5). The route's provider `google` stores an account of provider
     `search_console`: `connector_exists` and `?connected=search_console` use the account's name.
   - **One site per org** (one live account per org and provider, F1 §5) is too few for an agency
     (hard rule 16): proposed for `search_console` only, one live account per org **and host**
     (D10, C1's index). Then an account of `search_console` is resolved by its `host` =
     the payload's `site_url`, not by "the org's only account" (F1 §5): no live account for that
     site is `no_credential` and nothing is sent; `connector_exists` is judged per (org, host);
     `connector_secret_for` takes the host as a second argument for this provider (§7.1).
3. **Google's review (to check, decision D7).** `webmasters.readonly` is a sensitive scope. Two
   ways before Google verifies the app (weeks): the consent screen in **testing** (only listed test
   users, at most 100, and their refresh tokens expire after 7 days: a weekly reconnect), or in
   **production, unverified** (a warning screen, at most 100 users, refresh tokens do not expire on
   that count). Decided (D7): production, unverified, with the founder's own sites first.

## 5. The connect buttons (ADR-011 §2.5, built by C3)

Routes and answers as api-spec §6.6b, with `webflow` and `google` added to `notion` and `shopify`
(any other `404`; a provider whose environment pair is unset is `404` too, ADR-011 test 9); the
slice's PR updates §6.6b's provider list and ADR-011 §2.5 and §6 in the same change. `start` takes
`{ shop }` for Shopify, `{ site_url }` for Google (§4.2), no body otherwise. The callback stores
nothing that can write (§4), checks the session in the database call that stores the account
(ADR-011 §2.5), and always answers `303`. Error codes after `/connectors?error=` are ADR-011 §2.1's
closed list (`oauth_denied`, `oauth_failed`, `provider_unavailable`, `scope_refused`,
`rate_limited`) plus two this spec adds to it, amending §2.1 in the slice's PR: `connector_exists`
(a live account appeared between `start` and `callback`) and `credential_refused` (§4.1, §4.2). An
invalid, used or expired flow is `oauth_failed`, as for sign-in.
Configuration (C2 names them): `LEVYRAIL_OAUTH_WEBFLOW_CLIENT_ID`, `…_WEBFLOW_CLIENT_SECRET`,
`LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_ID`, `…_GOOGLE_CONNECT_CLIENT_SECRET` (a separate Google
client from sign-in, so the sign-in consent screen never asks for Search Console).

## 6. Tests (written first, red first; providers are fakes behind the injected `fetch`)

1. Each adapter, pure: every code of §2; estimate `0`; plan `["connector_read"]`; target host.
2. Each judge against fakes: pass; each failed check of §3 → `mismatch` with that `failed`;
   `isPending` and `PROCESSING` → `unknown` / `pending`; 401/403, 429, 5xx, time-out; same object
   for a second action → `object_reused`; a Search Console `site_url` that is not the account's
   records **no** request at the fake; a Google 403 with `quotaExceeded` is `provider_unavailable`;
   a sitemap whose `lastDownloaded` is older than `lastSubmitted` is `pending`; an unknown Webflow scope is refused; a Webflow `404` is `item_not_found`, a null `lastPublished` is
   `not_published`, a non-integer `errors` is `malformed` (all `unknown`); with several sites (D10), a payload
   `site_url` of no live account is `no_credential` and sends nothing.
3. Google refresh (after ADR-011b): the port makes exactly one `POST`, to the token host only,
   and no adapter operation can send the token body elsewhere; a refresh answer over 1 MiB or with
   a redirect is `provider_unavailable`; the access token is in no log, row or evidence;
   `invalid_grant` → `no_credential` and the account needs a reconnect (with its event);
   `invalid_client` and 5xx → `provider_unavailable`; a refresh token of org A never reads for org
   B (two tenants, two sites).
4. Connect routes, two tenants (ADR-011 test 8 for each provider): A's flow completed in B's
   browser; a revoked session; a lowered role; a Webflow grant with a scope outside the allowlist
   and a Google grant with any scope beyond `webmasters.readonly` are refused and nothing is
   stored; a Google `site_url` the account only sees as `siteUnverifiedUser`, or not at all, is
   `credential_refused` and nothing is stored.

## 7. What this needs from others (asked on #278 before code)

1. **C1, migration:** `connector_accounts` and `connector_evidence_keys` accept `webflow`,
   `search_console` (`business_profile` only after the debut, D8); `host` required for `search_console` (the
   `site_url`; one live account per org and host (D10), with `connector_secret_for(provider, host)` resolving by
   host for `search_console`); `oauth_flows` accepts `connect` for
   `webflow` and `google` (`host` = the `site_url` for `google`); the two connect
   functions of ADR-011 §2.4 for `connect` (`oauth_begin_connect`, `oauth_complete_connect`, which
   checks the session, the role and the org lock and calls `connect_connector_account` in one
   statement); a `needs_reconnect` mark with its event for §4.2.
2. **C1 confirms the database part of ADR-011b** (refresh tokens, §4.2), which C3 writes and C4 reviews.
3. **C1, worker:** the port's three new reads and the Google refresh, one registry line each.
4. **C2:** the variables of §5 in `render.yaml` (the Google connect pair on the worker too), the Google and Webflow apps in
   `docs/runbook/oauth-apps.md`, and the connect screen's buttons.

## 8. Founder decisions (#278 7535917813, 9 Dec 2026, 01:30 Warsaw: all as proposed)

- **D6: order.** Webflow (paste) → connect buttons (Notion, Shopify, Webflow) → Search Console
  with its Google connect button (after ADR-011b) → Business Profile.
- **D7: Search Console at the debut on an unverified Google app** (production mode, warning screen,
  ≤ 100 users, §4.3); the founder applies for Google's verification.
- **D8: Business Profile (b).** `business_profile.create_post` ends `self_reported` at the debut,
  as Gmail (F1 §4b), with no account and no token that can write; the founder applies for the
  Business Profile API access.
- **D9: URL inspection** (a `POST`, F1 §4) is after the debut.
- **D10: Search Console sites per org.** Several (one live account per org and site); every other
  provider keeps one per org in the beta.
- **ADR-011b** (§4.2) is written by C3 and reviewed by C4; C1 confirms the database part.
