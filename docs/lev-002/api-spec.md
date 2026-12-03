# LEV-002b — Action and approval API (spec)

- Status: **Agreed for implementation** (Brief 22; revised in Brief 25 after the Codex review
  of #72). Code changes that deviate from this file change this file first, in a docs PR.
- Sources: blueprint `docs/LEVYRAIL_FINAL_VI.md` §3, §4, §5.1, §7; ADR-001 §2, §3, §5, §7, §9,
  §10; ADR-001a; ADR-002 (dashboard uses the generated client).
- Built on the LEV-002a data layer (`packages/db/src/actions/*`, #58/#59): `openWorkflow`,
  `proposeAction`, `decideApproval`, `cancelAction`, `readReceipt`. The routes authenticate,
  validate, call one of these inside `withOrg(db, key.orgId, …)` and map the result. The
  helpers change in LEV-002b where this spec requires it (§1.4 ownership, §1.5 replay order,
  §2.5/§2.6 natural replay, §2.6 expiry), with their own tests. No new table or migration.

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
4. **Tenant and ownership.** RLS (`app_org_visible`) is the second line, not the rule: an agency
   (parent) org sees its client orgs through it. Every lookup therefore uses **exact
   predicates in SQL, in the same transaction as the work**:
   - all keys: `org_id = key.org_id` (equality, not visibility);
   - agent keys, additionally: `agent_id = key.agent_id` for workflows and actions — status
     (2.3), receipt (2.4), cancel (2.5) and propose (2.2, on the workflow);
   - human keys: every action of `key.org_id` (the client org the key belongs to).

   An id of another org, of another agent of the same org (agent keys), or one that does not
   exist → `404 not_found`, and nothing is written. **Agency keys** (a key of a parent org)
   see **no** resource of a client org through these routes: a client's resource requested with
   an agency key → `404`. Agency access to client resources comes with dashboard sessions and
   memberships (LEV-006), not with API keys.
   The 404 body is **generic and identical** in all these cases (§3, "Generic 404").

5. **Idempotency.** Routes that create a resource from agent input require `Idempotency-Key`
   (RFC 9651 string, `parseIdempotencyKey` from contracts). The key is scoped to
   `(org, agent, route)` and stored on the resource itself (ADR-001 §5); the fingerprint covers
   only the stable input (ADR-001 §5, implemented in `openWorkflow` / `proposeAction`).
   - **Order.** Schema validation (400) → key lookup → only for a **new** key: business checks
     (expiry window 422, workflow, draft, pool). A replay is answered from the stored resource
     before any business check, so it returns the original body even after the original
     offer has expired or with a different, syntactically valid `expires_at`
     (`expires_at` is not part of the fingerprint, ADR-001 §5).
   - first request → `201` + body;
   - same key, same fingerprint → `200` + **the same body** as the 201 (byte-equal JSON after
     JCS). Response bodies of create routes therefore hold only fields fixed at creation;
     current status is read with `GET`;
   - same key, other fingerprint → `409 idempotency_key_mismatch`, nothing written.
     Decision and cancel are idempotent by their natural key (the action); they take no
     `Idempotency-Key` and ignore one if sent. They look up the existing record **first**
     (§2.5, §2.6); two concurrent identical requests produce one record and one event.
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

| Field             | Type     | Notes                                                                                                                                                     |
| ----------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action_id`       | uuid     |                                                                                                                                                           |
| `workflow_id`     | uuid     |                                                                                                                                                           |
| `type`            | string   | `cms.publish_post`                                                                                                                                        |
| `site_id`         | uuid     |                                                                                                                                                           |
| `post_id`         | string   |                                                                                                                                                           |
| `snapshot_schema` | string   | `levyrail.cms_publish.v1`                                                                                                                                 |
| `snapshot_hash`   | string   | 64 hex; what the approver must send back                                                                                                                  |
| `expires_at`      | RFC 3339 | as stored                                                                                                                                                 |
| `policy`          | object   | `{ version, decision }`: what the org's policy decided at creation (ADR-008 §2.2); `version` is `null` with no policy; a replay returns the stored values |

| Status | Problem / case                                                                                                                                                                                                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 201    | created: authorization `PENDING` (`REQUIRE_APPROVAL`), `AUTHORIZED` and queued (`ALLOW`) or `DENIED` and closed (`DENY`, not an error; it still counts for the daily quota)                                                                                                                                                          |
| 200    | replay (same key, same `workflow_id`/`title`/`content`; `expires_at` is not compared)                                                                                                                                                                                                                                                |
| 400    | `validation_failed`, `idempotency_key_missing`                                                                                                                                                                                                                                                                                       |
| 403    | `forbidden_scope`, `wrong_principal_kind`                                                                                                                                                                                                                                                                                            |
| 404    | `not_found` (workflow of another org or another agent)                                                                                                                                                                                                                                                                               |
| 409    | `idempotency_key_mismatch`; `draft_not_editable` (post is no longer a draft); `action_already_open` (another open publish action on this post, partial unique of ADR-001 §4); `policy_changed` (the org's policy changed while proposing; decided again once, then refused; nothing written; retryable: send the same request again) |
| 422    | `invalid_expiry` (`expires_at` not in the future or beyond 7 days)                                                                                                                                                                                                                                                                   |
| 502    | `cms_unavailable` (draft read failed; nothing written, retry is safe)                                                                                                                                                                                                                                                                |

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

Order inside one transaction: lock the action (`lockAction`, as `stopBeforeDispatch` does) →
look it up with the §1.4 predicates (404) → if authorization is already `CANCELLED`, return the
body built from the existing `CANCELLED` event (replay) → otherwise `stopBeforeDispatch`. Two
concurrent cancels serialise on the action lock: one appends the event, the other replays it.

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

Order:

1. Look up the action with the §1.4 predicates → `404`.
2. **Existing approval first.** If an `approvals` row exists: same `approver_user_id`,
   `decision` and `snapshot_hash` → `200` with the body built from that row (replay, nothing
   written); otherwise → `409 not_pending`.
3. Authorization not `PENDING` → `409 not_pending`.
4. Offer expired → the helper commits `EXPIRED` in its own transaction and **returns** a typed
   result `{ outcome: "expired" }` (it does not throw: a throw inside `withOrg` would roll the
   expiry back). The route maps it to `409 action_expired` after `withOrg` has committed. A
   new request then reads `EXPIRED`.
5. `snapshot_hash` ≠ the action's → `409 snapshot_mismatch`, nothing written.
6. Insert the approval and events (one transaction). Two concurrent identical decisions: the
   unique `approvals(action_id)` lets one commit; the other gets the unique violation, re-runs
   step 2 and answers `200` replay. One approval, one set of events.

The helper result is a typed union (`recorded` | `replayed` | `expired` | `mismatch` |
`not_pending` | `not_found`), never an exception for these cases.

| Field           | Type     | Notes                       |
| --------------- | -------- | --------------------------- |
| `action_id`     | uuid     |                             |
| `decision`      | enum     |                             |
| `snapshot_hash` | string   |                             |
| `approver`      | object   | `{ user_id, display_name }` |
| `decided_at`    | RFC 3339 |                             |

| Status | Problem / case                                                                                                                                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 403    | `forbidden_scope` (agent keys never hold `approvals:decide`, ADR-001 §10), `wrong_principal_kind`                                                                                                                                                 |
| 404    | `not_found`                                                                                                                                                                                                                                       |
| 409    | `snapshot_mismatch` (hash differs: **no approval row**, state unchanged); `not_pending` (already decided otherwise, cancelled, invalidated); `action_expired` (offer ended: `EXPIRED` is committed first, then 409; a fresh read shows `EXPIRED`) |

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

**Generic 404.** Every `404` of the action routes has exactly this body, whatever the route,
the id or the reason (other org, other agent, agency key, nonexistent):

```json
{
  "type": "https://levyrail.com/problems/not_found",
  "title": "Not found",
  "status": 404,
  "code": "not_found",
  "retryable": false,
  "detail": "The resource does not exist or is not visible to this key."
}
```

No `instance`, no id, no route-specific `detail`. Tests compare the full JSON bodies for "id of
another tenant" and "random id" with `toEqual`.

`ActionError.code` → problem: `not_found` → `not_found`; `forbidden` → `not_found` (§1.4);
`idempotency_conflict` → `idempotency_key_mismatch`; `expired` → `invalid_expiry` in 2.2 and
`action_expired` in 2.6; the others map to the code of the same name. A unique violation on
`actions_one_open_per_post` → `action_already_open`. A `CmsReader` throw → `cms_unavailable`.
An API process with **no** `CmsReader` configured (#237 item 2, decision of 3/12/2026) answers a
new managed proposal `403 execution_mode_not_allowed` with the `detail`
`Managed CMS proposals are not available yet; send execution_mode "delegated".` — not retryable,
nothing written; a replay of a stored proposal still answers from the store.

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
    "reconciliation_pending": false, // UNKNOWN and a reconcile job queued or claimed (ADR-001c §1)
    "manual_check_required": true, // UNKNOWN and no reconcile job left: "cần kiểm tra thủ công"
    "attempts": [{ "attempt_no": 1, "started_at": "…", "outcome": null }],
  },
  "verification": {
    "status": "NOT_CHECKED",
    // the rows cited by the latest verification event, ordered by check then result_id
    // (LEV-003 spec §3); [] before any verification
    "results": [
      {
        "result_id": "…",
        "check": "public_url", // or "rest_readback"
        "result": "pass", // or "fail" | "unknown"
        "checked_at": "…",
        "evidence": {
          /* allowlisted fields only (contracts RestReadbackEvidence / PublicUrlEvidence, LEV-003 spec §3) — never the stored JSON */
        },
      },
    ],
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
6. In LEV-002b, `verification.results` was always `[]`; from LEV-003d it lists the rows cited
   by the latest verification event (§4.1, LEV-003 spec §3). `cost.lines` holds the one `publish`
   line, `attempts[].outcome` is null unless set by LEV-003.

### 4.3 Public receipt allowlist (implemented in LEV-005, fixed now)

The public projection is built by **copying allowlisted fields**, never by deleting fields from
the private receipt.

**Eligibility.** A public receipt exists only for an action that **all** of these hold for:

1. an operator of that client **selected it for publication** (recorded, with user and time;
   the selection table and route come with LEV-005);
2. execution `SUCCEEDED` and verification `VERIFIED`;
3. the `VERIFIED` event rests on a `rest_readback` row and a `public_url` row with
   `result = pass` and `address_class = "public"`. Evidence with `address_class =
"dev_allowed"` (ADR-001b/001c) is never public, and an action whose only passing evidence is
   `dev_allowed` is not eligible.

Anything else → the public route answers the generic 404.

**URLs.** Every URL in the projection (site host, published link, checked URL) is taken from
`public_url` evidence of the eligible run, parsed with the WHATWG URL parser and rebuilt from
`https:` + host + port (if not 443) + path only: no userinfo, no query, no fragment. A URL that
is not `https:` or whose host is not the site's host → the field is omitted.

**Provenance.** A derived field (e.g. "approved by a client approver", attempt count, matched
hashes yes/no, title) is published only when computed from rows of the eligible action that are
themselves allowed (the approval row, `publish_attempts`, `pass` evidence rows). The public
`title` is the snapshot title **and** must equal the title read back in the passing
`rest_readback` evidence (content hash match); otherwise it is omitted.

| Allowed in the public receipt                                                                                      | Never public                                                                                             |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `schema` (`levyrail.public_receipt.v1`), `action_id`, `type`                                                       | `org_id`, `client_id`, `agent_id`, `workflow_id`, `site_id`, `user_id`, key ids                          |
| site public host, `post_id`, published `link` — all from `public` evidence, sanitised as above                     | `credential_ref`, any credential, request headers                                                        |
| `snapshot.hash`, `snapshot.schema`, snapshot `title`                                                               | snapshot `content` body (the public article is linked instead), `draft_version`, `source_draft_digest`   |
| `authorization.status`, `approval.decision`, `approval.decided_at`, `approved_by: "client_approver"`               | approver `display_name`, `user_id`; idempotency keys, fingerprints                                       |
| `execution.status`, `closed_at`, number of attempts, each attempt `started_at` and `outcome`                       | HTTP status, `error_class`, raw CMS responses                                                            |
| `verification.status`, each `pass` result: `check`, `result`, `fetched_at`, sanitised URL, matched hashes (yes/no) | raw response bodies, IPs, redirect internals, `dev_allowed` evidence, query strings, fragments, userinfo |
| `cost.currency`, each line `kind`, `cost_status`, `amount` (§4.2), `total`                                         | `provider_request_id`, raw usage, price table internals, reservation ids, budget limits                  |
| events: `seq`, `axis`, `from`, `to`, `actor.kind`, `source`, `reason` (enumerated codes only), `occurred_at`       | `actor.id`, free-text reasons (cancel `reason` entered by a person), event `data`                        |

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

### 6.1 agentA (Claude)

`apps/api/test/actions-api.test.ts` (`app.request`; PGlite for most cases, the real-Postgres
group for concurrency). Fixture: orgs A and B, two sites each, **two agents in org A** (A1, A2),
an agent and a human key per org, and an agency org P with child A and a P key.

- missing scope or wrong key kind → 403; agent key on decision → 403;
- B's key on A's action, receipt and decision → 404 whose JSON equals the 404 for a random id;
- agent A2 on A1's action: status, receipt, cancel → 404 (same body); A1's action unchanged;
- agency key P on A's action → 404 (§1.4);
- replay with the same key and payload → original body, no new row — also after the test clock
  passes the original `expires_at` and with another valid `expires_at`; other payload → 409;
- decision with a stale `snapshot_hash` → 409, no approval row;
- decision after expiry → 409 `action_expired`; a new GET shows `EXPIRED`;
- two concurrent identical decisions → one approval, one `AUTHORIZED` event, both answers
  equal (one 201, one 200) — real Postgres;
- repeated cancel → same body, one `CANCELLED` event; cancel after the claim → 409 `too_late`;
- receipt: money fields are strings; a pending line never shows `"0"` (serializer unit test
  with a pending generation line).

`packages/db/test/actions.test.ts` (helpers changed by this spec): ownership predicates,
expiry returned as a result and committed, replay lookup before business checks, decision and
cancel lookup-first. `apps/api/test/openapi-routes.test.ts`: §5.

### 6.2 agentB (`tests/adversarial/api-*.test.ts`, each with two tenants and two sites)

| File                           | Blueprint §7 case                                          | Must show                                                                                                                                                                                                                                                                   |
| ------------------------------ | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api-idempotency.test.ts`      | "Hai request mở cùng một workflow", "Cùng idempotency key" | concurrent same-key `POST /v1/workflows` and `/v1/actions`: one resource, identical bodies; other payload → 409; key of agent A1 reused by agent A2 is independent; replay after the original expiry → original body; concurrent identical decisions or cancels → one event |
| `api-tenant-isolation.test.ts` | "Tenant A có ID tài nguyên của tenant B"                   | every route with B's ids under A's key → 404 with a body equal to a random id's; `site_id`/`workflow_id` of B in a body → 404; no write in B; second agent of the same org → 404, state unchanged; agency key on a client resource → 404                                    |
| `api-approval-binding.test.ts` | "Payload, draft hoặc target đổi sau duyệt"                 | decision with a stale hash → 409, no approval; draft edited after approval → receipt shows `INVALIDATED` with reason                                                                                                                                                        |
| `api-authz.test.ts`            | (ADR-001 §10)                                              | each route × each missing scope → 403; agent key on decision and human key on create → 403; tax-era key → 403                                                                                                                                                               |
| `api-cancel-race.test.ts`      | §4.2 cancel vs claim                                       | cancel concurrent with `claim_jobs`: exactly one of {cancelled, dispatched}; after claim → 409 `too_late`                                                                                                                                                                   |
| `api-receipt.test.ts`          | F01, §5.2 display                                          | four axes present and independent; money fields strings; no pending amount rendered `"0"`; events in `seq` order                                                                                                                                                            |
| `api-expiry.test.ts`           | "Approval hết hạn khi còn giữ chỗ" (approval part)         | decision after `expires_at` → 409 `action_expired`; a **new** request reads `EXPIRED`; no job                                                                                                                                                                               |

## 7. Not in LEV-002b

Worker loop and CMS writes (LEV-003), verifier and `verification_results` (LEV-003), budgets,
reservations, usage and the model gateway (LEV-004), the public receipt route (LEV-005; only
the allowlist is fixed here), dashboard sessions and login (LEV-005/LEV-006), re-verify route.
