# LEV-002b — Action and approval API (spec)

- Status: **Agreed for implementation** (Brief 22). Code changes that deviate from this file
  change this file first, in a docs PR.
- Sources: blueprint `docs/LEVYRAIL_FINAL_VI.md` §3, §4, §5.1, §7; ADR-001 §2, §3, §5, §7, §9,
  §10; ADR-001a; ADR-002 (dashboard uses the generated client).
- Built on the LEV-002a data layer (`packages/db/src/actions/*`, #58/#59): `openWorkflow`,
  `proposeAction`, `decideApproval`, `cancelAction`, `readReceipt`. The routes are thin: they
  authenticate, validate, call one of these inside `withOrg(db, key.orgId, …)` and map the
  result. No new table or migration.

## 1. Common rules

1. **Authentication.** `Authorization: Bearer <api key>` (existing `requireScope`). Missing or
   invalid key → `401 unauthorized`.
2. **Principal from the key, never from the body** (CLAUDE.md rule 2, ADR-001 §2). `org_id` is
   the key's org (the client org); `agent_id` or `user_id` is the key's principal. Request bodies
   carry no `org_id`, `client_id`, `agent_id` or `user_id`; such fields are rejected as unknown
   (`400 validation_failed`, schemas are `.strict()`).
3. **Key kind.** _Agent key_ = `agent_id` set; _human key_ = `user_id` set (ADR-001 §10). A
   route that needs the other kind → `403 wrong_principal_kind`, checked **after** the scope.
   Tax-era keys (neither set) never pass an action route.
4. **Tenant.** Every id in a path or body is looked up under the key's org through RLS. An id of
   another org, or one that does not exist → `404 not_found`; the two cases are indistinguishable.
   Same org but another agent's workflow or action (agent keys) → also `404 not_found`.
5. **Idempotency.** Routes that create a resource from agent input require `Idempotency-Key`
   (RFC 9651 string, `parseIdempotencyKey` from contracts). The key is scoped to
   `(org, agent, route)` and stored on the resource itself (ADR-001 §5); the fingerprint covers
   only the stable input (ADR-001 §5, implemented in `openWorkflow` / `proposeAction`).
   - first request → `201` + body;
   - same key, same fingerprint → `200` + **the same body** as the 201 (byte-equal JSON after
     JCS). Response bodies of create routes therefore hold only fields fixed at creation;
     current status is read with `GET`;
   - same key, other fingerprint → `409 idempotency_key_mismatch`, nothing written.
     Decision and cancel are idempotent by their natural key (the action); they take no
     `Idempotency-Key` and ignore one if sent.
6. **Errors.** RFC 9457 `application/problem+json`, built with `problem()` from contracts. Map
   from `ActionError.code` in one place (`apps/api/src/problems.ts`), never by message text.
7. **JSON.** `snake_case`. Times are RFC 3339 UTC strings. Money is a **string** of integer
   micro-units (§4.2), never a JSON number. Ids are UUID strings.
8. **Body limits.** `title` 1–500 characters, `content` 1–200 000 characters (after NFC/LF
   normalisation), body ≤ 512 KiB → otherwise `400 validation_failed` (`413` is not used).

## 2. Routes

Scopes are the LEV-002 scopes of ADR-001 §10. "Kind" is the key kind of §1.3.

| Route                                     | Kind  | Scope              | Idempotency-Key | Function                    |
| ----------------------------------------- | ----- | ------------------ | --------------- | --------------------------- |
| `POST /v1/workflows`                      | agent | `workflows:write`  | **required**    | `openWorkflow`              |
| `POST /v1/actions`                        | agent | `actions:write`    | **required**    | `proposeAction`             |
| `GET /v1/actions/{id}`                    | any   | `actions:read`     | –               | `readReceipt` (status part) |
| `GET /v1/actions/{id}/receipt`            | any   | `receipts:read`    | –               | `readReceipt`               |
| `POST /v1/actions/{id}/cancel`            | any   | see §2.5           | not used        | `cancelAction`              |
| `POST /v1/approvals/{action_id}/decision` | human | `approvals:decide` | not used        | `decideApproval`            |

### 2.1 `POST /v1/workflows` — open a run (blueprint §3 step 1)

Request:

| Field     | Type | Notes                                            |
| --------- | ---- | ------------------------------------------------ |
| `site_id` | uuid | Target site; must belong to the key's org (§1.4) |

Model-operation parameters join this body in LEV-004 (and then the fingerprint, ADR-001 §5).

Response `201` / `200` (replay):

| Field         | Type   | Notes                                       |
| ------------- | ------ | ------------------------------------------- |
| `workflow_id` | uuid   |                                             |
| `site_id`     | uuid   |                                             |
| `post_id`     | string | WordPress post id of the draft handed to it |

| Status | Problem / case                                                   |
| ------ | ---------------------------------------------------------------- |
| 201    | created, one draft assigned                                      |
| 200    | replay                                                           |
| 400    | `validation_failed`, `idempotency_key_missing`                   |
| 401    | `unauthorized`                                                   |
| 403    | `forbidden_scope`, `wrong_principal_kind`                        |
| 404    | `not_found` (site)                                               |
| 409    | `idempotency_key_mismatch`, `no_draft_available` (pool is empty) |

### 2.2 `POST /v1/actions` — propose `cms.publish_post` (blueprint §3 step 3)

Request:

| Field         | Type     | Notes                                                        |
| ------------- | -------- | ------------------------------------------------------------ |
| `workflow_id` | uuid     | A workflow of this agent (§1.4)                              |
| `title`       | string   | §1.8                                                         |
| `content`     | string   | §1.8                                                         |
| `expires_at`  | RFC 3339 | End of the approval offer; `now < expires_at ≤ now + 7 days` |

There is no `type`, `site_id` or `post_id` in the body: the type is fixed by the route and the
target is the workflow's draft. The server reads the draft through `CmsReader` (must still be a
draft), records `draft_version` and `source_draft_digest`, and freezes the snapshot
(`levyrail.cms_publish.v1`, ADR-001 §7).

