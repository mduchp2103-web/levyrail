# ADR-038 — A list of the session's sites

- Status: **Proposed** on 25/12/2026; needs maintainer approval. §6 lists the points that need a
  maintainer decision. A January item; nothing in it is part of the 28/12 release.
- Date: 2026-12-25
- Ticket: site names in the dashboard (levyrail-ops #4, 8056128227, 8056192430 and 8056319454) ·
  hard rules 2, 8 and 16
- Amends, once accepted:
  - api-spec §2 (the route table: one row, `planned` until the route is live), §6.1 (the
    credential table: one session-only row, and the sentence under it that lists the `GET` routes
    needing `X-CSRF-Token` gains `/v1/sites`) and §6 (a new section for the read). The OpenAPI entry
    is `planned`, with `x-levyrail-audience: dashboard`;
  - ADR-017 §2.2: the read joins the `viewer` row, whose "every `GET` a session may read today"
    does not cover a later route. ADR-017's header gains "Amended by ADR-038", and the route PR
    adds the route to the role test's table (else it defaults to `owner`).
- Owner of what follows:
  - **C3:** this ADR, the spec, the contract and the OpenAPI;
  - **C1:** `listSites(tx, orgId)` in `packages/db` (or C2 with C1's review), §3;
  - **C2:** the route (C3 writes its spec and contract);
  - **C4:** the route's line in the tenant sweep of `tests/critical/tenant-leak.test.ts`;
  - **C5/C8:** the pages that show a site.
- Gates: C14 for this ADR and the contract; the route PR touches `packages/db`, so C4 gates it
  (mixed, rule 15).

## 1. Context

The dashboard shows a site as its UUID on Approvals and on the action page (C12's January point 1).
No read lists the sites: `openapi.json` has no `/v1/sites`, and `/v1/connectors/accounts` does not
cover WordPress sites. The receipt's `target` of a `cms_post` has a `host` (spec §4.9): the site's
public host as signed, never recomputed from `base_url` (ADR-018a §2.5). That exists only once an
action has a receipt, and only for a public host, so Approvals and an open action have nothing to
show.

A site is a row of `cms_sites`: `id`, `org_id`, `kind` (only `wordpress`), `base_url` (stored check
`^https://[^/?#]+(/[^?#]*)?$`, unique per org), `credential_ref` and `created_at`. Its RLS is
`app_org_visible(org_id)`, which is true for the session's org **and** for an org whose
`parent_org_id` is the session's org (0155). A session is bound to one org (spec §6.3a). There is no
label column and no sandbox mark (ADR-014 leaves that to a later ADR).

## 2. Decision

### 2.1 `GET /v1/sites` (new)

- **Credential:** session only, with the CSRF header as on every session read that lists the
  tenant's resources (`GET /v1/api-keys`, `/v1/clients`, `/v1/members`, `/v1/webhooks/endpoints`,
  spec §6.1; §6 point 3). An agent key is
  `403 wrong_principal_kind`, a person's key `403 session_required`, a cookie with a key
  `400 ambiguous_credentials`, no session `401`. Minimum role `viewer` (ADR-017 §2.2), so
  `insufficient_role` does not apply; a locked account is `403 account_locked`.
- **Scope:** the sites whose `org_id` is the session's org, pinned in the query on top of RLS
  (§3): an account org never lists its clients' sites, nor a client the account's (rule 2). Any query
  parameter is `400 validation_failed`; nothing names an org, a client or a site.
- **Answer:** `200 { "data": [Site], "more": boolean }`, newest first (`created_at` desc, then `id`),
  at most 100 entries as the other capped lists (§1.9); `more` is `true` when the org has more. The
  read is bounded (`LIMIT 101`). `Cache-Control: no-store`. `Site` is
  `{ "id", "kind", "url_host", "created_at" }`:
  - `kind`: `"wordpress"`.
  - `url_host`: WHATWG `new URL(base_url).host`, as `cmsSiteSealBinding` already computes it: lower
    case, an IDN as its A-label, the default port dropped, an IPv6 literal in brackets. It is
    `null` when `base_url` does not parse, has userinfo (`@`), or is the erasure placeholder
    (`erased.invalid`); the entry is still listed, so one bad row never fails the list. Never the
    path, the query, the scheme, userinfo or `credential_ref`. Two sites of one org may share a
    host (`UNIQUE(org_id, base_url)` allows other paths), so `url_host` is a display value and `id`
    the key.
  - `created_at`: RFC 3339.
  - Later fields (a label, a sandbox mark) are additive (§1.9).
- **Errors:** as above; `429` and `503` as for every session read (§6.5). An org with no site
  answers `200` with `"data": []`.

### 2.2 The display

The dashboard reads the list once per page and shows `url_host` where it now shows a site's UUID.
A site id that is not in the answer (another org's, beyond the first 100, or with `url_host`
`null`) is shown as the UUID, never as an error. The receipt page keeps the receipt's own signed
`host`; `url_host` is for the pages before a receipt exists, and may differ from it (a port, a
non-public host).

## 3. Database

No migration. `listSites(tx, orgId)` in `packages/db` reads `cms_sites` as `levyrail_app` under the
credential's tenant and adds `WHERE org_id = $orgId`, as `listConnectorAccounts` does: RLS alone
would also show a child org's rows. It selects `id`, `kind`, `base_url` and `created_at` only;
`credential_ref` is never selected, and the host is taken on the server.

## 4. What does not change

`cms_sites` and how a site is added (the operator, or the seal script); every route that takes a
`site_id`; the receipt and its signed `host`.

## 5. Tests

Two orgs, each with two sites, and an account with two clients (rule 16):

1. Org A's session lists exactly org A's sites, org B's exactly org B's. A session switched to the
   other client lists that client's only; an account-org principal (a fixture with
   `parent_org_id`) lists none of its clients' sites, and a client none of the account's.
2. `url_host` vectors: upper case → lower case; an IDN → its A-label; `:443` dropped, `:8443` kept;
   an IPv6 literal with brackets; a path and a query never appear; userinfo, an unparsable value and
   an erased row give `null` and the entry is listed; no answer has `credential_ref`.
3. Two sites of one org with the same host and different paths: two entries, one `url_host`.
4. An agent key `403 wrong_principal_kind`, a person's key `403 session_required`, cookie and key
   `400 ambiguous_credentials`, no session `401`, no CSRF header `403 csrf_failed`, any query
   parameter `400 validation_failed`; a `viewer` reads it.
5. 101 sites: 100 entries, newest first, `"more": true`; 100 sites: `"more": false`.
6. An org with no site: `200`, `[]`.
7. C4 adds the route to the tenant sweep of `tests/critical/tenant-leak.test.ts`.

## 6. Points for a maintainer decision

1. **The host only** (proposed), and a `label` column later in one `need-migration` issue if the
   host is not enough; or a label now, which needs a migration (C1).
2. **At most 100 and `more`** (proposed, as the other capped lists; an org has a handful), or
   cursor paging.
3. **CSRF on the read** (proposed, as `GET /v1/clients` and the other listed reads of §6.1), or none, as `GET /v1/agents/verified-rate`.
4. **Session only** (proposed; the dashboard is the reader), or a person's key too.
