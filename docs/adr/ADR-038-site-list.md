# ADR-038 — A list of the client's sites

- Status: **Proposed** on 25/12/2026; needs maintainer approval. §6 lists the points that need a
  maintainer decision. A January item; nothing in it is part of the 28/12 release.
- Date: 2026-12-25
- Ticket: site names in the dashboard (levyrail-ops #4, 8056128227, 8056192430 and 8056319454) ·
  hard rules 2, 8 and 16
- Amends, once accepted:
  - api-spec §2 (the route table: one row) and §6 (a new section for the read);
  - ADR-017 §2.2: the read joins the `viewer` row, whose "every `GET` a session may read today"
    does not cover a later route.
- Owner of what follows:
  - **C3:** this ADR, the spec, the contract and the OpenAPI;
  - **C2:** the route (C3 writes its spec and contract);
  - **C1:** a read of the query, which uses no new database object (§3);
  - **C5/C8:** the pages that show a site.
- Gates: C14 for this ADR and the contract; C4 for the route (tenant isolation, core).

## 1. Context

The dashboard shows a site as its UUID: on Approvals, on the action page and on the receipt (C12's
January point 1). No read gives anything else. `openapi.json` has no `/v1/sites`, and
`/v1/connectors/accounts` does not cover WordPress sites.

A site is a row of `cms_sites`: `id`, `org_id`, `kind` (only `wordpress`), `base_url` (https, a
host and an optional path), `credential_ref` and `created_at`. Its RLS is `app_org_visible(org_id)`
and `levyrail_app` may `SELECT` it. A session is bound to one client org (spec §6.3a), and a site
belongs to one org, so "the session's org" is already "the session's client". There is no label
column.

## 2. Decision

### 2.1 `GET /v1/sites` (new)

- **Credential:** session only, audience `dashboard` (SDKs do not expose it). An agent key is
  `403 wrong_principal_kind`, a person's key `403 session_required`. No CSRF header: it is a read
  that lists no tenant (unlike `GET /v1/clients`). Minimum role `viewer` (ADR-017 §2.2).
- **Scope:** the sites of the session's org only, read under the credential's tenant (RLS, rule 2).
  No query parameter names an org, a client or a site.
- **Answer:** `200 { "sites": [{ "id", "kind", "url_host", "created_at" }], "more" }`, oldest first
  (`created_at`, then `id`), at most 500 sites; `more` is `true` when the org has more (§6 point 2).
  `Cache-Control: no-store`.
  - `kind`: `"wordpress"`.
  - `url_host`: the host of `base_url`, lower case, as stored (an A-label, never decoded to
    Unicode), with `:port` only when the port is not 443. Never the path, the query, the scheme or
    `credential_ref`. Two sites of one org may share a host (different paths), so `url_host` is a
    display value and `id` is the key.
  - `created_at`: RFC 3339, as every answer.
- **Errors:** `401` without a session; the two `403` above; `429` and `503` as for every session
  read (§6.5). An org with no site answers `200` with `"sites": []`.

### 2.2 The display

The dashboard reads the list once per page and shows `url_host` where it now shows a site's UUID,
with the UUID kept on the receipt's ID row. A site id that is not in the list (another org's, or
erased) is shown as the UUID, never as an error.

## 3. Database

No migration. The route reads `cms_sites` as `levyrail_app`, whose RLS already keeps it to the
credential's org, and selects only `id`, `kind`, `base_url` and `created_at`; the host is taken from
`base_url` on the server. `credential_ref` is never selected.

## 4. What does not change

`cms_sites` and how a site is added (the operator, or the seal script); every route that takes a
`site_id`; the receipt, which keeps the site's UUID and carries no host.

## 5. Tests

Two orgs, each with two sites, and two clients of one account (rule 16):

1. Org A's session lists exactly org A's two sites; org B's session exactly org B's; a session
   switched to the other client lists that client's sites only.
2. No answer has `credential_ref`, a path, a query or the scheme; a site with a path and one with a
   port other than 443 give the host, and the port only for the second.
3. Two sites of one org with the same host and different paths: two entries, the same `url_host`,
   two ids.
4. An agent key is `403 wrong_principal_kind`, a person's key `403 session_required`, no session is
   `401`; a `viewer` reads it.
5. 501 sites: 500 entries, oldest first, `"more": true`; 500 sites: `"more": false`.
6. An org with no site: `200`, `[]`.
7. The route joins the tenant sweep of `tests/critical/tenant-leak.test.ts`.

## 6. Points for a maintainer decision

1. **The host only** (proposed), and a `label` column later in one `need-migration` issue if the
   host is not enough; or a label now, which needs a migration (C1).
2. **At most 500 sites and `more`** (proposed; an org has a handful), or cursor paging as the
   action list has.
3. **Session only** (proposed; the dashboard is the reader), or a person's key too.