Response `201` / `200` (replay) — fields fixed at creation only:

| Field             | Type     | Notes                                    |
| ----------------- | -------- | ---------------------------------------- |
| `action_id`       | uuid     |                                          |
| `workflow_id`     | uuid     |                                          |
| `type`            | string   | `cms.publish_post`                       |
| `site_id`         | uuid     |                                          |
| `post_id`         | string   |                                          |
| `snapshot_schema` | string   | `levyrail.cms_publish.v1`                |
| `snapshot_hash`   | string   | 64 hex; what the approver must send back |
| `expires_at`      | RFC 3339 | as stored                                |

| Status | Problem / case                                                                                                                                                               |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 201    | created, authorization `PENDING`                                                                                                                                             |
| 200    | replay (same key, same `workflow_id`/`title`/`content`; `expires_at` is not compared)                                                                                        |
| 400    | `validation_failed`, `idempotency_key_missing`                                                                                                                               |
| 403    | `forbidden_scope`, `wrong_principal_kind`                                                                                                                                    |
| 404    | `not_found` (workflow of another org or another agent)                                                                                                                       |
| 409    | `idempotency_key_mismatch`; `draft_not_editable` (post is no longer a draft); `action_already_open` (another open publish action on this post, partial unique of ADR-001 §4) |
| 422    | `invalid_expiry` (`expires_at` not in the future or beyond 7 days)                                                                                                           |
| 502    | `cms_unavailable` (draft read failed; nothing written, retry is safe)                                                                                                        |

### 2.3 `GET /v1/actions/{id}` — current state

Response `200`:

| Field           | Type            | Notes                                                       |
| --------------- | --------------- | ----------------------------------------------------------- |
| `action_id`     | uuid            |                                                             |
| `workflow_id`   | uuid            |                                                             |
| `type`          | string          |                                                             |
| `site_id`       | uuid            |                                                             |
| `post_id`       | string          |                                                             |
| `status`        | object          | `authorization`, `execution`, `verification` (enum strings) |
| `snapshot_hash` | string          |                                                             |
| `expires_at`    | RFC 3339        |                                                             |
| `closed_at`     | RFC 3339 / null | ADR-001 §3                                                  |

`403 forbidden_scope` · `404 not_found`.

### 2.4 `GET /v1/actions/{id}/receipt` — full receipt

Response `200`: the receipt of §4. `403 forbidden_scope` · `404 not_found`.

### 2.5 `POST /v1/actions/{id}/cancel` — cancel before dispatch (blueprint §4.2)

- Agent key with `actions:write`: only actions it proposed (others → `404`).
- Human key with `approvals:decide`: any action of the org.
- Any other key → `403 forbidden_scope`.

Request: `{ "reason": string | null }` (optional, ≤ 500 characters; stored as the event reason).

Response `200`: `{ "action_id", "authorization_status": "CANCELLED", "cancelled_at" }`, where
`cancelled_at` is the `occurred_at` of the `CANCELLED` event. Repeating the call on a cancelled
action returns `200` with the same body (read from that event), no new event.

