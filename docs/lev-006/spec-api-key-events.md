# LEV-006 — who created and who revoked an API key (issue #191, ADR-005 §2.9)

Spec and tests before code (hard rule 8). Asked by C2 for the self-service key routes
(`GET/POST /v1/api-keys`, `POST /v1/api-keys/{id}/revoke`). One migration, written by C1.
ADR-005 §2.9 decides the behaviour; this file decides where each part lives in the database.

What ADR-005 §2.9 requires of the database:

- every create and every revoke writes an `auth_events` row **with the user (the actor), in the
  same transaction** (hard rule 3);
- at most `LEVYRAIL_FREE_MAX_KEYS` (default 10) unrevoked keys per org → `409 key_limit_reached`;
- a human key belongs to the session's user; a key of another org is a generic `404`.

## 1. Schema

- `api_keys.created_by_user_id uuid NULL` → `users(id)`. Null for every existing row and for keys
  made by scripts (seed, tests). Immutable.
- `api_keys.revoked_by_user_id uuid NULL` → `users(id)`. Null while the key is live, and for a
  revocation with no person behind it (script, operator). Set only together with `revoked_at`.
- CHECK `api_keys_revoker_needs_revocation`: `revoked_by_user_id IS NULL OR revoked_at IS NOT NULL`.
- Both columns: same-tenant trigger (`check_refs_same_org`), as for `user_id` (hard rule 2).
- `guard_api_keys` (replaced): the only change is still one revocation through
  `revoke_api_key`; `created_by_user_id` never changes; `revoked_by_user_id` may go from null to
  a value only in that same update.
- No new table, so no new RLS policy; `api_keys` keeps its policy. Nothing is granted to any role
  beyond what it has (the app role already has `SELECT, INSERT` on `api_keys`).

## 2. A key created by a person

BEFORE INSERT trigger `api_keys_created_by` (runs for rows with `created_by_user_id` not null;
rows without it behave exactly as today):

1. **Own org only.** `org_id` must be `app_current_org_id()`. A parent agency cannot mint a key
   in its client's org through this path (ADR-005 §2.9: "keys of the session's org").
   Otherwise SQLSTATE `42501`.
2. **A human key is the creator's.** If `user_id` is not null it must equal
   `created_by_user_id`. Otherwise `42501`.
