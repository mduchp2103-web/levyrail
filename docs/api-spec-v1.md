# Levyrail API v1 — public contract

- Ticket: LEV-014 (owner C3 Connect). Status: **draft, part 1** (conventions, endpoint index,
  implemented surface). Delegated-mode endpoints are listed as `planned` and get their field-level
  detail in part 2, written from ADR-006 to ADR-008 as they merge.
- **Freeze: 7–8 December 2026** (docs/BETA_SCOPE.md §2). After 8 December this file and
  `apps/api/openapi.json` change only by adding endpoints or optional fields (§1.9). A change of
  meaning goes to `/v2`.
- Machine-readable twin: `apps/api/openapi.json` (OpenAPI 3.1). If this file and the OpenAPI
  document disagree, the contract tests (`tests/contract/**`) fail; neither wins silently.
- Sources: docs/lev-002/api-spec.md (design of the implemented routes), ADR-001, ADR-004b,
  docs/LEVYRAIL_FINAL_VI.md §3–§5, docs/BETA_SCOPE.md.
- Not claimed: this API makes no tax, invoice, legal or compliance statement. Levyrail holds no
  customer funds and no customer passwords or tokens.

## 0. How to read this file

Every endpoint carries one status. The same value is written into OpenAPI as
`x-levyrail-status` on every operation.

| Status        | Meaning                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------- |
| `implemented` | The route exists on `main`, is in `openapi.json` and is covered by a contract test.                              |
| `planned`     | Documented here and in `openapi.json`, but there is no route yet. It answers 404 until its ticket merges.        |
| `internal`    | The route exists but is not part of the beta surface (managed WordPress demo). SDKs and templates do not use it. |

Names, paths and fields of `planned` endpoints are **proposals by C3** until the ADR or spec that
owns them is merged. Where this file and such an ADR differ, the ADR wins and this file is fixed in
the next docs PR (hard rule 8).

## 1. Conventions

### 1.1 Base URL and versioning

All routes are under `https://api.levyrail.com/v1/`. `GET /health` is outside the version and
needs no key. The version in the path changes only for a change of meaning (§1.9).

### 1.2 Authentication

`Authorization: Bearer <api key>`. A key looks like `lr_test_xxxxxxxx_<43 characters>` (test) or
`lr_live_…` (live). Missing, malformed, unknown, revoked or wrongly signed keys all answer
`401 unauthorized` with `WWW-Authenticate: Bearer`; the reason is never revealed.

There are two kinds of key:

| Kind          | Held by                                     | Can                                                                   |
| ------------- | ------------------------------------------- | --------------------------------------------------------------------- |
| **agent key** | An AI agent (or a script acting for it).    | Propose actions, read and cancel **its own** actions.                 |
| **human key** | An approver (a person of the client's org). | Decide approvals, cancel and read **any** action of the client's org. |

A route that needs the other kind answers `403 wrong_principal_kind`, checked after the scope.
Agent keys never hold `approvals:decide`.

### 1.3 Scopes

A key holds a set of scopes; a route needs one. Missing scope → `403 forbidden_scope`.

| Scope              | Allows                                 | Status        |
| ------------------ | -------------------------------------- | ------------- |
| `workflows:write`  | `POST /v1/workflows` (managed demo)    | `internal`    |
| `actions:write`    | propose and cancel (agent keys)        | `implemented` |
| `actions:read`     | read an action's status                | `implemented` |
| `receipts:read`    | read a receipt                         | `implemented` |
| `approvals:decide` | approve or reject; cancel (human keys) | `implemented` |

Scopes for execution tokens, result reports, budget checks, policy, usage and the kill switch are
defined by ADR-006 to ADR-008 and LEV-008, then added here. The tax-era scopes (`quotes:*`,
`connectors:write`, `events:write`, `settings:write`) are not part of v1 and leave with the
archive (LEV-005a).

### 1.4 Tenant scope

The organisation, client and agent (or user) come **only from the key**, never from a request
body or query (hard rule 2). A body that carries `org_id`, `client_id`, `agent_id` or `user_id`
fails as an unknown field (`400 validation_failed`). An id that belongs to another org, to another
agent of the same org (agent keys), or that does not exist answers the **same generic 404**:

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

No `instance`, no id, no route-specific text. Agency (parent-org) keys see no client resource
through these routes.

### 1.5 Data formats

- JSON, `snake_case`. Requests are `application/json`; errors are `application/problem+json`.
- Times: RFC 3339 UTC strings. Ids: UUID strings. Hashes: 64 lowercase hex characters.
- **Money is never a JSON number.** Every amount field is named `*_micros` and is a **string** of
  an integer in micro-units (1e-6) of the stated currency (`^-?[0-9]+$`). A pending amount has no
  `amount_micros` at all, so it can never read as `"0"`. Fractional exact values follow ADR-004b §4
  (`exact: {num, den}`, rounded **up** in `amount_micros`).
- Text is normalised to NFC with LF line ends before length limits apply and before it is hashed.
- **Requests are strict:** an unknown field is `400 validation_failed`. **Responses may gain
  fields** (§1.9): clients must ignore response fields they do not know.

### 1.6 Idempotency

Routes that create a resource require `Idempotency-Key`, an RFC 9651 string of 1–255 printable
ASCII characters, e.g. `Idempotency-Key: "8e03978e-40d5-43e8-bc93-6894a57f9324"`.

| Case                                            | Answer                                                       |
| ----------------------------------------------- | ------------------------------------------------------------ |
| New key                                         | `201` and the body                                           |
| Same key, same stable input                     | `200` and the **same body** as the `201`; nothing is written |
| Same key, other input                           | `409 idempotency_key_mismatch`; nothing is written           |
| Header missing, empty or not an RFC 9651 string | `400 idempotency_key_missing` / `400 validation_failed`      |

A key is scoped to (org, agent, route). A replay is answered from the stored resource before any
business check, so it still returns the original body after the offer has expired. Decision and
cancel are idempotent by their natural key (the action): they take no `Idempotency-Key`.

### 1.7 Errors

RFC 9457 `application/problem+json`. Members: `type` (`https://levyrail.com/problems/<code>`),
`title`, `status`, `code`, `retryable`, optional `detail`, `instance`, `remediation` and
`errors[]` (`{path, message}`, for `validation_failed`). Clients branch on `code`, never on
`title` or `detail`.

| Code                       | Status | Retryable | Meaning                                                           |
| -------------------------- | ------ | --------- | ----------------------------------------------------------------- |
| `validation_failed`        | 400    | no        | Body, path or header is invalid; `errors[]` says where.           |
| `idempotency_key_missing`  | 400    | no        | A create route was called without `Idempotency-Key`.              |
| `unauthorized`             | 401    | no        | No valid key.                                                     |
| `forbidden_scope`          | 403    | no        | The key lacks the scope.                                          |
| `wrong_principal_kind`     | 403    | no        | The route needs the other key kind (§1.2).                        |
| `not_found`                | 404    | no        | Generic 404 of §1.4.                                              |
| `idempotency_key_mismatch` | 409    | no        | Same key, other input.                                            |
| `no_draft_available`       | 409    | no        | `internal`: the managed demo site has no free draft.              |
| `draft_not_editable`       | 409    | no        | `internal`: the target post is no longer a draft.                 |
| `action_already_open`      | 409    | no        | `internal`: another open publish action targets this post.        |
| `snapshot_mismatch`        | 409    | no        | The decision was made on another version of the content.          |
| `not_pending`              | 409    | no        | The action is no longer waiting for a decision.                   |
| `action_expired`           | 409    | no        | The approval offer has ended; the action is now `EXPIRED`.        |
| `too_late`                 | 409    | no        | Cancel after dispatch started; `detail` names the state.          |
| `invalid_expiry`           | 422    | no        | `expires_at` is not in the future or is more than 7 days ahead.   |
| `rate_limited`             | 429    | yes       | Too many requests (`planned`, LEV-008; `Retry-After` in seconds). |
| `internal`                 | 500    | yes       | Unexpected error; no detail is revealed.                          |
| `cms_unavailable`          | 502    | yes       | `internal`: the CMS draft read failed; nothing was written.       |

Codes of delegated mode (policy, budget, execution token, result report, kill switch, quota) are
added with their ADRs. Tax-era codes (`quote_*`, `tax_quote_unavailable`, `idempotency_key_reused`,
…) are not part of v1.

### 1.8 Retrying safely

The `retryable` flag says whether the **same** request may succeed later. A client may resend:

- any `GET`;
- a `POST` that carries an `Idempotency-Key`, after a network error, a timeout or a problem with
  `retryable: true`.

A client must **never** resend a request that changes state and has no idempotency key, and must
not resend after an `UNKNOWN` outcome: an action whose execution is `UNKNOWN` is settled by
read-only reconciliation or by a person, never by repeating the call (hard rule 5). The generated
SDKs implement exactly this rule.

### 1.9 Limits, pagination, and what changes after the freeze

- **Body:** at most 512 KiB; `title` 1–500 and `content` 1–200 000 characters after
  normalisation. Over the limit is `400 validation_failed` (413 is not used).
- **Rate limits and daily quota** (`planned`, LEV-008): per key and per IP; refusal happens before
  any work is done. Headers and the quota endpoint are specified in part 2.
- **Lists** (`planned`): cursor pagination — `limit` (1–100, default 25) and `cursor` in the query;
  the response is `{ "data": [...], "next_cursor": string | null }`. Order is stable (newest
  first, ties by id).

After the freeze, allowed: a new endpoint; a new **optional** request field; a new response
field. Not allowed without `/v2`: removing or renaming a path, method, field or enum value;
adding an enum value; making an optional request field required; changing a type, a format, the
meaning of a status or of a field, or the set of status codes of an operation. A PR that touches
the contract after 8 December carries the label `api-v1-freeze`.

## 2. Endpoint index

`Proposed path` marks a C3 proposal for a `planned` endpoint (§0). The owner decides the final
shape.

| Method and path                                 | Kind    | Scope              | Status        | Owner · source                          |
| ----------------------------------------------- | ------- | ------------------ | ------------- | --------------------------------------- |
| `GET /health`                                   | none    | –                  | `implemented` | C2                                      |
| `GET /v1/actions/{id}`                          | any     | `actions:read`     | `implemented` | C1 · lev-002 §2.3                       |
| `GET /v1/actions/{id}/receipt`                  | any     | `receipts:read`    | `implemented` | C1 · lev-002 §2.4, §4                   |
| `POST /v1/actions/{id}/cancel`                  | any     | see §3.3           | `implemented` | C1 · lev-002 §2.5                       |
| `POST /v1/approvals/{action_id}/decision`       | human   | `approvals:decide` | `implemented` | C1 · lev-002 §2.6                       |
| `POST /v1/workflows`                            | agent   | `workflows:write`  | `internal`    | C1 · lev-002 §2.1 (managed demo)        |
| `POST /v1/actions` (managed `cms.publish_post`) | agent   | `actions:write`    | `internal`    | C1 · lev-002 §2.2 (managed demo)        |
| `POST /v1/actions` (delegated, generic)         | agent   | `actions:write`    | `planned`     | C1 · ADR-006 (§4.1)                     |
| `GET /v1/actions`                               | any     | `actions:read`     | `planned`     | C1 · lev-005 §3.2 (list, filters)       |
| `POST /v1/actions/{id}/execution-token`         | agent   | ADR-006            | `planned`     | C1 · ADR-006, ADR-007 (proposed path)   |
| `POST /v1/actions/{id}/result`                  | agent   | ADR-006            | `planned`     | C1 · ADR-006, ADR-007 (proposed path)   |
| `GET /v1/budget` (check budget)                 | agent   | ADR-006            | `planned`     | C1 · ADR-004, ADR-007 (proposed path)   |
| `GET /v1/policy`                                | any     | ADR-006            | `planned`     | C1 · ADR-006 (read only; proposed path) |
| `POST /v1/kill-switch`, `GET /v1/kill-switch`   | human   | ADR-006            | `planned`     | C1 · LEV-009 (proposed path)            |
| `GET /v1/usage`                                 | any     | LEV-008            | `planned`     | C2 · LEV-008 (usage and daily quota)    |
| Magic link, session, workspace, API keys        | session | ADR-005            | `planned`     | C2 · ADR-005, LEV-006                   |
| `GET /public/receipts/{public_id}`              | none    | –                  | `planned`     | C2 · ADR-005, lev-002 §4.3              |

Out of the beta and **not** in v1: generation routes (`/v1/workflows/{id}/generations`, LEV-004c),
the credential store (LEV-007), billing (LEV-011) and everything tax-related.

## 3. Implemented endpoints

Detail of the design is in docs/lev-002/api-spec.md; the field lists below are the contract.

### 3.1 `GET /v1/actions/{id}` — current state

Scope `actions:read`. Agent key: own actions; human key: every action of the key's org.

| Field           | Type            | Notes                                                              |
| --------------- | --------------- | ------------------------------------------------------------------ |
| `action_id`     | uuid            |                                                                    |
| `workflow_id`   | uuid            | Managed-shape field today; see §4.1.                               |
| `type`          | string          | e.g. `cms.publish_post`                                            |
| `site_id`       | uuid            | Managed-shape field today; see §4.1.                               |
| `post_id`       | string          | Managed-shape field today; see §4.1.                               |
| `status`        | object          | `authorization`, `execution`, `verification` — three separate axes |
| `snapshot_hash` | string          | 64 hex: what an approver must send back                            |
| `expires_at`    | RFC 3339        | End of the approval offer                                          |
| `closed_at`     | RFC 3339 / null | Set only when the action has a final outcome                       |

Status values (each axis stands alone; none is derived from another):

| Axis            | Values                                                                               |
| --------------- | ------------------------------------------------------------------------------------ |
| `authorization` | `PENDING`, `AUTHORIZED`, `DENIED`, `REJECTED`, `EXPIRED`, `CANCELLED`, `INVALIDATED` |
| `execution`     | `NOT_STARTED`, `QUEUED`, `DISPATCHING`, `SUCCEEDED`, `FAILED`, `UNKNOWN`             |
| `verification`  | `NOT_CHECKED`, `VERIFIED`, `FAILED`, `UNKNOWN`                                       |

Answers: `200`, `401`, `403 forbidden_scope`, `404`.

### 3.2 `GET /v1/actions/{id}/receipt` — receipt

Scope `receipts:read`, same visibility as §3.1. Body: schema `levyrail.receipt.v1`
(`ActionReceipt` in OpenAPI). Rules the contract guarantees:

1. **Four axes, four objects:** `authorization`, `execution`, `verification`, `cost`. A receipt can
   show a published action, an unverified URL and a pending fee at the same time.
2. **`VERIFIED` rests on stored evidence** from an independent read (`verification.results[]`,
   each with `check`, `result`, `checked_at` and an allowlisted `evidence` object). HTTP 200 from
   an executor is not verification. Missing evidence is `UNKNOWN`. Evidence never carries URLs
   with userinfo, query or fragment.
3. **Money:** every amount is a tagged object — `known` (`amount_micros`, `basis`), `pending`
   (no amount; optional `reserved_micros`) or `not_applicable` (`note`). `cost.total` is `pending`
   as soon as one line is pending. Pending is never `"0"`.
4. **Events are append-only:** `events[]` in `seq` order, each with `axis`, `from`, `to`, `actor`
   (`kind`: `user`, `agent`, `system`), `source`, `reason`, `occurred_at`. A later receipt is the
   earlier one plus events.
5. **Approver identity** is `{user_id, display_name}` of the person who decided.

Planned additions by ADR-006 to ADR-008 (part 2): `execution_mode` (`managed` | `delegated`) and
`evidence_level` (what supports the verification line, including "self-reported by the
customer"), and the four cost values (estimated, reserved, metered, reconciled) per cost line.

Answers: `200`, `401`, `403 forbidden_scope`, `404`.

### 3.3 `POST /v1/actions/{id}/cancel` — cancel before dispatch

Agent key with `actions:write`: only its own actions. Human key with `approvals:decide`: any action
of the org. Any other key: `403 forbidden_scope`. Body optional: `{ "reason": string | null }`
(≤ 500 characters).

`200` `{ "action_id", "authorization_status": "CANCELLED", "cancelled_at" }`. Repeating the call on
a cancelled action returns the same body and writes no new event. `409 too_late` once a worker
holds the dispatch claim or the action ended otherwise (`REJECTED`, `EXPIRED`, `INVALIDATED`,
`DENIED`); `detail` names the state. Also `401`, `403`, `404`.

### 3.4 `POST /v1/approvals/{action_id}/decision` — approve or reject

Human key with `approvals:decide`.

| Request field   | Type   | Notes                                                   |
| --------------- | ------ | ------------------------------------------------------- |
| `decision`      | enum   | `approve` or `reject`                                   |
| `snapshot_hash` | string | 64 hex: the hash of the snapshot the approver was shown |

`201` when recorded, `200` when the same user already recorded the same decision on the same hash.
Body: `action_id`, `decision`, `snapshot_hash`, `approver {user_id, display_name}`, `decided_at`.

| Status | Code                | When                                                                  |
| ------ | ------------------- | --------------------------------------------------------------------- |
| 409    | `snapshot_mismatch` | The hash is not the action's: no approval is written.                 |
| 409    | `not_pending`       | Already decided otherwise, cancelled or invalidated.                  |
| 409    | `action_expired`    | The offer ended; `EXPIRED` is committed first, a fresh read shows it. |

An approval is bound to the snapshot hash: any change of content, target or draft version before
dispatch makes the action `INVALIDATED` (hard rule 4). Also `400`, `401`, `403`, `404`.

### 3.5 `internal` — managed WordPress demo

`POST /v1/workflows` (`workflows:write`) and `POST /v1/actions` with `workflow_id`, `title`,
`content`, `expires_at` (`actions:write`) are the managed demo (Levyrail publishes to a WordPress
site). They stay in the OpenAPI document tagged `x-levyrail-status: internal` so the routes and the
document agree, but SDKs, the MCP server and templates do not call them. Their behaviour is as in
docs/lev-002/api-spec.md §2.1–§2.2.

## 4. Open points for part 2

C3 cannot write the delegated endpoints from the ADRs yet (none has merged). Each point below is a
decision the owning ADR must take before the freeze; C3's recommendation is given so the ADR can
accept or replace it.

### 4.1 Shape of the generic propose (ADR-006, C1)

Today `GET /v1/actions/{id}` and `POST /v1/actions` are shaped for the managed demo: required
`workflow_id`, `site_id` and `post_id`. A delegated action has none of them. After the freeze a
required field cannot become optional, so the generic shape must be fixed **before 8 December**.
Recommendation: the public `POST /v1/actions` is delegated only, with `execution_mode`, an action
`type`, a short human-readable summary, a typed `target`, and a customer estimate that is
informational only; the managed body stays on the same path as `internal` and is selected when
`execution_mode` is absent or `managed`; `workflow_id`, `site_id` and `post_id` become optional in
the status and receipt responses.

### 4.2 Execution token and result report (ADR-006, ADR-007, C1)

Needed: the token's form and lifetime, that it is usable once, what happens to concurrent token
requests, the result body (outcome, optional cost report, evidence reference), how an `UNKNOWN`
report is stated, and the problem codes (token already used, cost above reservation, killed).

### 4.3 Budget, policy, kill switch (ADR-006, ADR-007, C1)

Needed: what `check_budget` returns (limit, spent, held and remaining as tagged amounts), how a
policy decision is shown (`allow`, `needs_approval`, `deny` and the reason), and the read-only
policy view. Kill switch: who may flip it and what an agent sees when it is on.

### 4.4 Accounts, keys, session, public receipt, quota (ADR-005, C2)

Needed: magic-link request and verification, session and CSRF rules, the sample workspace, API key
create / list / revoke (the secret is returned once), `GET /public/receipts/{public_id}` and its
gates, and the usage and daily-quota response with the rate-limit headers.

### 4.5 Cross-cutting

- **Timeout code.** `apps/api/src/app.ts` answers a timed-out request with
  `tax_quote_unavailable` (503), a tax-era code. v1 needs a neutral code (for example
  `service_unavailable`, retryable); this is C1/C2 code.
- **Tax routes in the OpenAPI document.** `/v1/quotes`, `/v1/quotes/{id}/bind`,
  `/.well-known/levyrail-jwks.json`, `/v1/receipts/{id}` and `/v1/connectors/**` are not part of v1. C3 removes them from
  `openapi.ts` in step with C2's removal of the routes (LEV-005a).