| Status | Problem / case                                                                                                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 200    | cancelled now, or already cancelled                                                                                                                                                              |
| 404    | `not_found`                                                                                                                                                                                      |
| 409    | `too_late`: a worker holds the dispatch claim or execution left `NOT_STARTED`/`QUEUED`, or the action ended otherwise (`REJECTED`, `EXPIRED`, `INVALIDATED`, `DENIED`); `detail` names the state |

### 2.6 `POST /v1/approvals/{action_id}/decision` — approve or reject (blueprint §3 step 4)

Request:

| Field           | Type   | Notes                                                   |
| --------------- | ------ | ------------------------------------------------------- |
| `decision`      | enum   | `approve` \| `reject`                                   |
| `snapshot_hash` | string | 64 hex: the hash of the snapshot the approver was shown |

Response `201` (decision recorded) / `200` (same user, same decision, same hash already
recorded):

| Field           | Type     | Notes                       |
| --------------- | -------- | --------------------------- |
| `action_id`     | uuid     |                             |
| `decision`      | enum     |                             |
| `snapshot_hash` | string   |                             |
| `approver`      | object   | `{ user_id, display_name }` |
| `decided_at`    | RFC 3339 |                             |

| Status | Problem / case                                                                                                                                                                                                                                 |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 403    | `forbidden_scope` (agent keys never hold `approvals:decide`, ADR-001 §10), `wrong_principal_kind`                                                                                                                                              |
| 404    | `not_found`                                                                                                                                                                                                                                    |
| 409    | `snapshot_mismatch` (hash differs: **no approval row**, state unchanged); `not_pending` (already decided otherwise, cancelled, invalidated); `action_expired` (offer ended: the action is moved to `EXPIRED` in its own transaction, then 409) |

## 3. Problem types

`type` = `https://levyrail.com/problems/<code>`. Existing codes in `packages/contracts/src/problem.ts`
are reused; **new** codes are added there in LEV-002b.

| Code                       | Status | New? | Used by               |
| -------------------------- | ------ | ---- | --------------------- |
| `validation_failed`        | 400    | no   | all bodies and paths  |
| `idempotency_key_missing`  | 400    | no   | 2.1, 2.2              |
| `unauthorized`             | 401    | no   | all                   |
| `forbidden_scope`          | 403    | no   | all                   |
| `wrong_principal_kind`     | 403    | yes  | 2.1, 2.2, 2.6         |
| `not_found`                | 404    | no   | all routes with an id |
| `idempotency_key_mismatch` | 409    | yes  | 2.1, 2.2              |
| `no_draft_available`       | 409    | yes  | 2.1                   |
| `draft_not_editable`       | 409    | yes  | 2.2                   |
| `action_already_open`      | 409    | yes  | 2.2                   |
| `snapshot_mismatch`        | 409    | yes  | 2.6                   |
| `not_pending`              | 409    | yes  | 2.6                   |
| `action_expired`           | 409    | yes  | 2.6                   |
| `too_late`                 | 409    | yes  | 2.5                   |
| `invalid_expiry`           | 422    | yes  | 2.2                   |
| `cms_unavailable`          | 502    | yes  | 2.2 (retryable)       |
| `internal`                 | 500    | no   | unexpected            |

Note on `idempotency_key_mismatch`. ADR-001 §5 decided `409` for "same key, other payload" and
called the code existing; the existing contracts code is `idempotency_key_reused` with status
`422` (draft-ietf-httpapi-idempotency-key-header §6), used by the tax routes. The action routes
follow ADR-001 (`409`) with the new code `idempotency_key_mismatch`; the tax routes keep
`idempotency_key_reused` until they are archived (LEV-005). `idempotency_key_in_flight` is not
used: the key is stored with the resource in one transaction, so there is no in-flight state.

`ActionError.code` → problem: `not_found` → `not_found`; `forbidden` → `not_found` (§1.4);
`idempotency_conflict` → `idempotency_key_mismatch`; `expired` → `invalid_expiry` in 2.2 and
`action_expired` in 2.6; the others map to the code of the same name. A unique violation on
`actions_one_open_per_post` → `action_already_open`. A `CmsReader` throw → `cms_unavailable`.

## 4. Receipt JSON (`GET /v1/actions/{id}/receipt`)

### 4.1 Shape