3. **The limit.** The transaction must carry the setting `levyrail.max_live_keys` (set by
   `createApiKey` from the API's configuration; an integer from 1 to 1000). Missing or unreadable
   → the insert is refused (`22023`): no silent "no limit". The trigger locks the org's row in
   `organizations` (`FOR NO KEY UPDATE`: a row lock, not an advisory lock), counts the org's keys
   with `revoked_at IS NULL`, and raises SQLSTATE **`LRK01`** (`key limit reached`) when the
   count is already at the limit. The lock is held to commit, so two concurrent creates at
   limit − 1 give exactly one key.

The limit is configuration of the API (an environment variable), so it reaches the database as
a value, like the daily action quota (`takeActionQuota(tx, limit)`, 0029). It is read only by
this trigger; a key made without `created_by_user_id` (scripts) is not limited, as today.

## 3. Events

Written by SECURITY DEFINER trigger functions on `api_keys` (the app role cannot insert into
`auth_events`), in the transaction of the change:

- AFTER INSERT → `auth_events (kind 'api_key_created', org_id, api_key_id, user_id =
created_by_user_id, occurred_at = created_at)`. For every key, also one made by a script
  (then `user_id` is null).
- AFTER UPDATE when `revoked_at` goes from null to a value → `'api_key_revoked'` with `user_id =
revoked_by_user_id`, `occurred_at = revoked_at`.
- The existing `api_key_events` row `revoked` is still written by `revoke_api_key` (its tests
  and readers do not change). `auth_events` is the account's audit trail; `api_key_events` stays
  as it is until someone removes its readers.

## 4. Functions

- `revoke_api_key(key_id uuid, at timestamptz, by_user uuid)` — new three-argument form, app role
  only. As the existing one, plus: `by_user` (may be null) is stored in `revoked_by_user_id`;
  when not null it must be a user of the key's org (same-tenant trigger). The existing
  two-argument form stays and calls the new one with null, so no caller or test changes.
- **Visibility is unchanged** (`app_org_visible`): an agency user may revoke a client's key, as
  today. The route decides whether to offer that (ADR-005 §2.9 lists keys "of the session's
  org"); a key that is not visible raises `no_data_found` → generic `404`.
- `already_revoked` changes nothing and writes no event (unchanged).

## 5. TypeScript (`packages/db/src/api/keys.ts`)

- `createApiKey(db, orgId, scopes, options)`: `options.createdBy?: { userId: string;
maxLiveKeys: number }`. Both or neither (one type), so a caller cannot name a creator and
  forget the limit. With it, the function sets the transaction-local setting and inserts with
  `created_by_user_id`. `LRK01` becomes a typed error `ApiKeyLimitError` (the route answers
  `409 key_limit_reached`). Must run inside `withOrg(orgId)`.
- `revokeApiKey(db, keyId, at?, options?: { revokedByUserId?: string })`: additive.
- `listApiKeys` is not part of this slice (a read of existing columns; C2's route can select
  through the existing policy, or ask for a helper).

## 6. Tests (new file `packages/db/test/api-key-events.pg.test.ts`, real PostgreSQL, tenants A and B, an agency parent with a client)

1. A key created by a person: one `api_key_created` event with that user, the key's org and id,
   in the same transaction (rolled back together with the insert).
2. A script key (no creator): created as today, one event with `user_id` null; existing
   `createApiKey` callers unchanged.
3. Revocation by a person: `revoked_by_user_id` stored, one `api_key_revoked` event with the
   user and `occurred_at = revoked_at`, the `api_key_events` row still there; `already_revoked`
   writes nothing more. Two concurrent revocations: one event.
4. Limit: with limit 3, the fourth live key is `ApiKeyLimitError` (`LRK01`) and writes nothing;
   after one revocation a new key is accepted; revoked keys do not count; tenant B's keys do
   not count for A; script keys count as live keys but are themselves never refused.
5. Concurrency: N concurrent creates at limit − 1 → exactly one key, the others `LRK01`, never
   a deadlock or a serialization error surfaced as success.
6. Missing or invalid `levyrail.max_live_keys` with a creator → refused, nothing written (0,
   negative, text, 1001).
7. Tenant: creator of another org refused; revoker of another org refused; a parent agency
   cannot create in its client's org with a creator (own-org rule) but its revocation of a
   client's key behaves as before; A cannot see or revoke B's key (`no_data_found`).
8. A human key with a creator must be the creator's own (`user_id = created_by_user_id`).
9. Guard: `created_by_user_id` and `revoked_by_user_id` cannot be changed by a direct update,
   by the app role or the owner; a revoker cannot be set without a revocation.
10. The app role still cannot insert into `auth_events`; the event functions are not callable
    (trigger functions) and pin `search_path` with `pg_temp` last.
11. Existing suites (`api-keys`, `sessions`, critical, adversarial) pass unchanged.

## 7. Open points for C2 (answer on #191; none blocks the migration)

1. `auth.keyId = ""` for a session: C1 proposes `string | null` in the principal type instead of
   an empty string.
2. Whether the revoke route lets an agency user revoke a client's key (the database allows it,
   as before).

## 8. Notes from the independent review of the code (no behaviour change)

- **Not a boundary against the app role.** The app role names the limit and may insert a key
  without a creator, so the limit and the attribution hold for honest API code only. They are a
  product rule (ADR-005 §2.9), not a security control; tenant isolation does not depend on them.
- **Same-org checks are inline and stricter than `check_refs_same_org`:** creator and revoker are
  users of the key's own org, with no exception for a parent agency. So an agency's revocation
  of a client's key carries no revoker (open point 2 of §7 decides whether the route offers it;
  if it does, the revoker rule is widened in a later migration).
- **READ COMMITTED only** for a key with a creator (REPEATABLE READ and SERIALIZABLE are refused):
  the count must see keys committed since the transaction began.
- **Lock order:** the `organizations` row, then `api_keys` rows. A transaction that creates a key
  with a creator and also revokes a key must create first.
- **Event times** are `created_at` and `revoked_at` of the key, which the API supplies (as for
  `api_key_events` since 0011). A key inserted already revoked (scripts only) gets its
  `api_key_created` event and no `api_key_revoked` event.
- **Follow-up from the C4 review of #344 (not done in 0033):** for an audit trail the database
  clock is the stronger source. A later migration may write `clock_timestamp()` into
  `auth_events.occurred_at` for key events and keep the caller's `at` for `api_keys.revoked_at`
  only. Until then `occurred_at` equals `created_at` / `revoked_at` as described above.
- **For the routes (C2), also from that review:** the limit and the actor are recorded only when
  the route passes `createdBy` / `revokedByUserId`. The route tests must show that every key
  made through `POST /v1/api-keys` carries the session's user, that the key over the limit is
  `409 key_limit_reached`, and that a revocation through the route names the session's user.