```jsonc
{
  "schema": "levyrail.receipt.v1",
  "action_id": "…",
  "workflow_id": "…",
  "type": "cms.publish_post",
  "target": { "site_id": "…", "post_id": "42", "draft_version": "2026-11-24T10:00:00" },
  "snapshot": {
    "schema": "levyrail.cms_publish.v1",
    "hash": "<64 hex>",
    "content": {/* the canonical snapshot object of ADR-001 §7 */},
  },
  "authorization": {
    "status": "AUTHORIZED",
    "expires_at": "…",
    "approval": {
      // null until decided
      "decision": "approve",
      "snapshot_hash": "<64 hex>",
      "approver": { "user_id": "…", "display_name": "…" },
      "decided_at": "…",
    },
  },
  "execution": {
    "status": "UNKNOWN",
    "closed_at": null,
    "manual_check_required": true, // execution UNKNOWN and no open reconcile job
    "attempts": [{ "attempt_no": 1, "started_at": "…", "outcome": null }],
  },
  "verification": {
    "status": "NOT_CHECKED",
    "results": [], // filled from verification_results in LEV-003
  },
  "cost": {
    "currency": "USD",
    "lines": [
      {
        "kind": "publish",
        "operation_id": null,
        "cost_status": "NOT_APPLICABLE",
        "amount": { "state": "not_applicable", "note": "no_per_publish_fee" },
      },
      // generation lines (LEV-004):
      // { "kind": "generation", "operation_id": "…", "cost_status": "PENDING",
      //   "amount": { "state": "pending", "reserved_micros": "120000" } }
      // { "kind": "generation", "operation_id": "…", "cost_status": "METERED",
      //   "amount": { "state": "known", "amount_micros": "8341", "basis": "provider_usage" } }
    ],
    "total": { "state": "known", "amount_micros": "0" },
  },
  "events": [
    {
      "seq": 1,
      "axis": "authorization",
      "from": "PENDING",
      "to": "AUTHORIZED",
      "actor": { "kind": "user", "id": "…" },
      "source": "approval",
      "reason": null,
      "occurred_at": "…",
    },
  ],
}
```

### 4.2 Rules

1. **Four axes, separate objects.** `authorization`, `execution`, `verification`, `cost` each
   have their own status; none is derived from another (F01).
2. **Money.** `*_micros` fields are JSON **strings** matching `^-?[0-9]+$`, integer micro-units
   (1e-6) of `cost.currency`, produced from `bigint` with `packages/money`. A JSON number in any
   money field is a contract violation (schema test).
3. **Pending is never 0.** `amount` is a tagged union on `state`:
   - `known` — `amount_micros` (string), `basis`: `provider_usage` (METERED) or
     `provider_billing` (RECONCILED, with `level`, e.g. `project_period`);
   - `pending` — **no** `amount_micros`; optional `reserved_micros` (the cap held);
   - `not_applicable` — `note` (`no_per_publish_fee`).
     `total` is `{ "state": "pending", "known_micros": "…" }` as soon as one line is pending, and
     `{ "state": "known", "amount_micros": "…" }` only when every line is `known` or
     `not_applicable`. A `known` zero is allowed only when every line is `known` with zero or
     `not_applicable` (the LEV-002b case).
4. **Events.** All rows of `action_events` in `seq` order, each with `actor` (`kind`: `user`,
   `agent`, `system`; `id` or null), `source`, `reason`, `occurred_at`. Append-only: a later
   receipt is the earlier one plus events.
5. **Approver identity** = `users.id` and `users.display_name` of `approvals.approver_user_id`
   (F06).
6. In LEV-002b, `verification.results` is always `[]`, `cost.lines` holds the one `publish`
   line, `attempts[].outcome` is null unless set by LEV-003.

### 4.3 Public receipt allowlist (implemented in LEV-005, fixed now)

The public projection is built by **copying allowlisted fields**, never by deleting fields from
the private receipt.

| Allowed in the public receipt                                                                                   | Never public                                                                                           |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `schema` (`levyrail.public_receipt.v1`), `action_id`, `type`                                                    | `org_id`, `client_id`, `agent_id`, `workflow_id`, `site_id`, `user_id`, key ids                        |
| site public host (from `cms_sites.base_url`, host only), `post_id`, published `link` from verification evidence | `credential_ref`, any credential, request headers                                                      |
| `snapshot.hash`, `snapshot.schema`, snapshot `title`                                                            | snapshot `content` body (the public article is linked instead), `draft_version`, `source_draft_digest` |
| `authorization.status`, `approval.decision`, `approval.decided_at`, `approved_by: "client_approver"`            | approver `display_name`, `user_id`; idempotency keys, fingerprints                                     |
| `execution.status`, `closed_at`, number of attempts, each attempt `started_at` and `outcome`                    | HTTP status, `error_class`, raw CMS responses                                                          |
| `verification.status`, each result: `check`, `result`, `fetched_at`, checked URL, matched hashes (yes/no)       | raw response bodies, IPs, redirect internals                                                           |
| `cost.currency`, each line `kind`, `cost_status`, `amount` (§4.2), `total`                                      | `provider_request_id`, raw usage, price table internals, reservation ids, budget limits                |
| events: `seq`, `axis`, `from`, `to`, `actor.kind`, `source`, `reason` (enumerated codes only), `occurred_at`    | `actor.id`, free-text reasons (cancel `reason` entered by a person), event `data`                      |

## 5. OpenAPI

- **Schemas** (zod, `.strict()`) in `packages/contracts/src/action-api.ts`: request and response
  of §2, `ActionReceipt` and `MoneyAmount` of §4, exported from the package index.
- **Document** built in `apps/api/src/openapi.ts` (existing generator: `z.toJSONSchema` of the
  contracts schemas plus hand-written `paths`), written to **`apps/api/openapi.json`** by
  `pnpm --filter @levyrail/api openapi`. The file is checked in; the dashboard generates its
  client from it (ADR-002).
- **Tests** in `apps/api/test/`:
  1. existing: `openapi.json` equals what the generator produces (stale file fails CI);
  2. new `openapi-routes.test.ts`: the set of `(method, path)` registered on the Hono app under
     `/v1/` equals the set in `paths` (path params normalised `{id}` ↔ `:id`), and each route's
     `security` scope equals the scope enforced by its `requireScope`;
  3. every documented problem response of an action route lists only codes of §3;
  4. a schema test: every `*_micros` property in the generated JSON Schema is `type: string`.

## 6. Tests

### 6.1 agentA (`apps/api/test/actions-api.test.ts`, `app.request`, PGlite + real-Postgres group)

Two orgs (A, B), two sites each, agent and human keys for both. Cases of Brief 22 A4: missing
scope → 403; B's key on A's action, receipt and decision → 404; replay → same body, no new
row; same key other payload → 409; agent key on decision → 403; old `snapshot_hash` → 409 and
no approval row; cancel after claim → 409 `too_late`; receipt pending cost is not `"0"` and
money fields are strings (serializer unit test with a pending generation line).

### 6.2 agentB (`tests/adversarial/api-*.test.ts`, each with two tenants and two sites)

| File                           | Blueprint §7 case                                          | Must show                                                                                                                                                          |
| ------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `api-idempotency.test.ts`      | "Hai request mở cùng một workflow", "Cùng idempotency key" | concurrent same-key `POST /v1/workflows` and `/v1/actions`: one resource, identical bodies; other payload → 409; key of agent A1 reused by agent A2 is independent |
| `api-tenant-isolation.test.ts` | "Tenant A có ID tài nguyên của tenant B"                   | every route with B's ids under A's key → 404 with an identical body to a random id; `site_id`/`workflow_id` of B in a body → 404; no write in B                    |
| `api-approval-binding.test.ts` | "Payload, draft hoặc target đổi sau duyệt"                 | decision with a stale hash → 409, no approval; draft edited after approval → receipt shows `INVALIDATED` with reason                                               |
| `api-authz.test.ts`            | (ADR-001 §10)                                              | each route × each missing scope → 403; agent key on decision and human key on create → 403; tax-era key → 403                                                      |
| `api-cancel-race.test.ts`      | §4.2 cancel vs claim                                       | cancel concurrent with `claim_jobs`: exactly one of {cancelled, dispatched}; after claim → 409 `too_late`                                                          |
| `api-receipt.test.ts`          | F01, §5.2 display                                          | four axes present and independent; money fields strings; no pending amount rendered `"0"`; events in `seq` order                                                   |
| `api-expiry.test.ts`           | "Approval hết hạn khi còn giữ chỗ" (approval part)         | decision after `expires_at` → 409 `action_expired`, receipt `EXPIRED`, no job                                                                                      |

## 7. Not in LEV-002b

Worker loop and CMS writes (LEV-003), verifier and `verification_results` (LEV-003), budgets,
reservations, usage and the model gateway (LEV-004), the public receipt route (LEV-005; only
the allowlist is fixed here), dashboard sessions and login (LEV-005/LEV-006), re-verify route.
