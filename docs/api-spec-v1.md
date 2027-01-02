# Levyrail API v1 — public contract

- Ticket: LEV-014 (owner C3 Connect). Status: **draft, parts 1 and 2**: conventions, endpoint
  index, the implemented surface (§3) and delegated mode derived from ADR-006 to ADR-008 (§4).
  Accounts, sessions, keys, usage and the public receipt, from ADR-005, are §6.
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

| Status        | Meaning                                                                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `implemented` | The route exists on `main`, is in `openapi.json` and is covered by a contract test.                                                                                                                                |
| `planned`     | Documented here and in `openapi.json`, not yet fully served: with no route it answers 404 until its ticket merges; a route that needs a wired dependency (below) or serves only the managed body is `planned` too. |
| `internal`    | Not part of the agent-facing surface: the managed WordPress demo (`POST /v1/workflows` and the managed body of `POST /v1/actions`). SDKs and templates do not use it.                                              |

The dashboard's own routes of §6 (magic link, session, API keys, publication) carry **both** a
status of their life cycle (`implemented` once there is a route, `planned` before) **and**
`x-levyrail-audience: dashboard`. The audience is not a status: a route that is `planned` today
and a dashboard route cannot become `internal` after the freeze (§1.9: a changed status is a
breaking change), so it is marked a dashboard route from the start.

`POST /v1/actions` is `implemented` since A5a (the delegated body of §4.1 is served; the managed
body of the demo stays `internal`). The dashboard routes that have a route on `main` are
`implemented` too: magic link request and verify, session read and end, API keys list, create and
revoke, chat links and identities (§4.15), the Slack installation (§4.15), e-mail checks (§4.15), sign-in with a provider
(§6.2a), and the connect buttons (§6.6b). Such a route exists only when its dependency is wired (ADR-005a), and the app of the API's
own route test (`apps/api/test/openapi-routes.test.ts`) wires all of them. A dashboard route with no
route on `main` yet stays `planned`. `planned` →
`implemented` is the one change of status the freeze allows.

SDKs, the MCP server and the templates are generated from the **public projection** of the
OpenAPI document: operations marked `x-levyrail-audience: dashboard`, operations and request
variants marked `internal` are removed first. The dashboard may still call them.
`GET /openapi.json` (§6.6h) serves a narrower one, the **live projection**: the public projection
without its `planned` operations, so it lists only what is live.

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

| Kind          | Held by                                     | Can                                                                                                              |
| ------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **agent key** | An AI agent (or a script acting for it).    | Propose actions, read, cancel and undo **its own** actions.                                                      |
| **human key** | An approver (a person of the client's org). | Decide approvals, cancel and read **any** action of the client's org; propose the undo of a managed one (§4.1b). |

A route that needs the other kind answers `403 wrong_principal_kind`, checked after the scope.
Agent keys never hold `approvals:decide`.

### 1.3 Scopes

A key holds a set of scopes; a route needs one. Missing scope → `403 forbidden_scope`.

| Scope              | Allows                                                          | Status        |
| ------------------ | --------------------------------------------------------------- | ------------- |
| `workflows:write`  | `POST /v1/workflows` (managed demo)                             | `internal`    |
| `actions:write`    | propose and cancel (agent keys); propose an undo (§4.1b)        | `implemented` |
| `actions:read`     | read an action's status                                         | `implemented` |
| `receipts:read`    | read a receipt                                                  | `implemented` |
| `approvals:decide` | approve or reject; cancel (human keys); propose an undo (§4.1b) | `implemented` |

Delegated mode reuses these scopes (§4). Verify only (§4.20) adds no scope (ADR-032 §3.2,
amended): an agent key calls it with `actions:write`, a human key with `approvals:decide` and a
role of `approver` or above. Two more arrive with migration 0036 (`0036_person_only_scopes`, ADR-008 §6) and
need a **human** key, like `approvals:decide`: `policies:write` and `kill_switch:write`. The
tax-era scopes (`quotes:*`,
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

One exception (ADR-005 §12): A session chooses its client only through
`POST /v1/session/client`, among those its credential allows; no other route takes a tenant id. A
client the credential does not allow is the same generic 404 (§6.3a).

### 1.5 Data formats

- JSON, `snake_case`. Requests are `application/json`; errors are `application/problem+json`.
- Times: RFC 3339. An answer is always UTC (`Z`); a request may carry an offset. Ids: UUID
  strings. Hashes: 64 lowercase hex characters.
- **Money is never a JSON number.** Every amount field is named `*_micros` and is a **string** of
  an integer in micro-units (1e-6) of the stated currency (`^-?[0-9]+$`). A pending amount has no
  `amount_micros` at all, so it can never read as `"0"`. Fractional exact values follow ADR-004b §4
  (`exact: {num, den}`, rounded **up** in `amount_micros`). **A request amount is canonical:** no
  sign, no leading zero, at most 30 digits (`^(0|[1-9][0-9]{0,29})$`), so one amount has one
  spelling and an idempotent retry has one fingerprint; `"00"`, `"-0"`, `"1e3"` and `" 1"` are
  `400`. Response amounts can be negative where the field says so (an overdrawn `available`).
- Text is normalised to NFC with LF line ends before length limits apply and before it is hashed.
  In a proposal, a run of more than 64 combining marks in a row, as sent or after NFC, is
  refused: in a managed `title` or `content` it is `400 validation_failed`, and in any string or
  key of a generic payload `422 invalid_payload`. Other free text is not limited this way.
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

A key sent with an **agent key** must not start with `user:`; such a key is
`400 validation_failed` on every route that takes `Idempotency-Key`. That prefix is reserved for
keys sent by a person (a dashboard session or a human key), which Levyrail stores as
`user:<user id>:<key>` (ADR-020 §2.1). The match is exact and case-sensitive (`User:x` is an
ordinary key). On `POST /v1/actions/{id}/undo` (§4.1b) and `POST /v1/verifications` (§4.20), a key sent by a
**session or a human key** is 1–213 characters, and is scoped to (org, user), as it is stored
under `user:<user id>:`. On `POST /v1/verifications` (§4.20) a replay answers the record's **current**
state, not the first body, so a replay after a `202` gives the verdict once there is one.

A key is scoped to (org, agent, route); a person's key on `POST /v1/actions/{id}/undo` is scoped to
(org, user), as it is stored under `user:<user id>:` (ADR-020 §2.1), so two people sending the same
key do not collide; the route of §4.2 and §4.3 names the action, so there a key
is one action's. A replay is answered from the stored resource before any
business check, so it still returns the original body after the offer has expired. Decision and
cancel are idempotent by their natural key (the action): they take no `Idempotency-Key`. A kill switch (§4.6) is idempotent by its **state**: the same request again shows the current row and writes nothing, so it takes no key. Publishing a policy version (§4.5) is **not** idempotent and takes no key: a resend publishes another version with the same `document_hash`, which is safe for decisions (a version only changes what is decided later) but is a new number.

### 1.7 Errors

RFC 9457 `application/problem+json`. Members: `type` (`https://levyrail.com/problems/<code>`),
`title`, `status`, `code`, `retryable`, optional `detail`, `instance`, `remediation`,
`errors[]` (`{path, message}`, for `validation_failed`), `required_role` (for
`insufficient_role`, §6.3b), `current_receipt_version` (for `receipt_version_changed`, §6.6j) and
`reason` (for `not_undoable`, §4.1b). Clients branch on `code`,
never on `title` or `detail`, except as below.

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
| `session_changed`          | 409    | no        | The cookie's session is not the one the page shows (§6.3).        |
| `invalid_expiry`           | 422    | no        | `expires_at` is not in the future or is more than 7 days ahead.   |
| `rate_limited`             | 429    | yes       | Too many requests (`planned`, LEV-008; `Retry-After` in seconds). |
| `internal`                 | 500    | yes       | Unexpected error; no detail is revealed.                          |
| `cms_unavailable`          | 502    | yes       | `internal`: the CMS draft read failed; nothing was written.       |

For `invalid_payload`, a client may branch on `detail` for two values only, `account_mismatch`
(F1 §5) and `undo_only_type` (ADR-020 §3.1, amendment A1 of §8); every other `detail` of
`invalid_payload` is text. Other closed `detail` values named by this spec (such as
`wallet_limit_changed` of `action_not_executable`, §4.14) are unchanged. `undo_only_type` is
answered by the propose route's reverse-type check (ADR-020 §6 item 5); until then it is not on the
wire.

Codes of delegated mode (policy, budget, execution token, result report, kill switch, quota) are
added with their ADRs. Verify only (§4.20) adds seven `422` codes, none retryable:
`type_not_verifiable`, `object_required`, `object_mismatch`, `object_not_accepted`,
`invalid_since`, `account_mismatch` and `sandbox_not_verifiable`. The problem code `account_mismatch`
(`expected.account` differs from the body's `account`) is not the `invalid_payload` detail of the
same name (F1 §5: the account does not fit the payload's host, which the adapter's check answers
on `POST /v1/verifications` too), nor the judge's code of the same name in a verification's
`code` (`UNVERIFIABLE`). Tax-era codes (`quote_*`, `tax_quote_unavailable`, `idempotency_key_reused`,
…) are not part of v1.

### 1.8 Retrying safely

The `retryable` flag says whether the **same** request may succeed later. A client may resend:

- any `GET`;
- a `POST` that carries an `Idempotency-Key`, after a network error, a timeout or a problem with
  `retryable: true`;
- `POST /v1/kill-switch`, which is idempotent by state (§1.6): after a network error, a timeout or
  `503 kill_switch_busy` (nothing was changed).

A request that runs out of time is `503 service_unavailable` "request timed out", with no
`Retry-After`; the database may still write it after the answer. Read the state before sending
such a request again.

A client must **never** resend any other request that changes state and has no idempotency key (a policy publish among them: it would create another version), and must
not resend after an `UNKNOWN` outcome: an action whose execution is `UNKNOWN` is settled by
read-only reconciliation or by a person, never by repeating the call (hard rule 5). The generated
SDKs implement exactly this rule.

### 1.9 Limits, pagination, and what changes after the freeze

- **Body:** at most 512 KiB; `title` 1–500 and `content` 1–200 000 characters after
  normalisation. Over the limit is `400 validation_failed` (413 is not used).
- **Rate limits and daily quota** (`planned`, LEV-008): per key and per IP; refusal happens before
  any work is done. Headers and the quota endpoint are in §6.5.
- **Lists** (`planned`): cursor pagination — `limit` (1–100, default 25) and `cursor` in the query;
  the response is `{ "data": [...], "next_cursor": string | null }`. Order is stable (newest
  first, ties by id, descending).

After the freeze, allowed: a new endpoint; a new **optional** request field; a new response
field. Not allowed without `/v2`: removing or renaming a path, method, field or enum value;
adding an enum value; making an optional request field required; changing a type, a format, the
meaning of a status or of a field, or the set of status codes of an operation. There is no label
for a PR that touches the contract after 8 December: the check below fails a forbidden change, and
an allowed one needs nothing (founder, 30/11, issue #278 question 10).

`internal` operations and variants are frozen like the rest: the freeze check does not look at the status, so a client that was built from the full document keeps working. `internal` only says that SDKs and templates do not use them (§0).

The check reads who may call, too: a dropped way to authenticate (an alternative of `security`),
a scope an alternative asks for that it did not, and a changed `x-levyrail-kind` or
`x-levyrail-audience` all fail it. It is deliberately conservative: widening a kind (agent → any)
adds callers and still fails, and a response union with a fallback variant
(`x-levyrail-fallback`, the verification results) may gain variants, which no other union may.

**How the freeze is checked.** At the tag, `apps/api/openapi.json` is copied to
`apps/api/openapi.v1.frozen.json`. From then on `tests/contract/freeze.test.ts` compares the
current document with that copy (`breakingChanges` in `tests/contract/freeze.ts`) and fails on
anything the rules above forbid: a removed path, method, field or enum value, a new required
request field, a field a response no longer always has, a type, format or limit that changed in the
direction a client depends on, a new status code, a changed scope, a security scheme that is
removed or sends the credential another way (`type`, `scheme`, `in`, `name`), and a response header
that is removed, changes type or is no longer always present. It judges each schema in the
direction it is used (a request may accept more, never less; a response may send more, never
less), so a new optional request field and a new response field pass. Only a `planned` operation
may become `implemented`. The checker reads only `$ref` into `#/components/schemas`: any other
reference (a shared response, parameter, header or request body), or a reference to a schema that is
not in the document, makes it stop with an error instead of reading the target as empty; the
document is written out in full until the checker is extended.

**Open sets.** An enum cannot grow after the freeze, so fifteen sets are open (eleven from the start, the twelfth added with §4.14a, three with §4.19): the
problem `code`, the usage `plan`, the cost-line `kind`, the cost `basis`, the verification `check`,
the action `type`, the `actor.kind` of a receipt event (`user`, `agent`, `system` today), the
`snapshot_schema` of a proposal (`levyrail.action.v1` today), the `reason` of a receipt's `policy`
(`no_policy`, `policy_unreadable` today), the `status` of a receipt signing key, the
`unsigned_reason` of a receipt (§6.6d), the `reason` of a `chain_payment` result (§4.14a,
`planned`), and the `event_types` of a webhook endpoint and the `type` and `error` of a webhook
delivery (§4.19). Their documented values are listed, a new value is **not**
a breaking change, and a client treats a value it does not know as "unknown" and never fails on it
(a key `status` it does not know as `revoked`, and a key of another shape as absent; an
`unsigned_reason` as the neutral "Not signed"). In OpenAPI they are plain strings. Every other enum
(status axes, `decision`, `outcome`, `evidence_level`, `execution_mode`, scopes) is closed.

## 2. Endpoint index

Paths marked "proposal" are C3's; C1 confirms them on the PR that merges §4 (§0).

| Method and path                                     | Kind    | Scope                                               | Status        | Owner · source                            |
| --------------------------------------------------- | ------- | --------------------------------------------------- | ------------- | ----------------------------------------- |
| `GET /health`                                       | none    | –                                                   | `implemented` | C2                                        |
| `GET /v1/actions/{id}`                              | any     | `actions:read`                                      | `implemented` | C1 · lev-002 §2.3                         |
| `GET /v1/actions/{id}/receipt`                      | any     | `receipts:read`                                     | `implemented` | C1 · lev-002 §2.4, §4                     |
| `GET /v1/actions/{id}/evidence-pack`                | any     | `receipts:read`                                     | `implemented` | C2 route, C3 spec · ADR-034 §4 (§6.6i)    |
| `GET /v1/actions/{id}/confirmations`                | any     | `receipts:read`                                     | `implemented` | C2 · ADR-034 §3.2 (§6.6j)                 |
| `POST /v1/actions/{id}/confirmations`               | session | approver, and a row in the account org              | `implemented` | C2 · ADR-034 §3 (§6.6j, dashboard)        |
| `POST /v1/actions/{id}/confirmation-requests`       | session | approver, and a row in the account org              | `implemented` | C2 · ADR-034 §3 (§6.6j, dashboard)        |
| `GET /v1/verifications/{id}/confirmations`          | any     | `receipts:read`                                     | `implemented` | C2 · ADR-034 §3.2 (§6.6j)                 |
| `POST /v1/verifications/{id}/confirmations`         | session | approver, and a row in the account org              | `implemented` | C2 · ADR-034 §3 (§6.6j, dashboard)        |
| `POST /v1/verifications/{id}/confirmation-requests` | session | approver, and a row in the account org              | `implemented` | C2 · ADR-034 §3 (§6.6j, dashboard)        |
| `PUT /v1/client-org/confirmation-email`             | session | admin, and a row in the account org                 | `implemented` | C2 · ADR-034 §3 (§6.6j, dashboard)        |
| `POST /v1/client-org/confirmation-email/check`      | session | admin, and a row in the account org                 | `implemented` | C2 · ADR-034 §3 (§6.6j, dashboard)        |
| `POST /v1/actions/{id}/cancel`                      | any     | see §3.3                                            | `implemented` | C1 · lev-002 §2.5                         |
| `POST /v1/actions/{id}/undo`                        | any     | see §4.1b                                           | `implemented` | C3 · ADR-020 §3.5 (§4.1b)                 |
| `POST /v1/verifications`                            | any     | `actions:write` (agent), `approvals:decide` (human) | `implemented` | C2 route, C3 spec · ADR-032 (§4.20)       |
| `GET /v1/verifications/{id}`                        | any     | see §4.20                                           | `implemented` | C2 route, C3 spec · ADR-032 (§4.20)       |
| `GET /v1/verifications/{id}/evidence-pack`          | any     | `receipts:read`                                     | `implemented` | C2 route, C3 spec · ADR-034 §4 (§6.6i)    |
| `POST /v1/verifications/{id}/publication`           | session | –                                                   | `implemented` | C8 route, C3 spec · ADR-032 §3.6a (§6.6k) |
| `POST /v1/approvals/{action_id}/decision`           | human   | `approvals:decide`                                  | `implemented` | C1 · lev-002 §2.6                         |
| `POST /v1/workflows`                                | agent   | `workflows:write`                                   | `internal`    | C1 · lev-002 §2.1 (managed demo)          |
| `POST /v1/actions` (managed `cms.publish_post`)     | agent   | `actions:write`                                     | `internal`    | C1 · lev-002 §2.2 (managed demo)          |
| `POST /v1/actions` (delegated, generic)             | agent   | `actions:write`                                     | `implemented` | C1 · ADR-006, ADR-007 (§4.1)              |
| `GET /v1/actions`                                   | any     | `actions:read`                                      | `implemented` | C1 · LEV-005 §3.2 (§4.8)                  |
| `POST /v1/actions/{id}/execution-token`             | agent   | `actions:write`                                     | `implemented` | C1 · ADR-007 §2.3 (§4.2)                  |
| `POST /v1/actions/{id}/result`                      | agent   | `actions:write`                                     | `implemented` | C1 · ADR-007 §2.5 (§4.3)                  |
| `POST /v1/actions/{id}/resolution`                  | human   | `approvals:decide`                                  | `implemented` | C1 · ADR-007 §2.4 (§4.7)                  |
| `GET /v1/budget`                                    | any     | `actions:read`                                      | `implemented` | C3 · ADR-007 §2.7 (§4.4)                  |
| `GET /v1/budget/open`                               | session | role `owner`                                        | `implemented` | ADR-004d (§4.4a)                          |
| `POST /v1/budget/held/{operation_id}/settle`        | session | role `owner`                                        | `implemented` | ADR-004d (§4.4a)                          |
| `POST /v1/budget/blocks/{block_id}/clear`           | session | role `owner`                                        | `implemented` | ADR-004d (§4.4a)                          |
| `GET /v1/policy`                                    | any     | `actions:read`                                      | `implemented` | C1 · ADR-008 (§4.5)                       |
| `POST /v1/policy/versions`                          | human   | `policies:write`                                    | `implemented` | C1 · ADR-008 §2.1 (§4.5)                  |
| `PUT /v1/policy`                                    | human   | `policies:write`                                    | `implemented` | C1 · ADR-026 §2.5 (§4.5b)                 |
| `GET /v1/kill-switch`                               | any     | `actions:read`                                      | `implemented` | C1 · ADR-008 §2.5 (§4.6)                  |
| `POST /v1/kill-switch`                              | human   | `kill_switch:write`                                 | `implemented` | C1 · ADR-008 §2.5 (§4.6)                  |
| `GET /v1/anomaly/alerts`                            | human   | `actions:read`                                      | `implemented` | C1 · LEV-019 §4 (§4.6a)                   |
| `GET /v1/anomaly/settings`                          | human   | `actions:read`                                      | `implemented` | C1 · LEV-019 §3 (§4.6a)                   |
| `PUT /v1/anomaly/settings`                          | human   | `kill_switch:write`                                 | `implemented` | C1 · LEV-019 §3 (§4.6a)                   |
| `POST /v1/policy/preview`                           | session | –                                                   | `implemented` | C1 · F5 §2, §5 (§4.5a, dashboard)         |
| `GET /v1/report`                                    | session | –                                                   | `implemented` | C1 · F3 §2, §4 (§4.12, dashboard)         |
| `GET /v1/onboarding`                                | session | –                                                   | `implemented` | C3 contract, C1 db (§4.17)                |
| `GET /v1/report/export`                             | session | CSRF                                                | `implemented` | C2 · ADR-027 §2.7 (§4.12b)                |
| `GET /v1/webhooks/endpoints`                        | session | CSRF                                                | `implemented` | C2 · ADR-028 §2.6 (§4.19)                 |
| `POST /v1/webhooks/endpoints`                       | session | CSRF                                                | `implemented` | C2 · ADR-028 §2.6 (§4.19)                 |
| `POST /v1/webhooks/endpoints/{id}/state`            | session | CSRF                                                | `implemented` | C2 · ADR-028 §2.6 (§4.19)                 |
| `POST /v1/webhooks/endpoints/{id}/test`             | session | CSRF                                                | `implemented` | C2 · ADR-028 §2.6 (§4.19)                 |
| `GET /v1/webhooks/deliveries`                       | session | –                                                   | `implemented` | C2 · ADR-028 §2.6 (§4.19)                 |
| `POST /v1/webhooks/deliveries/{event_id}/resend`    | session | CSRF                                                | `implemented` | C2 · ADR-028 §2.6 (§4.19)                 |
| `GET /v1/report/branding`                           | session | –                                                   | `implemented` | C3 contract, C1 · F3 §3 (§4.12a)          |
| `PUT /v1/report/branding`                           | session | CSRF                                                | `implemented` | C3 contract, C1 · F3 §3 (§4.12a)          |
| `GET /v1/wallets/limits`                            | session | –                                                   | `implemented` | C3 · ADR-009 §2.7 (§4.14, dashboard)      |
| `PUT /v1/wallets/limits`                            | session | –                                                   | `implemented` | C3 · ADR-009 §2.7 (§4.14, dashboard)      |
| `POST /v1/chat/links`                               | session | –                                                   | `implemented` | C3 · F2 §2 (§4.15, dashboard)             |
| `GET /v1/chat/identities`                           | session | –                                                   | `implemented` | C3 · F2 §2 (§4.15, dashboard)             |
| `POST /v1/chat/identities/{id}/confirm`             | session | –                                                   | `implemented` | C3 · F2 §2 (§4.15, dashboard)             |
| `DELETE /v1/chat/identities/{id}`                   | session | –                                                   | `implemented` | C3 · F2 §2 (§4.15, dashboard)             |
| `POST /v1/chat/slack/install`                       | session | –                                                   | `implemented` | C3 · F2 §6 (§4.15, dashboard)             |
| `GET /v1/chat/slack/install/callback`               | none    | –                                                   | `implemented` | C3 · F2 §6 (§4.15, dashboard)             |
| `GET /v1/chat/slack/installation`                   | session | –                                                   | `implemented` | C3 · F2 §6 (§4.15, dashboard)             |
| `DELETE /v1/chat/slack/installation`                | session | –                                                   | `implemented` | C3 · F2 §6 (§4.15, dashboard)             |
| `GET /v1/notifications/settings`                    | session | –                                                   | `implemented` | C3 · F2 §5 (§4.15, dashboard)             |
| `PUT /v1/notifications/settings`                    | session | –                                                   | `implemented` | C3 · F2 §5 (§4.15, dashboard)             |
| `POST /v1/notifications/email-checks`               | session | –                                                   | `implemented` | C3 · F2 §5 (§4.15, dashboard)             |
| `POST /v1/notifications/email-checks/confirm`       | session | –                                                   | `implemented` | C3 · F2 §5 (§4.15, dashboard)             |
| `GET /v1/usage`                                     | any     | `actions:read`                                      | `implemented` | C2 · ADR-005 §2.10 (§6.5)                 |
| `POST /v1/auth/magic-link`                          | none    | –                                                   | `implemented` | C2 · ADR-005 §2.1 (§6.2, dashboard)       |
| `POST /v1/auth/magic-link/verify`                   | none    | –                                                   | `implemented` | C2 · ADR-005 §2.1 (§6.2, dashboard)       |
| `POST /v1/auth/sign-in-code/verify`                 | none    | –                                                   | `implemented` | C2 · ADR-005b §2.2 (§6.2, dashboard)      |
| `GET /v1/auth/providers`                            | none    | –                                                   | `implemented` | C1 · ADR-011 §2.6 (§6.2a, dashboard)      |
| `POST /v1/auth/oauth/{provider}/start`              | none    | –                                                   | `implemented` | C1 · ADR-011 §2.2 (§6.2a, dashboard)      |
| `GET /v1/auth/oauth/{provider}/callback`            | none    | –                                                   | `implemented` | C1 · ADR-011 §2.2 (§6.2a, dashboard)      |
| `GET /v1/session`                                   | session | –                                                   | `implemented` | C2 · ADR-005 §2.3 (§6.3, dashboard)       |
| `DELETE /v1/session`                                | session | –                                                   | `implemented` | C2 · ADR-005 §2.3 (§6.3, dashboard)       |
| `GET /v1/clients`                                   | session | –                                                   | `implemented` | C2 · ADR-005 §12 (§6.3a, dashboard)       |
| `POST /v1/clients`                                  | session | –                                                   | `implemented` | C2 · ADR-005 §12 (§6.3a, dashboard)       |
| `POST /v1/session/client`                           | session | –                                                   | `implemented` | C2 · ADR-005 §12 (§6.3a, dashboard)       |
| `GET /v1/members`                                   | session | –                                                   | `planned`     | C3 contract, C2 routes (§6.3b)            |
| `PUT /v1/members/{user_id}/role`                    | session | –                                                   | `planned`     | C3 contract, C2 routes (§6.3b)            |
| `GET /v1/agents/verified-rate`                      | session | –                                                   | `implemented` | C3 contract · ADR-016 (§4.18)             |
| `GET /v1/api-keys`                                  | session | –                                                   | `implemented` | C2 · ADR-005 §2.9 (§6.4, dashboard)       |
| `POST /v1/api-keys`                                 | session | –                                                   | `implemented` | C2 · ADR-005 §2.9 (§6.4, dashboard)       |
| `POST /v1/api-keys/{id}/revoke`                     | session | –                                                   | `implemented` | C2 · ADR-005 §2.9 (§6.4, dashboard)       |
| `GET /v1/connectors/accounts`                       | session | –                                                   | `implemented` | C1 · F1 §5b (§6.6a, dashboard)            |
| `POST /v1/connectors/accounts`                      | session | –                                                   | `implemented` | C1 · F1 §5b (§6.6a, dashboard)            |
| `DELETE /v1/connectors/accounts/{id}`               | session | –                                                   | `implemented` | C1 · F1 §5b (§6.6a, dashboard)            |
| `GET /v1/connectors/accounts/{id}/public-links`     | session | –                                                   | `implemented` | C3 · ADR-037 §2 (§6.6a, dashboard)        |
| `POST /v1/connectors/oauth/{provider}/start`        | session | –                                                   | `implemented` | C1 · ADR-011 §2.5 (§6.6b, dashboard)      |
| `GET /v1/connectors/oauth/{provider}/callback`      | none    | –                                                   | `implemented` | C1 · ADR-011 §2.5 (§6.6b, dashboard)      |
| `POST /v1/connectors/woocommerce/start`             | session | –                                                   | `implemented` | C2 · ADR-011c §2 (§6.6f, dashboard)       |
| `POST /v1/connectors/woocommerce/callback`          | none    | –                                                   | `implemented` | C2 · ADR-011c §2 (§6.6f, dashboard)       |
| `GET /v1/connectors/woocommerce/return`             | none    | –                                                   | `implemented` | C2 · ADR-011c §2 (§6.6f, dashboard)       |
| `POST /v1/connectors/mailchimp/connect`             | session | –                                                   | `planned`     | C2 · D-m1 (§6.6g, dashboard)              |
| `POST /v1/actions/{id}/publication`                 | session | –                                                   | `implemented` | C2 · ADR-005 §2.11 (§6.6)                 |
| `GET /public/receipts/{public_id}`                  | none    | –                                                   | `implemented` | C2 · ADR-005 §2.11 (§6.6)                 |
| `GET /public/receipts/{public_id}/evidence-pack`    | none    | –                                                   | `implemented` | C2 · ADR-034 §4.1 (§6.6i)                 |
| `GET /public/verifications/{public_id}`             | none    | –                                                   | `implemented` | C8 route, C3 spec · ADR-032 §3.6a (§6.6k) |
| `POST /public/confirmations/view`                   | none    | –                                                   | `implemented` | C15 · ADR-034 §3.2 (§6.6j, dashboard)     |
| `POST /public/confirmations/confirm`                | none    | –                                                   | `implemented` | C15 · ADR-034 §3.2 (§6.6j, dashboard)     |
| `GET /public/metrics`                               | none    | –                                                   | `planned`     | C2 · ADR-022 §2 (§6.6c, dashboard)        |
| `POST /public/plan-reservations`                    | none    | –                                                   | `planned`     | C2 · ADR-022 §4 (§6.6c, dashboard)        |
| `GET /.well-known/levyrail-receipt-keys.json`       | none    | –                                                   | `implemented` | C2 · ADR-018 §5 (§6.6d)                   |
| `GET /.well-known/levyrail-anchor-addresses.json`   | none    | –                                                   | `implemented` | C2 · ADR-023 §5.4 (§6.6e)                 |
| `GET /public/anchors`                               | none    | –                                                   | `planned`     | C2 · ADR-035 §6.1 (§6.6e)                 |
| `GET /public/anchors/{period}`                      | none    | –                                                   | `planned`     | C2 · ADR-035 §6.1 (§6.6e)                 |
| `GET /public/anchors/{period}.tst`                  | none    | –                                                   | `planned`     | C2 · ADR-035 §6.1 (§6.6e)                 |
| `GET /public/anchors/{period}.root`                 | none    | –                                                   | `planned`     | C2 · ADR-035 §6.1 (§6.6e)                 |
| `GET /openapi.json`                                 | none    | –                                                   | `implemented` | C2 · agent discovery §4.2 (§6.6h)         |

Out of the beta and **not** in v1: generation routes (`/v1/workflows/{id}/generations`, LEV-004c),
the credential store (LEV-007), billing (LEV-011) and everything tax-related.

## 3. Implemented endpoints

Detail of the design is in docs/lev-002/api-spec.md; the field lists below are the contract.

### 3.1 `GET /v1/actions/{id}` — current state

Scope `actions:read`. Agent key: own actions; human key: every action of the key's org.

| Field            | Type            | Notes                                                                                                                       |
| ---------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `action_id`      | uuid            |                                                                                                                             |
| `type`           | string          | `<domain>.<verb>`, e.g. `http.request`, `cms.publish_post` (an open set)                                                    |
| `execution_mode` | enum            | `delegated` or `managed` (§4.1)                                                                                             |
| `workflow_id`    | uuid / null     | Null for a delegated action                                                                                                 |
| `site_id`        | uuid / null     | Null for a delegated action; with `post_id`, both set or both null                                                          |
| `post_id`        | string / null   | Null for a delegated action                                                                                                 |
| `status`         | object          | `authorization`, `execution`, `verification` — three separate axes                                                          |
| `evidence_level` | enum / null     | `self_reported`, `observed`, `verified` (§4.9); `verified` exactly when `verification` is `VERIFIED`; null until an outcome |
| `snapshot_hash`  | string          | 64 hex: what an approver must send back                                                                                     |
| `expires_at`     | RFC 3339 (UTC)  | End of the approval offer                                                                                                   |
| `closed_at`      | RFC 3339 / null | Set only when the action has a final outcome                                                                                |
| `undoes`         | uuid / null     | The action this one reverses (an undo, §4.1b); null otherwise                                                               |
| `undo`           | uuid / null     | The id of this action's live undo (ADR-020 §2.3); null when there is none                                                   |
| `undone_by`      | uuid / null     | That undo's id once its verification is `VERIFIED`; null otherwise. Read live, never signed                                 |

`verification` is `NOT_CHECKED` until `execution` is `SUCCEEDED` (a verification is about an executed
effect), so `verified` is never shown on an action that did not succeed. `evidence_level` is null
while `execution` is `NOT_STARTED`, `QUEUED` or `DISPATCHING`; `observed` needs `SUCCEEDED` or
`FAILED`; on `UNKNOWN` only `self_reported` is possible (ADR-007 §2.8).

An action with a site and a post (the managed WordPress demo) is always `managed`. A
self-reported result never reads as `verified` (hard rule 6).

`undoes`, `undo` and `undone_by` (ADR-020 §3.6) are additive: a client that ignores them is
unaffected. They are always present, as null when there is none (`GET /v1/actions/{id}` and
`GET /v1/actions` fill them since #1821). An undo has no undo of its own, so on an action
with `undoes` set the other two are null.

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
4. **Events are append-only:** `events[]` numbered `seq` 1, 2, 3 with none missing, each with
   `axis`, `from`, `to`, `actor` (`kind`: `user`, `agent`, `system`), `source`, `reason`,
   `occurred_at`. On each axis the events go from its first status (`PENDING`, `NOT_STARTED`,
   `NOT_CHECKED`) one after the other, each leaving the status the previous one reached, to the
   status the receipt shows. A later receipt is the earlier one plus events. The events are a
   **history the database accepted** (rule 15): a receipt whose events tell another one is refused.
5. **Approver identity** is `{user_id, display_name}` of the person who decided. `display_name`
   is `null` when the stored name is not text a reader can be shown (rule 9).
   `approval.channel` says where the person decided: `dashboard`, `telegram` or `slack`. It is an open
   set (a value added later is not a breaking change; a client shows an unknown one as it is), and it
   is absent on a receipt that predates it, which a client reads as `dashboard`.
6. **The decision and the person.** `receipt_id` is `rcpt_` and the action id. An action is `DENIED`
   exactly when `policy.decision` is `DENY`; an `ALLOW` or a `DENY` has no approval (it was decided
   without a person); an approval is of **this** snapshot (`approval.snapshot_hash` equals
   `snapshot.hash`, hard rule 4). With no policy, `policy` is `{ "version": null, "decision":
"REQUIRE_APPROVAL", "matched_rules": [], "document_hash": null, "reason": "no_policy" }`.
7. **Verification rests on stored evidence.** `VERIFIED` is every planned check passed, with no
   other result of a planned check and no `fail` anywhere (rule 13); `FAILED` has a `fail`;
   `NOT_CHECKED` has no result. The evidence level follows the three axes as in §3.1 (`verified`
   only for a `VERIFIED` action that `SUCCEEDED`), and `observed` or `self_reported` follows who
   moved the execution to its outcome (rule 12). The evidence of `rest_readback`, `public_url`,
   `http_check` and `connector_read` is typed (a check this contract has no evidence type for is refused: the server
   fails closed, and a new check ships with its type in the same release); an
   `http_check` is a `pass` only with no error and every declared expectation met, and a `fail`
   only with the expected status and a declared body check that did not match
   (docs/lev-013/spec.md §5).
8. **The mode shapes the receipt.** A delegated action has no workflow and no dispatch attempts; a
   managed one has no customer report and no token; a CMS target means managed.
   **Erased content (LEV-010, ADR-010 §2.5).** After an org's content was erased, `snapshot.erased_at`
   is the RFC 3339 UTC time of the erasure (an old receipt has no such key: read it as `null`); then
   `snapshot.content` is `null` and every `verification.results[].evidence` is `null`, and nothing
   else is: `snapshot.hash`, `snapshot.schema`, each result's `result` and `checked_at`, the three
   statuses and the evidence level stay. `evidence` is `null` **exactly** when `erased_at` is set.
   A client does **not** recompute the hash when `erased_at` is set: there is no content left to
   hash. A customer's own JSON that looks like a tombstone is content; only `erased_at` says the
   content was erased. A reason that lived in a deleted event (`policy_unreadable`) is no longer
   shown. The plan of a generic action that was read from its content (`planned_checks`) stays as
   recorded: it is empty or the one `http_check`.
9. **Events** are each by an actor of kind `user`, `agent` or `system`; an event of a `user` names
   the user. A `reason` and a person's `display_name` are text a reader sees as it is stored (no
   control character, no bidirectional override, not blank). A stored value that is not such text
   is shown as `null`, never copied and never a reason to refuse the whole receipt (events are
   append-only, so the row cannot be repaired). `source` and `snapshot.schema` are names the server
   gives (lower-case ASCII), and
   a CMS post id is printable ASCII without a space (its `draft_version`, the site's own text, may
   have spaces).
10. **What authorizes, and what an authorization lets happen** (ADR-008 §2.2, migration 0028).
    `AUTHORIZED` (and `INVALIDATED`, which follows it) rests on an `approve` approval of this
    snapshot when the policy said `REQUIRE_APPROVAL`, and on **no** approval when it said `ALLOW`.
    `REJECTED` exactly when the approval is a `reject`. `PENDING` is a `REQUIRE_APPROVAL` nobody has
    answered, so it has no approval. An `ALLOW` is neither `PENDING` nor `REJECTED`, and is decided
    by a rule, so `matched_rules` names at least one. A stored policy version that could not be
    read is a `DENY` with `reason: "policy_unreadable"` and no rule. An action executes
    (`DISPATCHING`, `SUCCEEDED`, `FAILED`, `UNKNOWN`) only while it is `AUTHORIZED`.
11. **Nothing is closed or held that is not.** `execution.closed_at` is set exactly when execution
    is `SUCCEEDED` or `FAILED`, or the action ended before it started (`NOT_STARTED` and `DENIED`,
    `REJECTED`, `EXPIRED`, `CANCELLED` or `INVALIDATED`); it is never set while the outcome is
    `UNKNOWN` or the action is open. While execution is `UNKNOWN` exactly one of
    `reconciliation_pending` and `manual_check_required` is true, and neither is true otherwise.
    Only a managed action is `QUEUED`, while `AUTHORIZED` or withdrawn after (`INVALIDATED`,
    `CANCELLED`, `EXPIRED`). A managed action has **one attempt, number 1, exactly when it was
    dispatched** (the attempt is recorded as execution enters `DISPATCHING`, hard rule 5), and its
    `outcome` is the one the dispatch recorded: `null` while it runs and when the worker was lost
    before it could record one. There is never a second attempt. An action that was denied, rejected,
    expired, cancelled or invalidated before it ran has no cost line that holds money (`RESERVED`,
    `PENDING`): its hold was released or never taken.
12. **The customer's report.** A delegated action that has started has its `token`, which is issued
    as it starts, and a `report` is made with it. A report that is not late says the outcome the
    status shows (`succeeded` is `SUCCEEDED`, `failed` is `FAILED`; an `unknown` stays `UNKNOWN`
    until a person settles it, §4.7, or Levyrail's own read-back finds the effect, ADR-007 §2.4),
    and the report redeems the token. A report is the customer's word, so the evidence level is
    never null beside it. A report on time is the event that left `DISPATCHING` (source `report`) and
    says the same outcome; a late one concludes nothing: at most it is the event that left
    `DISPATCHING` for `UNKNOWN`, when it arrived before the expiry was recorded (ADR-007 §2.5). **Who saw the outcome** is the source of the last execution event
    (`action_evidence_level` of migration 0024, first rule that applies): `verified`; `observed`
    when the outcome is `SUCCEEDED` or `FAILED` and the source is Levyrail's own (`dispatch`,
    `reconcile`); `self_reported` when it is the customer's `report` or a person's `operator`
    decision, or a late report exists beside an outcome nobody else saw; otherwise `null` (an
    `UNKNOWN` outcome nobody reported has no level, whatever the mode). A
    delegated action is never dispatched by Levyrail, so it is `observed` only when a read-back
    turned an `UNKNOWN` into `SUCCEEDED` (source `reconcile`), never as `FAILED`.
13. **A check passes only on its evidence, and `VERIFIED` is every planned check passing.**
    `verification.planned_checks` lists the checks planned for what was approved (for a managed
    WordPress action **exactly** `rest_readback` and `public_url`, for its undo `rest_readback`,
    whatever has been checked so far; those of the adapter's plan for a delegated one; empty:
    the action cannot be verified and its verification stays `NOT_CHECKED`). Any status other than
    `NOT_CHECKED` cites at least one stored result. `VERIFIED` has a `pass` for each planned check,
    no other result of a planned check, and no `fail` anywhere; a result of a check that was not
    planned does not count towards it. `UNKNOWN` is never shown where `VERIFIED` is supported. A
    result is shown once. A `rest_readback` passes with no error and every check true, and it
    read **this** post back (`post_id` is the target's), `status` is `publish`, and the content
    hash is the approved one (`content_hash` equals a non-null `expected_content_hash`); it fails
    with no error and a check that is false. The **undo** of a WordPress post
    (`cms.unpublish_post`, ADR-020 §3.2) is a managed action with a `cms_post` target too: it plans
    `rest_readback` alone, and the `checks` of that read are `post_id`, `draft`, `content` and
    `after_token` (no `published`). A pass read this post, a `draft`, with a `modified_gmt` in a
    later second than `token_at`, the start of the undo's attempt; the same second is `unknown`
    with the error `same_second_as_token`, and an earlier one is a fail (`after_token` false). That evidence has no content hash and no link; it is a variant of
    its own, told apart by the key `token_at`. A `public_url` passes with no error, a 2xx page, both
    markers true and an address class, and fails on a 2xx page whose markers are those of another
    post (`postid_class: "other"`); anything else it cannot decide is `unknown`. An
    `http_check` with no error, the **expected status** (`checks.status` is true exactly when the
    status was the expected one), a final URL and an address class, and each body check that was
    declared and only those. A pass or a fail is **only of the check the approved snapshot
    declared**: `snapshot.content` is the stored `levyrail.action.v1` snapshot (ADR-006 §2.8), and
    for a `levyrail.http_request.v1` payload `evidence.url` equals
    `content.payload.verification.url`, `evidence.expected.status` equals its `expect.status`, and
    `expected.body_contains` / `expected.body_sha256` are true exactly when it declares them
    (docs/lev-013/spec.md §4); a read of another page, or with other expectations, is not evidence
    of this action. The plan of an action with a **generic** target is exactly `["http_check"]`
    when its snapshot declares that check and empty otherwise; a WordPress read is never part of
    it. The error of an `http_check` is a closed list with
    `unrecognised` for a stored value this contract does not know. Two bindings are **not** in the
    schema, because the receipt does not carry what they need: the `rest_readback` content hash is
    compared with the evidence's own `expected_content_hash`, which the worker computes from the
    approved snapshot (the receipt's `snapshot.hash` is the hash of the whole snapshot, another
    value), and a `public_url` read is of the site's address, which a `cms_post` target names only
    by `site_id`. Both are the verifier's duty and are tested there.
    A **connector** action (`stripe.refund`, `shopify.refund_order`, `notion.update_page`,
    `slack.post_message`, `webflow.publish_item`, `search_console.submit_sitemap`;
    docs/debut/f1-connectors-spec.md and
    docs/debut/f1b-google-webflow-connectors-spec.md) plans exactly `["connector_read"]`: one
    read of the provider with the customer's read-only key, never an `http_check`. Its evidence is one
    closed shape for every provider (`fetched_at`, `provider`, `verdict` `pass` / `mismatch` / `unknown`,
    `object_id`, `object_status`, `amount_minor` and `currency`, `created_at`, `last_edited_time`,
    `posted_at`, `submitted_at`, `downloaded_at`, `errors_count`, `warnings_count` (these four
    optional, and present for Search Console evidence only),
    `properties_checked`, `failed`, `matched_by`, `error`; a key that does not apply is
    null; for Webflow `last_edited_time` is when the item was last published, and the errors
    `item_not_found` (the live item is not in the payload's collection) and `not_published` (it was
    never published) are added to the closed list; for Search Console `object_id` is a SHA-256 of
    the site and the sitemap with the submission time, `object_status` is `pending` or
    `downloaded`, the times and the counts of errors and warnings are Google's, `item_not_found`
    is a sitemap Google does not list and `malformed` a count that is not a whole number; the
    receipt contract also already carries the values of the F1c types
    (docs/debut/f1c-notion-shopify-content-spec.md), which `POST /v1/actions` accepts
    (`apps/api/src/routes/delegated.ts`, `DEFAULT_REGISTRY`): the check `title` (the created page, product or article does not have the approved title)
    is added to the `failed` list, and the errors `reported_missing` (the agent reported no id of
    the page it created) and `scope_missing` (the account's read-only key lacks the scope the type
    needs, F1c §5) are added to the closed list; ADR-029 adds the provider `discord` and the error
    `credential_can_write`, a read that was not made because the verifier bot holds a write
    permission in the channel (`discord.post_message` is accepted the same way); the
    provider `bluesky` is added the same way (docs/connectors/bluesky.md), with no new error or
    `failed` value; ADR-030 adds the provider `teams` and the check `author` (the sender is not the
    one the approval named); the provider `mailchimp` is added for `mailchimp.create_campaign`
    (docs/connectors/mailchimp.md §6), with no new error or `failed` value; ADR-011c adds the provider `woocommerce` and the error `clock_skew`, the store's own
    clock and the time of the read being too far apart to trust the time of an object; ADR-020 A2
    adds the error `no_unpublish_event`, a Shopify reverse read that found the object hidden but no
    `unpublished` event of it, so nothing proves the undo hid it): ids, statuses, amounts and times, never a name, a property value, a message text or a
    hash. The result is the verdict (`pass`, `fail` for a mismatch, `unknown`); a mismatch is
    positive evidence (an object and the `failed` check, no error); an unknown names the `error`
    that stopped the verdict, never a `failed` check; each closed list has `unrecognised` for a
    stored value this contract does not know. The `provider` is that of the action's type. `gmail.send_message` has no read: it plans nothing and ends
    `self_reported`, never `verified` (F1 §4b).
14. **Times are UTC** everywhere in an answer, the evidence's included; the kind of target says the
    type of the action (a CMS post is `cms.publish_post`).
15. **The events are replayed, the three axes together** (migrations 0028 and 0031, ADR-001c §1,
    ADR-007 §2.3 to §2.5; hard rules 4, 5 and 6). Each event is a step the database allows in the
    state the axes were in at that moment:
    - _authorization._ `PENDING → AUTHORIZED` by source `policy` only for an `ALLOW`, by the
      system, as the first authorization event; by any other source only for a
      `REQUIRE_APPROVAL`, by the `user` of the `approve` approval shown. `PENDING → REJECTED` is
      by the `user` of the `reject` approval; an action with an approval never goes
      `PENDING → EXPIRED | CANCELLED` (an approve row is written with its `AUTHORIZED` event). `PENDING → DENIED` only
      by source `policy`, by the system, for a `DENY`. `PENDING → REJECTED | EXPIRED | CANCELLED`
      only for a `REQUIRE_APPROVAL`. `AUTHORIZED → INVALIDATED | CANCELLED | EXPIRED` only while
      execution is `NOT_STARTED` or `QUEUED`. `→ EXPIRED` is by the system: source `expire` when the
      job of the offer's `expires_at` ends it, `decide` when a decision finds it expired. Nothing else: no status is left twice.
    - _execution, managed._ `NOT_STARTED → QUEUED` (only an action whose target is a CMS post)
      and `QUEUED → DISPATCHING` (source `dispatch`) only while `AUTHORIZED`; `QUEUED → NOT_STARTED`; `DISPATCHING → SUCCEEDED | FAILED |
UNKNOWN` by source `dispatch`, or `→ UNKNOWN` by `claim_jobs` (the worker was lost).
    - _execution, delegated._ `NOT_STARTED → DISPATCHING` by source `token` only while
      `AUTHORIZED`; `DISPATCHING → SUCCEEDED | FAILED | UNKNOWN` by source `report` (a `failed`
      report of an `x402.payment` that names a transaction goes `→ UNKNOWN`, reason
      `failed_with_transaction`, §4.14), or
      `→ UNKNOWN` by `token_expiry` (the token expired or was revoked with no report) or by a late
      `report`. The
      source names `token`, `report` and `token_expiry` are confirmed by C1 (slice S4 writes them).
    - _leaving `UNKNOWN`_ (never a second attempt, a timer, a late report or a new token):
      `→ SUCCEEDED` by source `reconcile` (a read-back found the effect); `→ FAILED` by source
      `operator`, a `user`, reason `confirmed_not_written`; and, delegated only, `→ SUCCEEDED` by
      source `operator`, a `user`, reason `confirmed_executed`.
    - _verification._ `→ VERIFIED | FAILED | UNKNOWN` only while execution is `SUCCEEDED`.
    - _closed._ Once execution is `SUCCEEDED` or `FAILED`, or the action ended before it started
      (rule 11), only verification events follow.
16. **"Reported done, but the read-back does not see it"** (LEV-021,
    docs/debut/f8-verification-mismatch-spec.md §5). `verification.mismatch` is
    `{ claimed_by, recorded_at }` or `null`; it is additive, so a receipt without it reads as `null`.
    It is set only while the latest verification is `FAILED` on an execution that `SUCCEEDED`, and
    it names the claim the receipt shows: `report` when the customer's report says `succeeded`,
    `dispatch` when Levyrail's own dispatch moved the execution to `SUCCEEDED`. `recorded_at` is
    when the mismatch was first recorded. A later run that is not `FAILED` makes it `null` again;
    the stored row stays as history, and a run that fails again shows it with the same `recorded_at`.
    It holds no check names, no evidence and no address: those are in `verification.results` and
    in the webhook `action.verification_mismatch`.

Additions for delegated mode (`execution_mode`, `evidence_level`, `policy`, the four cost
values, nullable site and post) are in §4.9.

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
document agree, but the public projection (§0) drops them, and so do SDKs, the MCP server and
templates. A `POST /v1/actions` body with `workflow_id` is the managed body; a body with `type`
is the generic one (§4.1); the route accepts both (ADR-006 §2.4). Their behaviour is as in
docs/lev-002/api-spec.md §2.1–§2.2.

## 4. Delegated mode (`planned`)

Derived from ADR-006 (generic actions), ADR-007 (execution modes, token, report) and ADR-008
(policy, kill switch). The ADRs decide behaviour; this section fixes the public shapes
("public shapes belong to C3", ADR-006 §6). Where an ADR is silent the text says **proposal**:
C1 confirms it on the PR that merges this part, and a different answer changes this file before
any route is coded (hard rule 8). Routes are accepted by the API when C1's A5 PRs merge; until
then they answer 404 and carry `x-levyrail-status: planned`.

In delegated mode the customer's agent executes the action itself. Levyrail decides, holds the
budget, records, verifies what it can, and issues the receipt. It holds no customer secret and
sends no mutating call for the customer.

The flow, one `action_id` throughout:
`propose → (policy decision, budget hold) → approval if required → execution token → customer
executes → result report → verification → receipt`.

### 4.1 `POST /v1/actions` — propose (generic)

Agent key, scope `actions:write`, `Idempotency-Key` required.

| Request field    | Type     | Notes                                                                                                                                                                                   |
| ---------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`           | string   | `<domain>.<verb>` (`^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$`) with a registered adapter. `custom.<verb>` is always accepted.                                                       |
| `execution_mode` | enum     | Optional, default `delegated`. `managed` is refused to customer keys.                                                                                                                   |
| `payload`        | object   | Canonical rules below. Its shape depends on `type`.                                                                                                                                     |
| `estimate`       | object   | `{ "amount_micros": "250000", "currency": "USD" }`. `"0"` is allowed and explicit. Recorded as `customer_estimate`; it sizes the budget hold and is part of what the approver approves. |
| `expires_at`     | RFC 3339 | End of the approval offer; `now < expires_at ≤ now + 7 days`.                                                                                                                           |
| `vat`            | object   | Optional, **delegated only**: `levyrail.vat_facts.v1`, see §4.13. Part of the snapshot, so an approval binds it; a managed proposal that carries it is `400 validation_failed`.         |

No `target`, `org_id`, `client_id` or `agent_id` in the body: the adapter derives the target from
`payload` and the tenant comes from the key (hard rule 2; ADR-008 §2.3). Keys inside `payload` are
customer data: the server never reads a tenant, agent or user from them, and the payload is kept
exactly as sent (an own `__proto__` key is kept, never dropped). `JSON.parse` collapses duplicate
keys, so the propose route checks them on the raw request text and answers
`422 invalid_payload`. Payload rules (ADR-006
§2.8): JSON objects, arrays, strings, booleans, null; numbers only as integers within
±(2^53 − 1), money always as strings; strings in NFC; no duplicate key after NFC; depth ≤ 16;
canonical size ≤ 64 KiB. A violation is `422 invalid_payload`, never repaired. If the payload
declares a verification check, it is part of the snapshot and cannot change after approval
(`http.request`: `levyrail.http_request.v1`, §4.11).

The checks come in this order: `400` (shape), a replay of the same key (§1.6), the kill switch
`403` (§4.6), then the adapter's checks: `403 execution_mode_not_allowed` (the adapter or the key does not allow the mode), `422` (`unknown_action_type`, `invalid_payload`, `invalid_expiry`: `prepare` and `estimate`), the policy
decision (§4.5), the budget hold. A `DENY` never takes a hold (ADR-008 §2.2): it is a `201` even
when the estimate does not fit or the org has no budget in that currency; `budget_exceeded` and
`budget_unavailable` are answered only when the decision is not `DENY`. One transaction writes the
action, its snapshot (`levyrail.action.v1`, hashed by the server over the RFC 8785 form), the
policy decision, the hold and the expiry job.

Response `201` (replay `200`, same body) — fields fixed at creation only:

| Field             | Type   | Notes                                                                       |
| ----------------- | ------ | --------------------------------------------------------------------------- |
| `action_id`       | uuid   |                                                                             |
| `type`            | string |                                                                             |
| `execution_mode`  | enum   | `delegated` (`managed` only for an org enabled for the internal demo)       |
| `snapshot_schema` | string | `levyrail.action.v1` today; an open set (§1.9): a changed field is a new id |
| `snapshot_hash`   | string | 64 hex: what an approver sends back                                         |
| `expires_at`      | string | RFC 3339                                                                    |
| `policy`          | object | `{ "version": 3, "decision": "ALLOW" }`; `version` is `null` with no policy |

`decision` is `ALLOW` (authorization `AUTHORIZED` at once), `REQUIRE_APPROVAL` (`PENDING`; a
user approves the displayed hash) or `DENY` (`DENIED`, final, no hold). A `DENY` is a `201`: the
action exists and its receipt says which rules decided. Read the current state with `GET`.

After the proposal a person approves or rejects it (§3.4) and the agent may cancel it (§3.3), as
for a managed action. **Approving queues nothing**: the action is `AUTHORIZED` and `NOT_STARTED`
until the agent asks for its token (§4.2). Reject, cancel and an offer found expired at a decision
give the hold back in the same transaction, once. An offer nobody touches is ended by the `expire`
job the proposal queues for `expires_at` (a `DENY` has no hold and no job).

The fingerprint of a proposal, for the `Idempotency-Key`, is the hash of
`{type, execution_mode, payload, estimate}` (ADR-006 §2.8; an absent `execution_mode` counts as
`delegated`). `expires_at` is **not** in it: the same key with another `expires_at` is a `200`
replay of the original action, never a `409`.

| Status    | Code                                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400       | `validation_failed`, `idempotency_key_missing`                                                                                                    |
| 401 / 403 | `unauthorized`; `forbidden_scope`, `wrong_principal_kind`, `execution_mode_not_allowed`, `kill_switch_active`                                     |
| 409       | `idempotency_key_mismatch`; `budget_exceeded`, `budget_blocked` (nothing written, no hold); `policy_changed` (retryable: send the request again)  |
| 429       | `rate_limited`; `quota_exceeded` (§6.5; `Retry-After`)                                                                                            |
| 422       | `unknown_action_type`, `invalid_payload`, `budget_unavailable` (no budget in that currency), `invalid_expiry`; `sandbox_type_unsupported` (§4.16) |

### 4.1b `POST /v1/actions/{id}/undo` — propose the undo of an action (ADR-020)

Proposes a **new action** that reverses `{id}`. It goes through policy, approval, execution and
independent verification like any action, and has its own receipt. It never edits, hides or reopens
the original, and it writes no event on it (ADR-020 §2.7).

**Who may call it** (ADR-020 §3.5). Scope `actions:write` (an agent key) or `approvals:decide` (a
human key; a session by its role):

- An **agent key**, for its own agent's actions only. Another agent's action of the same org is
  `404`. The agent then executes a delegated undo as any delegated action (§4.2, §4.3).
- A **session** of a person with the approver role or above (§6.3b), for **managed** originals only
  (`cms.publish_post`), because Levyrail executes those. For a delegated original the answer is
  `409 not_undoable`, reason `agent_must_propose`: the agent proposes it with the SDK call.
- A **human key**, as a session (`403 session_required` where the session rule applies, §6.4). The
  undo records the person who proposed it, and the key takes that person's namespace (§1.6).

**Body:** `{ "summary"?: string }`, closed. `summary` is 1–500 characters on one line: the caller's
own words for the approver, never used to find the target. An unknown field is
`400 validation_failed`. The undo's payload is built by Levyrail from the original's snapshot and
stored evidence (ADR-020 §3.1), never taken from the request.

**Header:** `Idempotency-Key`, as §1.6. Two different keys for one original: the second is
`409 undo_exists`.

**Answer `201`:** the new action in the shape of §4.1, plus `undoes` (the original's id). Its
`policy.decision` is `REQUIRE_APPROVAL`, or `DENY` when the policy denies it. An undo is never
allowed without a person's approval (ADR-020 §2.4).

A reverse type (`cms.unpublish_post`, and those of ADR-020 §3.2) is accepted only here; how
`POST /v1/actions` refuses one is written with the first reverse type (ADR-020 §3.1).

| Status    | Code                                                                                                                                                                                                                              |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400       | `validation_failed`, `idempotency_key_missing`, `ambiguous_credentials` (a cookie and a key together)                                                                                                                             |
| 401 / 403 | `unauthorized`; `forbidden_scope`, `csrf_failed`, `session_required`, `insufficient_role`, `kill_switch_active`, `account_locked`                                                                                                 |
| 404       | `not_found` (another agent's or org's action, or no such id; never `not_undoable`)                                                                                                                                                |
| 409       | `not_undoable` (with `reason`); `undo_exists`; `target_busy` (another action on the same post is open, ADR-020 §2.1); `session_changed` (§6.3); `idempotency_key_mismatch`; `budget_exceeded`, `budget_blocked`; `policy_changed` |
| 429       | `rate_limited`; `quota_exceeded` (an undo is an action, §6.5)                                                                                                                                                                     |
| 422       | `sandbox_type_unsupported` (a sandbox undo of a delegated type, as its original type would be, §4.16); `budget_unavailable` (no budget in the currency of a delegated undo's zero hold)                                           |

**The order of the checks:** the lookup first (`404`); then the principal (a person and a
delegated original: `agent_must_propose`); then the original, in the order of ADR-020 §2.2
(`execution_not_succeeded`, `is_undo`, `type_has_no_undo`, then the live undo, `undo_exists`, then
`no_known_target`). The first that fails is the answer.

**`reason` of `409 not_undoable`** (ADR-020 §3.4), a closed list:

| `reason`                  | When                                                                                                                                                                                                                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execution_not_succeeded` | The original did not execute with `SUCCEEDED` (failed, unknown, or never started).                                                                                                                                                                                                                                    |
| `is_undo`                 | The original is itself an undo.                                                                                                                                                                                                                                                                                       |
| `type_has_no_undo`        | The original's type has no reverse (ADR-020 §3.3: money moved, a sent e-mail, `http.request`, …).                                                                                                                                                                                                                     |
| `no_known_target`         | Levyrail has no stored evidence of the object to reverse: for a managed original, an independent read that found the post published, with its version; for a delegated one, an object id whose read passed the identity and time checks (ADR-020 §2.2 item 5). An original whose content was erased answers this too. |
| `agent_must_propose`      | A person asked to undo a delegated original; only its agent can execute the undo.                                                                                                                                                                                                                                     |

**What the undo's receipt says** (ADR-020 §3.6): "reverses action <id>" and its own verification.
It never says the original did not happen, and the original's receipt is unchanged. The undo's
signed receipt is `levyrail.signed_receipt.v2`, which is v1 plus `undoes` (§6.6). `undone_by` is
never signed.

### 4.2 `POST /v1/actions/{id}/execution-token` — permission to execute

Agent key of the action's own agent, scope `actions:write`, `Idempotency-Key` required. Body
(optional): `{ "ttl_seconds": 1–600 }`; the server default is 600 and the server may only lower it
(a deployment sets a lower cap with `LEVYRAIL_EXECUTION_TOKEN_TTL_SECONDS`, 1–600: no ask and a larger
ask get the cap, a smaller ask its own). A token expires on a whole second of the database clock, at
the whole second of the request plus `max(ttl, 2)`: `ttl_seconds` 1 or 2 give a token that lives
between 1 and 2 seconds, never one the database's own window check could refuse for being too short.
Without signing keys, or if the window still closes during the request (a very long lock wait), the
answer is the retryable `503 service_unavailable` and nothing was written.

Response `201` (replay `200`, **the same token**): `{ "action_id", "execution_token",
"expires_at", "snapshot_hash" }`.
The token is a bearer secret for one result report: send it only in the body of §4.3, never log
it. It authenticates nothing by itself and selects no tenant.

- **One token per action, ever.** Not while one is live, not after `UNKNOWN`, not after `FAILED`.
  A retry of the work is a **new proposal** (new `action_id`, policy, hold, approval).
- Issued only if: no kill switch applies; the action is `delegated`, `AUTHORIZED` and unexpired;
  execution is `NOT_STARTED`; the budget hold can start. The same transaction moves execution
  `NOT_STARTED → DISPATCHING` and the hold `RESERVED → PENDING`.
- The token request keeps no fingerprint of its body: the same `Idempotency-Key` returns **the same
  token whatever the body** (`ttl_seconds` is not compared), another key is `409 token_already_issued`.
  A replay under a kill switch (§4.6) returns the stored token as it is now (it may be `revoked` or
  `expired`; a report made with it is a late report, §4.3).
- A token that is not reported before `expires_at` puts execution in `UNKNOWN` (reason
  `token_expired`): the customer may have executed. Levyrail never guesses `FAILED`.

| Status    | Code                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400       | `validation_failed`, `idempotency_key_missing`                                                                                                                                                                                                                                                                                                                                                                                                  |
| 401 / 403 | `unauthorized`; `forbidden_scope`, `wrong_principal_kind`, `kill_switch_active`                                                                                                                                                                                                                                                                                                                                                                 |
| 404       | generic `not_found`: unknown action, another tenant's, another agent's                                                                                                                                                                                                                                                                                                                                                                          |
| 409       | `token_already_issued` (other key); `action_not_executable` (not `AUTHORIZED`, expired, not `NOT_STARTED`, or a `managed` action; `detail` names the state, or `wallet_limit_changed` for an x402 action whose wallet limit changed: §4.14, or `budget_full`: the action holds `0`, its budget is full, and another hold of `0` waits for its outcome, ADR-004e); `hold_expired` (the hold expired) or `budget_blocked` (its budget is blocked) |

### 4.3 `POST /v1/actions/{id}/result` — report what happened

Agent key of the action's own agent, scope `actions:write`, `Idempotency-Key` required. **Never
closed by a kill switch**, so the ledger stays right.

| Request field        | Type   | Notes                                                                                                                                          |
| -------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `execution_token`    | string | The token of §4.2. Any string parses: a wrong, foreign, malformed or oversized one is the generic `404`, not a `400`.                          |
| `outcome`            | enum   | `succeeded`, `failed` (states it was **not** applied) or `unknown`                                                                             |
| `external_action_id` | string | Optional, 1–255 printable ASCII characters, no space. Information only, never proof.                                                           |
| `cost`               | object | `{ "state": "unknown" }` (hold stays pending, never 0) or `{ "state": "reported", "items": [...] }`                                            |
| `x402`               | object | Of an `x402.payment` action only (§4.14): what the agent paid. Required when `succeeded`, else optional. Another type with the block is `400`. |

A cost item (≤ 50): `provider_id` (`^[a-z0-9][a-z0-9._-]{0,62}$`), `provider_request_id` (1–255
printable ASCII characters, no space, so it never needs normalising), `amount_micros` (canonical
string, the estimate's currency) and an optional `usage` object kept as information: at most 32
entries, keys `^[a-z][a-z0-9_]{0,63}$`, values a string (≤ 256 characters, no control character),
an integer or a boolean; a key naming a tenant or user (`org_id`, `client_id`, `agent_id`,
`user_id`, `tenant`, `tenant_id`) is refused, and a `*_micros` key must be a canonical string. An
empty `items` list states the action cost nothing. An item whose `provider_id` and
`provider_request_id` the org already reported, **including an earlier item of the same report**,
is **not counted again** and is returned with `status: "duplicate"` (a counted one is
`"recorded"`; hard rule 7). If an operator had already settled the hold, nothing is metered and every
item is `"duplicate"` too (never `"recorded"`); what was reported is kept in a cost alert for a
person to read.

Response `201` (replay `200`): `{ "action_id", "execution_status", "evidence_level", "late",
"cost": { "state", "items": [{ "provider_id", "provider_request_id", "amount_micros",
"status" }] } }`. `late` is true when the token had expired or been revoked:
the report is stored and its cost recorded. A late report changes nothing but `DISPATCHING →
UNKNOWN` when the expiry has not been recorded yet, and never raises `evidence_level`; the answer
shows the current state (a read-back or an operator's resolution may already have concluded).

A reported cost **above the reservation** is recorded in full, an overage entry is added and the
budget is blocked: the next propose and token request answer `budget_blocked` until an operator
clears it.

What a report does to execution (ADR-007 §2.5), while the token is live:

| `outcome`                                          | Execution                                                                                                         |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `succeeded`                                        | `DISPATCHING → SUCCEEDED`; a verification job runs if the adapter has a plan                                      |
| `failed`                                           | `DISPATCHING → FAILED`, final; a retry is a new proposal                                                          |
| `failed` of an `x402.payment` naming a transaction | `DISPATCHING → UNKNOWN`, reason `failed_with_transaction` (§4.14); the answer shows `execution_status: "UNKNOWN"` |
| `unknown`                                          | `DISPATCHING → UNKNOWN`; leaves it only by observation or §4.7                                                    |

| Status    | Code                                                                                       |
| --------- | ------------------------------------------------------------------------------------------ |
| 400       | `validation_failed`, `idempotency_key_missing`                                             |
| 401 / 403 | `unauthorized`; `forbidden_scope`, `wrong_principal_kind`                                  |
| 404       | generic `not_found`                                                                        |
| 409       | `result_already_reported` (another key); `idempotency_key_mismatch` (same key, other body) |

The token is checked before the report: a token that is not this action's is the generic `404`,
even when the action already has its report.

### 4.4 `GET /v1/budget` — check the budget

Scope `actions:read`, agent or human key. Query: `currency` (required when the org has more than
one budget: without it, `400 validation_failed`; a malformed or repeated `currency` is also 400). It holds nothing and promises nothing: only propose reserves. One snapshot read:

`{ "budget_id", "currency", "period": { "start", "end" }, "limit_micros", "spent_micros",
"held_micros", "available_micros", "blocked", "blocked_reason" }`

All `*_micros` are canonical integer strings with **no digit bound** in an answer (the database
columns are unbounded). Only `available_micros` can be negative, after an overage. `blocked` is
true exactly when `blocked_reason` is set, and `period.end` is after `period.start`. Rounding: `spent` and `held` round **up**, `available` rounds **down**, so a client never
believes it has more than it has. No budget in that currency is `404 not_found`.

### 4.4a What waits for an owner in the budget (ADR-004d, `implemented`)

A person with the role `owner`, signed in (session; the writes with the CSRF header). Any key is refused,
an admin gets `403 insufficient_role`, and another org's id is the generic `404`.

- **`GET /v1/budget/open`** (`limit` 1 to 100, 25 by default, and `cursor`): `{ "blocks", "held", "next_cursor" }`, over the
  real and the sandbox budgets of every currency. `blocks` is every block in force, always complete (at
  most one for each action that was open at the first overage, and shown with its `reason`: `overage`, or
  another word shown as it is):
  `block_id`, `currency`, `sandbox`, `since`, `reason`, and the `operation_id` and `action_id` that caused
  it (null for none, or for a block older than this record). `held` is the page, oldest first:
  `operation_id`, `action_id` and `action_type` (null for a generation step), `currency`, `sandbox`,
  `held_micros` (**an estimate, never a cost**), `metered` (`{ "amount_micros", "currency" }`, what was reported so far; null when
  nothing was, which is not `0`), `since`, and
  `reason`: `no_cost_reported` or `usage_held_elsewhere`. An action whose execution is open is not in it,
  nor a generation step within one hour of its call.
- **`POST /v1/budget/held/{operation_id}/settle`** `{ "decision": "not_charged" | "charged_at_cap", "note" }`:
  `200 { "operation_id", "decision", "cost_status": "released" | "metered", "note", "decided_at",
"decided_by_user_id" }`. `not_charged` releases the hold; when part of the cost was reported already, that
  part stays and only the rest was not charged (`metered`). `charged_at_cap` makes the cost the held
  amount, or what was reported when that is more. The same decision again is a `200` with the stored
  answer. `409 cost_already_settled`: another decision, a
  report, or the release of a hold that was never used, came first. `409 execution_open`: the execution is
  open or has not started, so its cost may still be reported.
- **`POST /v1/budget/blocks/{block_id}/clear`** `{ "note" }`: `200 { "block_id", "note", "cleared_at",
"cleared_by_user_id", "budget_open" }`. It clears this block only; the budget opens with the last one. A
  block cleared before is a `200` with the stored clearing. Clearing changes no amount: the next proposal
  can still be `budget_exceeded`, and the next overage blocks again.

A `note` follows the rule of §4.7 (1 to 1000 characters) and is stored with the person and the time.

### 4.5 Policy

Policy is one document per org in immutable versions; no policy means `REQUIRE_APPROVAL` for
everything; an unreadable active version means `DENY` (ADR-008 §2.1–§2.3). The decision is taken
once at propose and shown on the receipt (§4.9); a new version never re-decides old actions.

- `GET /v1/policy` — scope `actions:read`: `{ "version", "document_hash",
"created_at", "document" }`, or `{ "version": null }` when the org has no policy.
- `POST /v1/policy/versions` — human key, scope `policies:write`; body
  `{ "document": { "schema": "levyrail.policy.v1", "default", "rules": [...] } }`. `201`
  `{ "version", "document_hash", "created_at" }`. A document that breaks ADR-008 §2.3 (more than
  100 rules, over 64 KiB, an `ALLOW` rule without `action_type`, `default: "ALLOW"`, an unknown
  key) is `422 invalid_policy`. An agent key is `403 wrong_principal_kind`. There is no `Idempotency-Key` (§1.6): a resend publishes another version with the same `document_hash`. If the stored active document can no longer be read by this contract, `GET /v1/policy` answers the generic `500 internal` and never a partial document (a proposal then is decided `DENY`, ADR-008 §2.3).

The policy document is public contract and is part of the OpenAPI schemas (`PolicyDocument`).
Cost thresholds in it are canonical integer micro-unit strings with a currency; a cost condition
names `lte_micros` or `gte_micros` (a currency alone would match every amount), and `gte_micros`
is not above `lte_micros`. An `ALLOW` rule decides without a person, so the schema refuses
everything that could make a rule broader than it reads:

- an `ALLOW` rule **must name `action_type`** (ADR-008 §2.3); a rule without it is refused, also
  when the stored document is parsed, which then fails closed to `DENY` (`policy_unreadable`);
- an `action_type` is an exact type or `<domain>.*`, never a bare `*`;
- a host is lower case, exact or `*.suffix` with **at least two labels** after the star (`*.com`
  is refused; a public-suffix list is not applied, so `*.co.uk` passes), at most 253 characters;
- a `url_prefixes` entry is `http://` or `https://`, a lower-case host, an optional port and a
  path, at most 2048 characters, and **nothing else**: no userinfo, query, fragment, backslash,
  `*`, empty host, `.` or `..` segment, or encoded `.`, `/` or `\`, because the server compares
  scheme, host and path of the normalised URL and would drop the rest; nor an empty path segment
  (`//`); a port is 1 to 65535 without a leading zero; a `%` is followed by two hex digits. A
  prefix matches on a path-segment boundary (`/v1` does not match `/v10/`) and on the whole host
  (`https://api.example.com` does not match `api.example.com.evil.com`), after one normalisation
  on both sides (decode percent-encoded unreserved characters, upper-case the hex of the rest):
  that is the evaluator's rule (ADR-008 §5.4). A host or prefix in a policy never widens what the
  verifier may fetch: it keeps its own address blocks (ADR-001c);
- `target` names `hosts` or `url_prefixes` (an empty `target` is refused); `action_type`, `hosts`
  and `url_prefixes` lists are never empty;
- a time window is UTC `HH:MM` to `HH:MM`, may wrap midnight, `from` differs from `to`, and names
  one to seven distinct days;
- a rule `id` is `^[a-z0-9][a-z0-9_-]{0,63}$` and unique in the document, because receipts cite
  rules by id; at most 100 rules; every object is strict.

A document that fails any of this is `422 invalid_policy` on publish. Only the canonical size
(at most 64 KiB) is left to the server.

**How a rule is read** (the evaluator of ADR-008 §2.2, written out in
`docs/lev-012/spec-policy-evaluator.md`; this is what a policy author can rely on):

- A rule matches when every condition in its `when` matches; an empty `when` matches every action.
  The `hosts` and the `url_prefixes` of one `target` are ORed: one entry matching is enough.
- **A time window** is read in UTC: `from` is inclusive, `to` is exclusive, and a window that wraps
  midnight belongs to the day it starts on (`days` names the day the window starts, so a window
  from `22:00` to `06:00` listed for `fri` covers Friday 22:00 up to Saturday 06:00).
- **A condition that cannot be evaluated is read against the caller:** it does not match an `ALLOW`
  rule and it matches a `DENY` or `REQUIRE_APPROVAL` rule. For `url_prefixes` that is a target URL
  whose path contains an encoded `.`, `/`, `\` or `%`, a backslash, a `;`, a `%` not followed by two
  hex digits, an escaped control character (`%00` to `%1f`, `%7f`), escapes that are not valid
  UTF-8 (an overlong `%c0%ae` is `.` to a broken decoder), an escaped `?`, `#` or `;`, a path
  segment that starts or ends with a space or ends with a dot (`/admin%20` and `/admin.` are
  `/admin` to a server that trims), or an empty segment (`//`): a server may
  read such a path as another one, so no prefix is trusted to have matched it (a `DENY` prefix
  still holds). A stored prefix whose path holds one of these forms can match no target by prefix,
  and its plain text says so. Host entries are evaluated anyway.
- A path is compared byte for byte after the one normalisation above, so `/Admin` is not `/admin`;
  a `DENY` for a server that treats paths case-insensitively is written as a host rule. A host
  entry names the host on every port.
- A rule that matches is listed in the receipt's `matched_rules` in document order, the winning
  one included; the most restrictive effect wins whatever the order of the rules (`DENY` over
  `REQUIRE_APPROVAL` over `ALLOW`).

### 4.5a `POST /v1/policy/preview` — what a draft would have decided

A person, with a **session** of the dashboard (CSRF as for every write of the dashboard, §6.1), asks what a **draft** policy would have decided
for the org's own actions of the last 7 or 30 days (docs/debut/f5-sandbox-replay-spec.md §2, §5).
It is a read: no `Idempotency-Key` (§1.6), nothing written to tenant tables or events, one
read-only transaction. A key is `403 session_required`. It is a `POST`, so it needs the
`X-CSRF-Token` header even though it writes nothing: missing or wrong is `403 csrf_failed` (§6.1).

Request, closed: `{ "document": PolicyDocument, "period_days": 7 | 30 }`. The document is checked
exactly as a publish checks it (§4.5), before anything is read: a bad draft is `422 invalid_policy`.

`200`: `{ "data": [Row], "totals": [{ "then", "draft", "count" }], "require_approval_net", "more" }`.
Each `Row` is `action_id`, `type`, `created_at`, `decision_then` (what the active policy decided at
the time), `decision_draft` (`ALLOW`, `REQUIRE_APPROVAL`, `DENY`, or `unreadable` when the stored
action cannot be evaluated; an undo is never `ALLOW`: it always needs a person, §4.1b) and
`matched_rule_ids` (the draft's rule ids, never payload text). Sandbox actions are listed too,
and each row carries `sandbox` (§4.16). Newest first, at most 500; `more` says rows exist
beyond them. `totals` holds only the pairs whose count is above 0. `require_approval_net` is the
number of actions the draft would send to a person minus the number the active policy did, so it
may be negative. The replay evaluates each action as of its own
`created_at`; a difference of a few milliseconds at the edge of a time window is possible and is
stated on the screen.

### 4.5b Policy templates and `PUT /v1/policy` (ADR-026)

**The catalog.** A template is a pure function in the contract package
(`packages/contracts/src/api/policy-templates.ts`, `@levyrail/contracts/api`) that renders an
ordinary `levyrail.policy.v1` document from a closed set of typed parameters. There is no route
that lists or renders templates, no table and no org-made template. `renderPolicyTemplate(id,
params)` returns `{ "ok": true, "document" }` or `{ "ok": false, "errors": [{ "param", "reason" }] }`,
with `reason` one of `missing`, `unknown_key`, `out_of_bounds`, `invalid_host` and `duplicate`; it
refuses, never clamps. `param` is `id` (`unknown_key`) for an unknown or malformed template id,
`params` (`out_of_bounds`, ahead of one `missing` per parameter) when `params` is not an object, and
`cost_cap.<key>` for an unknown key inside `cost_cap`; an `invalid_host` or a `duplicate` also gives
`index`, the entry's place in `hosts`. A refusal always has at least one error. An id is `^[a-z0-9-]{1,48}\.v[1-9][0-9]*$`; a published id never changes, and
a superseded one still renders but is not offered (`current: false`).

Parameters (ADR-026 §2.2):

- `hosts`: 1 to 20 exact hosts, each once, each passing the host rule of §4.5, never a `*.`
  pattern, and never a host that parsers read differently (ADR-025 §2.2: a last label of digits or
  starting with `0x`, a label with `--` in its third and fourth places, a label outside lower-case
  letters, digits and hyphens): `invalid_host`.
- `cost_cap`: `{ "currency", "lte_micros" }`, the currency three upper-case letters and the amount
  a canonical integer micro-unit string from `"1"` to `"5000000"` of that currency, with no
  conversion between currencies.

The catalog of v1, `H` the hosts as typed and in that order, `C` the cost cap:

- `ask-first.v1`, "Ask before every action", no parameter:
  `{ "schema": "levyrail.policy.v1", "default": "REQUIRE_APPROVAL", "rules": [] }`. It is the
  policy every org starts with; it publishes a version, so the org then has a policy.
- `wordpress-ask-first.v1`, "For WordPress posts", `hosts`: `default` `DENY` and one rule
  `{ "id": "tpl-wp-ask", "effect": "REQUIRE_APPROVAL", "when": { "action_type": ["cms.*"],
"target": { "hosts": H } } }`. A `cms.*` action on one of the hosts, or with no readable target,
  waits for a person; **every other action is denied**, a `cms.*` action on another host included.
- `own-api-calls.v1`, "For calls to your own APIs", `hosts` and `cost_cap`: `default`
  `REQUIRE_APPROVAL` and one rule `{ "id": "tpl-api-allow", "effect": "ALLOW", "when": {
"action_type": ["http.request"], "target": { "hosts": H }, "estimated_cost": { "currency":
C.currency, "lte_micros": C.lte_micros } } }`. It allows **any HTTP method**, a `POST` or `DELETE`
  included, on **any port and both `http` and `https`** of those hosts. The cost condition reads
  the **estimate the customer declared**: it is not a spending limit, which only a budget sets
  (§4.4).

No template has a `default` of `ALLOW`, an `ALLOW` rule without one exact `action_type` and a
`hosts` target, or an `ALLOW` rule for `cms.*`, `x402.*` or another money-moving type. Rule ids
start with `tpl-`; that is a hint for a reader, **not proof** that a rule came from a template,
since anyone may write such an id. No field records which template a version came from.

**`PUT /v1/policy`** (`implemented`): a person publishes a version only if the org is still at the
version they saw. A human key with `policies:write` or a session with the CSRF header (§6.1),
minimum role `admin` (ADR-017 §2.2). Body, closed, both members required:
`{ "if_version": integer ≥ 1 | null, "document": PolicyDocument }`, `null` meaning "the org has no
policy". No `Idempotency-Key` (§1.6). `201` with the body of `POST /v1/policy/versions`
(`version`, `document_hash`, `created_at`); the version is stored exactly as that route stores
one.

- `409 policy_version_conflict` (not retryable), nothing written and no version number used, when
  `if_version` is a number that is not the active version, a number for an org with no policy, or
  `null` for an org that has one. The problem names no value of the stored policy: read
  `GET /v1/policy` and let the person decide again. The server never merges two saves.
- The check holds under concurrency: of two saves made from one version exactly one succeeds. A
  serialization failure of the database is the generic error, never this `409`.
- Order of refusals: credential, CSRF for a session (`403 csrf_failed`, checked with the
  credential), scope (`403 wrong_principal_kind` for an agent key holding `actions:read`, otherwise
  `403 forbidden_scope`), role (`403 insufficient_role`), body shape (`400 validation_failed`),
  document (`422 invalid_policy`), version (`409 policy_version_conflict`).
- A lost answer is never resent by itself (§1.8). The save applied if `GET /v1/policy` shows the
  version sent plus one (`1` after `null`) with the `document_hash` of the document sent.

`POST /v1/policy/versions` is unchanged (frozen, §1.9) and keeps having no precondition.

### 4.6 Kill switch

Three scopes: `global` (operator only, no public route), `org` and `api_key` (a user of that
org). While one applies: propose and token requests answer `403 kill_switch_active` (the problem
carries a `scope` member, `global`, `org` or `api_key`, and never a reason); issued tokens are
revoked and their actions reach `UNKNOWN` (`token_revoked`); result reports are **still
accepted**; approve, reject, cancel and every read are unchanged (ADR-008 §2.5).

A locked account (ADR-005 §2.4) is the org kill switch set by the operator, and it answers differently:
`403 account_locked` on every route for every key and session (§6.1), not `kill_switch_active`.
A switch a tenant sets itself blocks propose and token requests only, as above; it never locks the
account.

- `POST /v1/kill-switch` — human key, scope `kill_switch:write`:
  `{ "scope": "org" | "api_key", "api_key_id"?: uuid | null, "state": "on" | "off", "reason": string }`
  → `201` `{ "scope", "api_key_id", "state", "reason", "occurred_at" }` (the **current row** of the switch: written now, or already in the state asked, in which case nothing is written and the row shown is the older one). Only a switch that was never set and is switched `off` has no row: the answer is `200` with the same body (what was asked, `occurred_at` the server's time). A client reads the state back from the body and never relies on `201` versus `200` to know whether something was written. `api_key_id` is required
  for `api_key` and absent (or `null`, as an answer shows it, so a client can send back what it
  read) for `org`; there is no `global` scope here. `reason` is text a person can read, at most
  500 characters, under the rule of §4.7. While the switch's lock is busy the setter waits for a bounded time; if it cannot take the lock the answer is `503 kill_switch_busy` and **nothing was changed** (docs/lev-012/spec.md §5.1). An `api_key_id` that is unknown, or a key of another org,
  is the generic `404 not_found` (§1.4: an id of another tenant is never told apart from none) —
  C1 confirmed this on the PR that merged the route (#527). A `reason` that holds what the database
  refuses (a secret-shaped value) is `400 validation_failed`. A replay of an `Idempotency-Key` of a
  token request under a switch returns the stored token (§4.2); a switch never rewrites it.
- `GET /v1/kill-switch` — scope `actions:read`: `{ "org": { "state", "since" },
"api_keys": [{ "api_key_id", "state", "since" }], "global": { "state": "on" | "off" } }`. A
  tenant sees "global on", never the reason, and never another tenant's id. `since` is the time of
  the latest row (UTC); it is `null` only for an `off` switch that never had a row.
  **Who set it (LEV-019, additive, §1.9):** the `org` object and each `api_keys` entry may carry
  `set_by` (`person`, `system`, or `operator` for the operator's lock of the account; a client ignores a value it does not know) and, for `system` only, `rule` (the anomaly rule that
  turned it on, e.g. `failure_burst`); both are absent on an `off` switch that never had a row and on
  a row written before LEV-019. Never the reason text. A person turns a `system` switch off with the
  same `POST /v1/kill-switch`; nothing else does.

### 4.6a Anomaly alerts and settings (LEV-019, `implemented`)

Behaviour: `docs/debut/f4-anomaly-kill-switch-spec.md` and ADR-008 §2.5a. Three routes, **person
only**: a session or a human key. An agent key is `403 wrong_principal_kind` on all three, for the
reads too: the alerts and the guard's own settings are the org's, and an agent already sees its
own switch in `GET /v1/kill-switch`. The org comes from the credential (hard rule 2); there is no
tenant, key or rule filter and no query parameter (a query parameter is `400 validation_failed`).

- `GET /v1/anomaly/alerts` — scope `actions:read`: `{ "data": [Alert], "more": boolean }`, newest
  first, **at most 100**, no cursor (it does not wait for the paging of §4.8); `more` is `true` when
  older rows exist. `Alert`: `id`, `rule` (a plain string; documented values `spend_rate`, `failure_burst`, `overage`, and a client ignores one it does not know),
  `recorded_at`, `window_start`, `window_end`, `observed` and `threshold` (integers: a count, or for
  `spend_rate` a percentage), `api_key_id` (the key a `failure_burst` was counted for, else `null`),
  `budget` (`{ "budget_id", "currency" }` for `spend_rate` and `overage`, else `null`),
  `spend` (`{ "observed_micros", "limit_micros" }`, integer strings, `spend_rate` only: the exact
  figures the comparison used; else `null`) and `kill_switch` (`{ "scope": "org" | "api_key", "api_key_id" }`
  of the switch this alert turned on, or `null` when it only alerted or a switch was already on).
  An alert holds counts and ids only: no payload, no reason text, no secret.
- `GET /v1/anomaly/settings` — scope `actions:read`: the **effective** values, defaults applied on
  the server: `{ "spend_rate": { "enabled", "threshold" (1–100), "auto_switch": "on" | "off",
"source": "default" | "set" }, "failure_burst": { …, "threshold" (1–1000) }, "overage":
{ "enabled", "source" }, "updated_at": string | null }`. `overage` only alerts: it has no threshold
  and never switches. `updated_at` is `null` while every value is a default.
- `PUT /v1/anomaly/settings` — scope `kill_switch:write`, a person; with a session cookie a CSRF
  token is asked for (§6.1). Body: the **whole** object, `{ "spend_rate": { "enabled", "threshold",
"auto_switch" }, "failure_burst": { … }, "overage": { "enabled" } }` (no `source`, no
  `updated_at`; an unknown field, a threshold outside its range or not an integer, or a missing rule
  is `400 validation_failed`). Answer `200` with the stored settings as the `GET` shows them.
  Idempotent by **state** (§1.6): the same body again changes nothing and takes no `Idempotency-Key`;
  two saves race by the last one winning (there is no `version`). Every save is recorded by the
  server with the person who made it (`anomaly_settings_events`), never by a field of the body.
  A save that cannot complete answers a `503 service_unavailable` (retryable): **nothing was
  changed**, and the client reads the settings again.

A switch an alert turned on is shown as such by `GET /v1/kill-switch` (`set_by` `system`, `rule`); only a
person turns it off.

### 4.7 `POST /v1/actions/{id}/resolution` — settle an `UNKNOWN`

Human key, scope `approvals:decide`, a user of the action's own org. Body: `{ "resolution":
"confirmed_not_written" | "confirmed_executed", "note": string }`. `confirmed_executed` is for
delegated actions only. The note is **text a person can read**: at most 1000 characters counted
after NFC and LF, well-formed Unicode, no control character except line feed and tab, and at
least one letter, digit, punctuation mark or symbol (spaces, invisible characters, combining marks
and fillers alone are blank). No bidirectional override or isolate (U+202A to U+202E, U+2066 to
U+2069) and no tag character (U+E0000 to U+E007F) either: they let a note display something other
than what is stored, or hide text from a reader. Right-to-left text itself is fine. Anything else
is `400`. The same rule gives the kill switch's
`reason` (at most 500). The server stores the text after `normalizeText`. Answers `200`
`{ "action_id", "execution_status": "FAILED" | "SUCCEEDED", "evidence_level": "self_reported" }`
(the operator's word, never `verified`); `409 not_unknown` when the action is not `UNKNOWN` (or
is already settled the other way). `confirmed_executed` on a `managed` action is `400
validation_failed` (`detail` "delegated only"). The same resolution again is a `200` with the same
answer (idempotent by its natural key, like a decision and a cancel, §1.6). Nothing else leaves
`UNKNOWN`: not a late report, not a timer, not a new token (ADR-007 §2.4).
`confirmed_not_written` stores the note as its evidence, the person's word (migration 0014).

**A resolution never changes the cost.** The hold of a delegated action that is `UNKNOWN` stays
`PENDING` until an operator settles it with a separate act (`operator_settle_unknown`, ADR-004b §3:
`not_charged` releases it, `charged_at_cap` meters the cap); the receipt shows that cost as
`pending` meanwhile, never `"0"` (hard rule 7). A public route for that act is a **new
operation** after the freeze (adding one is allowed, §1.9). This holds when no report recorded the
cost: if a report (live or late, with `cost.state: "reported"`) recorded it, the hold is metered
(`record_reported_usage`) and the receipt shows that amount.

### 4.8 `GET /v1/actions` — list

Scope `actions:read`; an agent key sees its own agent's actions of its own kind (§4.16: a sandbox
key its sandbox actions, a real key its real ones), a person the org's of both kinds, each row
with its `sandbox` (§4.9). Query, all optional:
`authorization_status`, `execution_status`, `verification_status` (the closed lists of §3.1),
`type`, `execution_mode`, `limit` (plain digits, 1 to 100, default 25) and `cursor` (the opaque
`next_cursor` of the previous page). There is no tenant, agent or site filter: the scope comes
from the key. Answer `200`: `{ "data": [<body of §3.1>], "next_cursor": string | null }`, newest
first, ties by id; `next_cursor` is `null` on the last page. A filter value outside its list, a
`limit` outside 1 to 100, a query parameter this section does not name, a parameter given twice
and a `cursor` that cannot be read are `400 validation_failed`.

### 4.9 Additions to the status and the receipt

`GET /v1/actions/{id}` and the receipt gain, as new response fields:

| Field            | Where                | Values                                                                                                                                                                                                                                                                                 |
| ---------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execution_mode` | status, receipt      | `managed`, `delegated`                                                                                                                                                                                                                                                                 |
| `evidence_level` | status, receipt      | `null`, `self_reported`, `observed`, `verified` (ADR-007 §2.8)                                                                                                                                                                                                                         |
| `policy`         | receipt              | `{ version, decision, matched_rules, document_hash, reason? }`; `version: null` and `reason: "no_policy"` with no policy, `reason: "policy_unreadable"` for a stored version that cannot be read                                                                                       |
| `report`         | receipt, `execution` | the customer's report: `outcome`, `late`, `external_action_id`, `reported_at`; `null` before one                                                                                                                                                                                       |
| `token`          | receipt, `execution` | `{ issued_at, expires_at, state }`, `state` is `live`, `redeemed`, `expired` or `revoked`; it is `redeemed` once a report exists, also when the token had expired or been revoked (`report.late` says that the report came after the expiry or the revocation); `null` before one      |
| `receipt_id`     | receipt              | `rcpt_<action_id>`; one receipt per action                                                                                                                                                                                                                                             |
| `target.kind`    | receipt, `target`    | `cms_post` (`site_id`, `post_id`, `draft_version`, and `host`: the site's public host as in the signed payload, never recomputed from `base_url`, ADR-018a §2.5; absent when not public) or `generic` (`host` and `url` when the adapter names a target); `target` is always an object |
| `vat`            | receipt              | VAT information of a settled action with facts (§4.13); `null`, `{ "status": "pending" }` or the block; additive, absent reads as `null`                                                                                                                                               |
| `sandbox`        | status, receipt      | `true` for an action proposed with a sandbox key, `false` for every other, old actions included; always present (§4.16, ADR-014 §2.6)                                                                                                                                                  |
| `signatures`     | receipt, public      | the action's own signatures, newest version first, and `unsigned_reason` beside them (§6.6d); `planned`: absent until signing runs on production                                                                                                                                       |
| `anchors`        | receipt, public      | where each signature sits in a day's Merkle tree and that tree's record on chain, in the order of `signatures` (§6.6e); `planned`: absent until production anchors on mainnet                                                                                                          |

`workflow_id`, `site_id` and `post_id` are **nullable** in the status answer (ADR-006 §2.7).
`evidence_level` follows verification down as well as up and is independent of the execution
status: `SUCCEEDED` with `self_reported` means "the customer says it succeeded", and a
self-reported outcome is never shown as observed or verified (hard rule 6).

Cost lines of an action carry the four values of ADR-004 §1 — `estimated`, `reserved`,
`metered`, `reconciled` — each a tagged amount (§3.2 rule 3). An action's line has `kind: "action"`
(next to `publish` and `generation`). New `basis` values: `server_cap` and `customer_estimate`
(estimated) and `customer_reported` (metered; shown as "self-reported by the customer"); on an
`action` line `reconciled` is `not_applicable`, there is no billing source. A customer figure is
never labelled `provider_usage`. `kind`, `basis` and the verification `check` (`http_check` and `connector_read` are new)
are open sets (§1.9). Amounts that are fractional
carry `exact: { "num", "den" }` and `amount_micros` rounded **up** (ADR-004b §4).

A cost line is `{ kind, operation_id, cost_status, amount, estimated?, reserved?, metered?,
reconciled?, duplicates? }`: `amount` is the best known value (the reconciled one, else the
metered one). `cost_status` says what each value can be (ADR-004a §2, ADR-004b §4). `p` is
pending, `k` known, `n` not applicable:

| `cost_status`    | `amount`   | `estimated` | `reserved` | `metered` | `reconciled` |
| ---------------- | ---------- | ----------- | ---------- | --------- | ------------ |
| `NOT_APPLICABLE` | `n`        | `n`         | `n`        | `n`       | `n`          |
| `RESERVED`       | `p`        | `k`         | `k`        | `p`       | `p` or `n`   |
| `PENDING`        | `p`        | `k`         | `k`        | `p`       | `p` or `n`   |
| `METERED`        | `k`        | `k`         | `n`        | `k`       | `p` or `n`   |
| `RECONCILED`     | `k`        | `k`         | `n`        | `k`       | `k`          |
| `RELEASED`       | `k` or `n` | `k`         | `n`        | `n`       | `n`          |

- **A hold is spelled one way.** While a line is `RESERVED` or `PENDING`, its `amount` is
  `pending` (never a known 0, hard rule 7) and `reserved` is always present, as the hold, a `known`
  amount: a line that holds money says how much. A `pending` amount may name the held figure as `reserved_micros`; when the line also has
  `reserved`, the two are equal. `reserved_micros` appears on no other value. An estimate and a
  hold are labelled `server_cap` or `customer_estimate` on every line, and the hold is the
  estimate: while both are known they have the same `amount_micros` (ADR-004a §2, ADR-007 §2.6).
- **`amount` is a value the line shows.** A `METERED` line has `metered` and a `RECONCILED` line has
  `reconciled`, and `amount` is that value: the same figure, `basis`, `level` and `exact`. The
  other values are optional (`reserved` is required on an open line, above). A `RELEASED` line spent nothing, so its `amount` is `known` or
  `not_applicable`, never `pending`; a `known` amount on a cap or estimate basis is `"0"`, so an
  estimate can never stand as money spent. Its `estimated` still shows the original estimate, as
  what was estimated, never as what was spent (ADR-004b §4). A charge billed after the release is real and keeps its own label
  (`provider_billing`, or `operator_decision`; ADR-004b §3).
- **A line has an operation** (`operation_id` is not null) unless its status is `NOT_APPLICABLE`.
- **A line of kind `action` never carries `provider_usage` or `provider_billing`**, because a
  customer's figure is never the provider's. Its `amount` uses `server_cap`, `customer_estimate`,
  `customer_reported` or `operator_decision`; its `metered` is `customer_reported`, or
  `operator_decision` when an operator settled an unknown outcome at the cap by the separate act of
  ADR-004b §3 (not by the resolution of §4.7, which never changes the cost; a new `basis`); its `reconciled` is `not_applicable` and its status is never `RECONCILED`.
- **`level`** (the billing level of a reconciled amount) appears only on `reconciled` and on the
  `amount` of a `RECONCILED` line, and every reconciled value has one (`cost_entries_level`).
  **`duplicates`** (≤ 50, only on a line of kind `action`) lists the items of the customer's
  reports that were already recorded (§4.3). Each is an item of §4.3 with its three
  fields `provider_id`, `provider_request_id` and `amount_micros`; they are shown, not counted again.

An `exact: { num, den }` is a fraction in lowest terms with `den` ≥ 2, and `amount_micros` is its
ceiling: a receipt never states less than the exact value. On a line, `num` and `den` have at most
19 digits, which keeps reducing them cheap. The total follows from the lines. It is `pending`
exactly when a line is `pending`, with `known_micros` for what is known so far; and its
`amount_micros` (or `known_micros`) is the ceiling of the **exact sum** of the known lines' exact
values, never the sum of rounded lines. When that sum is not a whole number the total carries it as
`exact` (its `den` has at most 3800 digits, what 200 lines can add up to), and only then. Example:
two lines of 1/3 each total `1` with `exact` 2/3, not 2.

`basis`, `kind` and `note` are lower-case labels (`^[a-z][a-z0-9_]{0,63}$`); `level` is
`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. The database keeps `cost_entries.level` as free text, so the
same shape is asked of it by an issue to C1. Answer amounts are canonical, non-negative and have
no digit bound.

### 4.10 Problem codes of delegated mode

Codes marked ◇ are named by an ADR; the others are C3's, confirmed by C1. All are in `PROBLEMS`
(`packages/contracts/src/problem.ts`). A code cannot be renamed after it. A token request that cannot start is `409 budget_blocked` (the budget is blocked, as for a proposal) or `409 hold_expired` (the hold ran out).

| Code                             | Status | Retryable | Meaning                                                                                                                |
| -------------------------------- | ------ | --------- | ---------------------------------------------------------------------------------------------------------------------- |
| `unknown_action_type` ◇          | 422    | no        | No adapter is registered for `type`.                                                                                   |
| `invalid_payload`                | 422    | no        | The payload breaks the canonical rules or its adapter schema.                                                          |
| `invalid_policy`                 | 422    | no        | A policy document breaks ADR-008 §2.3.                                                                                 |
| `budget_unavailable`             | 422    | no        | No budget for the estimate's currency.                                                                                 |
| `budget_exceeded` ◇              | 409    | no        | The hold does not fit the budget, or it is `0`, the budget is full, and another hold of `0` is open (ADR-004e).        |
| `budget_blocked` ◇               | 409    | no        | The budget is blocked (for example after an overage).                                                                  |
| `wallet_not_registered` ◇        | 409    | no        | An `x402.payment` for a wallet no person has set limits for (§4.14); nothing is written.                               |
| `wallet_recipient_not_allowed` ◇ | 409    | no        | The `pay_to` is not on the wallet's list of recipients (§4.14); nothing is written.                                    |
| `wallet_limit_exceeded` ◇        | 409    | no        | The payment breaks a limit of its wallet; the problem has `limit` and, for a day or month, `held` (§4.14).             |
| `execution_mode_not_allowed`     | 403    | no        | A customer key asked for `managed`.                                                                                    |
| `kill_switch_active` ◇           | 403    | no        | A kill switch applies; the problem has a `scope` member.                                                               |
| `policy_changed`                 | 409    | yes       | The org's policy changed while the action was being proposed; send the request again (LEV-012, A6.2).                  |
| `policy_version_conflict`        | 409    | no        | `PUT /v1/policy`: the active version is not `if_version`; nothing was written (ADR-026 §2.5, §4.5b).                   |
| `kill_switch_busy`               | 503    | yes       | The kill switch was **not** changed (its lock did not come in time); send the request again. `Retry-After` when known. |
| `token_already_issued` ◇         | 409    | no        | The action already has its one token.                                                                                  |
| `result_already_reported` ◇      | 409    | no        | The action's one report exists.                                                                                        |
| `action_not_executable`          | 409    | no        | Token requested in a state that does not allow it.                                                                     |
| `hold_expired`                   | 409    | no        | The budget hold of the action expired before the token was requested.                                                  |
| `not_unknown`                    | 409    | no        | Resolution requested for an action that is not `UNKNOWN`.                                                              |
| `cost_already_settled` ◇         | 409    | no        | `POST /v1/budget/held/{operation_id}/settle`: another decision, a report or a release settled the cost first (§4.4a).  |
| `execution_open` ◇               | 409    | yes       | The execution of the held cost is open or has not started, or its generation call is less than an hour old (§4.4a).    |
| `not_undoable` ◇                 | 409    | no        | The action cannot be undone; the problem has `reason` (§4.1b).                                                         |
| `undo_exists` ◇                  | 409    | no        | The action already has a live undo (§4.1b).                                                                            |
| `target_busy` ◇                  | 409    | no        | An undo was proposed while another action on the same post is open (§4.1b, ADR-020 §2.1).                              |

### 4.11 The `http.request` payload (public contract)

`type: "http.request"` is the generic adapter: the customer performs the request, Levyrail never
sends it. Its payload, `levyrail.http_request.v1`, says what will be done, so that a policy can decide
on the target and an approver can read it. The full rules are in docs/lev-013/spec.md §4; the
evidence of its verification is `http_check` (§5 there). The shape is closed: any other key, at
any level, is `422 invalid_payload`.

| Field                 | Type   | Notes                                                                                                                          |
| --------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `method`              | string | `GET`, `HEAD`, `POST`, `PUT`, `PATCH` or `DELETE`, upper case                                                                  |
| `url`                 | string | Absolute `https` URL, see below                                                                                                |
| `summary`             | string | 1–500 characters, not blank, shown to the approver                                                                             |
| `body_sha256`         | string | Optional, 64 hex: binds the body the customer will send, without storing it                                                    |
| `verification`        | object | Optional. Without it the result is self-reported and never `verified`                                                          |
| `verification.check`  | string | `http_check`                                                                                                                   |
| `verification.url`    | string | A public `https` URL whose host is a dotted DNS name (not `localhost`, `.local` or `.internal`); Levyrail reads it anonymously |
| `verification.expect` | object | `status` (integer 200–299), and optionally `body_contains` (1–256 characters) and/or `body_sha256`                             |

`url` and `verification.url` are parsed by the WHATWG URL rules: scheme `https` only, no userinfo,
no fragment, **no query string** (a query is where keys and signed tokens travel, and the URL is
hashed, shown to the approver and kept in append-only rows; what the request asks for goes in
`summary`), at most 2 048 characters. The canonical value is the parser's `href` (host
lower-cased, IDN as punycode, default port dropped); a URL that needs repair is refused. There is
no header, cookie, token or body field: a secret has no place to go, so none is stored or hashed.

The action's **target** is `{ host, url }` of `url` (`host` with a non-default port, for example
`api.example.com:8443`), and a policy condition reads it (§4.5). `url` may point anywhere the
customer can reach, a private address included, because Levyrail does not call it; the public
receipt leaves such a host out (§6.6). The `estimate` is the customer's declared figure, basis
`customer_estimate`. A refusal is `422 invalid_payload` with a closed `code`: `unknown_field`,
`missing_field`, `invalid_method`, `invalid_url`, `invalid_summary`, `invalid_hash` or
`invalid_verification`.

**A check that can verify** (ADR-006 §7, amendment A1, accepted; `planned` until the deploy of 28/12).
`verification` makes the action verifiable only when it is **eligible**:

- the host name of `verification.url` equals the host name of `url` (canonical, without the port,
  one trailing dot removed; exact, so `www.example.com` is not `example.com`);
- `expect` declares `body_contains` and/or `body_sha256`.

Any other declared check is still accepted with the rules above and kept in the payload and the
snapshot hash, so the approver sees it. Its stored plan is empty: verification stays `NOT_CHECKED`,
the evidence `self_reported`, and the receipt is not publishable. The status object and the
receipt carry `verification.check_ineligible`: `check_not_on_target` or `check_status_only`. It is
null when no check is declared, the check is eligible or the content is erased. It is additive and
optional: absent on an older answer, read as null. It is not in the signed payload.

An observation takes an `http.request` out of `UNKNOWN` only after a result report of `unknown`
made while its token was live. After an unused, expired or revoked token, or a late report, a
`present` read is stored and the action waits for a person (ADR-006 §7.2 item 3).

### 4.12 `GET /v1/report` — the month, counted by the database

`GET /v1/report?month=YYYY-MM` (a **session** of a person of the org; a key is `403 session_required`)
returns one calendar month in UTC of the session's client (the client the session is bound to,
chosen with `POST /v1/session/client`, §6.3a), counted by the database in **one snapshot**: the page adds
nothing (docs/debut/f3-whitelabel-report-spec.md §2, §4). The query is closed: `month` only, and a
month that is not `YYYY-MM`, or is in the year `0000` or is `9999-12` (months the database cannot
read), is `400 validation_failed`.

`200`: `month`, `generated_at`, then:

- `totals`: plain integers: `proposed`, `approved_by_person`, `refused_by_person`, `refused_by_policy`,
  `succeeded`, `failed`, `unknown` (the ledger's end states, never merged), `in_progress`, and
  `succeeded_by_evidence` (`verified`, `observed`, `self_reported`).
  ADR-027 §7, A2 (accepted 26/12/2026), served: `invalidated` and `expired` (the rows whose `approval`
  says so; neither is also in `in_progress`) and `verification_failed` (the successes whose own
  independent read did not match: a part of `succeeded`, not next to it). The contract still has the three
  as optional keys; they become required in the next change (ADR-027 §7.3), after which the route's
  self-check refuses a body without them.
- `cost`: one element per currency, `metered_micros`, `self_reported_micros`, `measured_micros`,
  `reconciled_micros` (integer strings) and `pending_actions` (a count). **The cost belongs to the
  month of the action, not of the entry**, so the total matches the rows and the receipts. A figure
  that is still unknown is a **count**, never the amount `0` (hard rule 7). Where a figure comes from
  (F3 §2.3; founder 7/12, #278 7485017170 item 6), always `metered = self_reported + measured`:
  _self-reported_ is metered from what the customer's side said (the agent's result report, or a
  person who settled an UNKNOWN end at the hold), neither measured nor checked by Levyrail;
  _measured_ is what Levyrail's model gateway measured (a workflow's generation, carried by its
  first action). The **checked** figure is `reconciled_micros`, read from a provider's bill. Only a
  metered operation is ever self-reported: on an action still `metered`, the money of an operation
  already reconciled from a bill is counted in `measured_micros`, whatever reported it.
- `x402_payments`: what the agent reported it paid by x402 for the month's actions, from their
  `succeeded` result reports, one element per `network` and `asset` (ordered by both): `amount` (the
  sum, an integer string in the asset's atomic units, never converted and never added to a cost;
  ADR-009 §2.2) and `payments` (a count). Version 1 checks no chain (F6 D3): every one is
  **self-reported**. `[]` when the month has none.
- `budget`: for the current month exactly the body of `GET /v1/budget` (§4.4); `null` for a past one.
- `rows` and `more`: newest first, at most 500. A row has `action_id`, `created_at`, `type`, `target`
  (a host or a site name, no path or query, or `null`), `agent_name`, `policy_decision`, `approval`
  (`approved`, `refused`, `waiting`, or, by ADR-027 §7.2 item 1, `invalidated` or `expired`
  when a person was needed or decided and the authorization ended so; `null` when no person was
  needed or a request was withdrawn before any decision), `outcome` (`SUCCEEDED`,
  `FAILED`, `UNKNOWN` or `null`), `evidence_level` (or `null`), `verification` (ADR-027
  §7.2 item 2: `VERIFIED`, `FAILED`, `UNKNOWN` or `NOT_CHECKED`, the action's verification state; a
  success whose read failed is `SUCCEEDED` with `FAILED`), `settled_by_customer` and `cost`:
  `{ "state": "pending" | "metered" | "reconciled" | "not_applicable", "amount": { "amount_micros",
"currency", "self_reported_micros" } | null }`, where `amount` is `null` exactly when the state is
  `pending` or `not_applicable`, and `self_reported_micros` is the self-reported part of
  `amount_micros` (possibly `"0"`). Each row and each total is rounded up to the micro-unit on its
  own, so the rows of a month can add up to a few micros more than `cost`. The note a person typed to settle an UNKNOWN end is **not** returned (it may hold
  personal data).
- `planned` (ADR-031 §2.2, accepted 21/12/2026): each row also has `public_id`, the action's public id (`PublicId` of
  §6.6, `^[A-Za-z0-9_-]{21}[AQgw]$`) when the action is public at the report's snapshot, by the
  eligibility of `GET /public/receipts/{public_id}` itself, otherwise `null`. It is read in the same
  snapshot, so a row never carries an id the public read would answer with `404` at that moment.
  Every person who may read the report, `viewer` included, reads it; publishing stays `admin`. The
  report never publishes. `GET /v1/report/export` (§4.12b) does not carry it. Until the route reads it the contract
  has the key as optional (absent, never `null` in its place); it becomes required on every row in
  the PR that ships the read, as ADR-031 §4 says.

The branding of the report (name, logo, accent, footer) is not part of this route: it is its own
session route, with CSRF (§4.12a).

### 4.12a `GET` and `PUT /v1/report/branding` — the report's branding (`implemented`)

The branding of the white-label report (docs/debut/f3-whitelabel-report-spec.md §3): **one row per
client org**, the session's client (§6.3a). The body never names an org or a client (hard rule 2).

- **Who:** a session of a person of the org; `PUT` also needs the CSRF header (§6.3).
  - An agent key is `403 wrong_principal_kind`; a human key is `403 session_required`.
  - Sessions carry no scopes. F3 §3's "scope `policies:write`" therefore means a person, never an
    agent. Any person of the org may read it; `PUT` needs the role `admin` or above (ADR-017 §2.2),
    checked before the body is read; a `viewer` or an `approver` is `403 insufficient_role` (§6.3b).
- **`GET`** answers `200 { "branding": ReportBranding | null }`. `null` means it was never saved.
- **`PUT`** takes the whole object and answers `200` with the stored `ReportBranding`. The body is
  closed: an unknown or missing field is `400 validation_failed`, and so is a body over 8 KiB.
  Every `PUT` replaces the row and appends one event (`report.branding_set`), in one transaction
  (hard rule 3), even when nothing changed. A repeat is harmless, so after a `503` the page reads
  the branding again with `GET`.

| Field          | Rule                                                                                                                                                                        |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `display_name` | 1–80 characters after NFC (§1.5), on one line: no line break, no tab, no control character, no bidi override or isolate, no tag character, not blank.                       |
| `logo_url`     | `null` or an `https` address of at most 500 characters, already in the parser's form (lower-case host, IDN as punycode, no default port), with no userinfo and no fragment. |
| `accent_color` | `null` or `#rrggbb` in lower case.                                                                                                                                          |
| `footer_text`  | `null` or at most 300 characters after NFC; a line feed is allowed (CRLF is stored as LF); no tab, no other control character, no bidi or tag character.                    |

`ReportBranding` holds those four fields as stored (normalised) and `updated_at`. The logo is never
fetched by the server: the page shows it in one `<img>` (F3 §5). The row is **not** erased with an
action's content (LEV-010): it is the org's own setting.

### 4.12b `GET /v1/report/export` — the month as a CSV file (ADR-027, `implemented`)

`GET /v1/report/export?month=YYYY-MM` returns the month's actions of the session's client (§6.3a,
never a client from the query) as one CSV file (ADR-027 §2.7, §2.8).

- **Who.** A **session** of a person of the org with the role **`admin` or above**: an agent key is
  `403 wrong_principal_kind` and a person's key `403 session_required`; a `viewer` or an
  `approver` is `403 insufficient_role` (§6.3b names this read as the exception). It asks for
  `X-CSRF-Token`, a read with a record (§6.1): missing or wrong is `403 csrf_failed` before
  anything is read or recorded.
- **The query** is closed: `month` only, `YYYY-MM`; anything else is `400 validation_failed`. A
  month with no action gives the header row only.
- **The rows** are all of §4.12's `rows` for the month (not 500), newest first, from one database
  snapshot, with the columns `action_id`, `created_at`, `type`, `target`, `agent_name`,
  `policy_decision`, `approval`, `outcome`, `evidence_level`, `verification`, `settled_by_customer`,
  `cost_state`, `cost_amount_micros`, `cost_self_reported_micros`, `cost_currency`, `policy_version` and
  `matched_rules` (rule ids joined by a space). Amounts are the integer micro-unit strings of the
  API (hard rule 1); an unknown cost is an empty amount with `cost_state` `pending`, never `0`
  (hard rule 7); `cost_currency` is empty exactly when the amount is; `null` is an empty field;
  times are RFC 3339 in UTC with milliseconds. The settle note is not exported.
  ADR-027 §7.2 item 4: the `verification` column (`VERIFIED`, `FAILED`, `UNKNOWN` or
  `NOT_CHECKED`, never empty) follows `evidence_level`, and the `approval` cells may hold `invalidated` and `expired`.
- **The file.** RFC 4180, every field quoted, `CRLF` between rows, a header row, UTF-8 with a byte
  order mark. Control, bidirectional, separator and tag characters become `U+FFFD` first; then a
  field whose first character that is not a space (`U+0020`, `U+00A0`, `U+3000`) or a tab is `=`,
  `+`, `-`, `@` (or their full-width forms), or that starts with a tab, gets a leading `'`, so no
  formula runs (ADR-027 §2.8). No amount, count or time is changed by this.
- **Bounded.** More than 50 000 rows or 32 MiB is `422 export_too_large` with the member `rows`
  (the month's number of rows); nothing is sent and nothing recorded. At most 10 requests per org
  per hour that pass CSRF, role and query (a `422` counts), then `429 rate_limited` with
  `Retry-After`; a limiter store that cannot be read is `503`, with nothing recorded or sent.
- **Recorded before it is sent.** Each export writes one append-only `report_export_events` row
  (the user, the month, the number of rows) and commits it before the first byte; if that fails the
  answer is the generic `500` and no data leaves. The file is not stored. No route reads the record
  in v1.
- **Headers.** `200` with `Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment;
filename="levyrail-actions-YYYY-MM.csv"` (no text from the org), `Cache-Control: no-store` and
  `X-Content-Type-Options: nosniff`.
- **Only `GET`.** Only `GET` is served; `HEAD` is `405` with `Allow: GET`, nothing recorded.

The file is not a receipt, an invoice or a signed record.

### 4.13 VAT information (`vat`, ADR-012, F7)

Information about the VAT of a sale the action carries, in level 1 only: electronic services, the 27
Member States, standard rates. It is **not an invoice and not a tax position**: every block says so
(`note: "not_an_invoice"`). It never influences policy, approval, execution, verification or cost.

**The facts** are an optional top-level `vat` object of the propose body (§4.1), closed (an unknown
field is `400 validation_failed`): `supply_kind` (`electronic_service`, `other_service`, `goods`),
`supplier_country` and `customer_country` (two capital letters), `customer_territory` (`mainland`,
`special_territory`, `unknown`), `single_establishment` (boolean), `customer_kind` (`business`,
`consumer`), `customer_vat_id` (optional, with its VIES prefix), `small_supplier_threshold` (`applies`,
`does_not_apply`, `unknown`; default `unknown`) and `net_amount` with `currency` (both or neither; the
amount in micro-units, an integer string). The tenant, the agent and the action come from the
credential, never from this object. When `vat` is present it is a key of the snapshot; when it is
absent the key is absent, so the snapshot hash of an action without facts does not change.

**The receipt** gains one additive field `vat` (§4.9): `null` when the action has no facts or never
executed; `{ "status": "pending" }` between settlement and the first block (a pending result is never
shown as a result); otherwise the latest block: `version`, `outcome` (`domestic`, `reverse_charge`,
`taxed_in_customer_country`, `taxed_in_supplier_country`, `not_checked`, `needs_review`), `reason` (a
closed code or `null`), `rule_row` (1 to 13), `taxed_in` (a country or `null`), `rate` (an exact
decimal string or `null`), `candidate_rates` (row 13 only), `net_amount` and `currency` (as given, or
`null`), `tax_exact` (the tax in micro-units of `currency`, that is `net_amount` × `rate`, exact and never
rounded in storage; a canonical non-negative string such as `"230000.23"` or `"7/3"`, never
`"230000.230"`, `"1e3"` or a number) and `tax_display` (rounded once, for people to read only: a client
never parses it), `vies` (`result`, `checked_at`, `consultation_number`, or `null` when VIES was not asked),
`rates_table` (`snapshot_id`, `date`), `as_of` (the settlement time; a later version keeps it) and
`note`. `version` and `as_of` are those of the stored row. The block is redacted with the snapshot
(ADR-012 §2.6): the receipt of an org whose content was erased has `vat: null`. The public receipt
(§6.6) never carries `vat`. A receipt that predates the route that fills `vat` has no such field: a client reads an
absent `vat` as `null`. `reason`, `vies.result` and `note` are open sets: a client shows a value it
does not know as "see the dashboard".

### 4.14 x402 payments and wallet limits (`implemented`; the receipt's `x402` block is `planned`)

ADR-009 and docs/debut/f6-x402-wallet-limit-spec.md. An agent that pays for a resource with x402
asks first: it proposes an action of type `x402.payment`, then pays only with the execution token,
and reports. **Levyrail holds no key and no funds, signs nothing and sends nothing**; the limit
binds an agent that asks first, and a key used outside Levyrail is outside it. The mode is
`delegated` only. Nothing here can make a receipt `VERIFIED`: the evidence level is `self_reported`
and verification stays `NOT_CHECKED` (hard rule 6).

**Atomic amounts.** An amount of a token in its smallest unit is a decimal string matching
`^(0|[1-9][0-9]{0,77})$` (an unsigned 256-bit integer; a reported amount above 2^256 - 1 is
`400 validation_failed`), never a JSON number. It is **not** a cost
micro-amount: it is never added to a cost, never converted to a currency, and two atomic amounts
compare only within one asset.

**The payload** of `type: "x402.payment"` (`payload_schema` `levyrail.x402_payment.v1`; unknown
fields are refused, `422 invalid_payload`): `wallet` (the paying address), `network` (CAIP-2; version 1:
`eip155:8453` Base, and `eip155:84532` Base Sepolia for tests), `asset` (the token contract; version 1:
USDC), `pay_to` (the receiving address), `amount` (atomic string, greater than zero), `resource` (the
`https` URL paid for, with or without a query; its origin and path become the snapshot's `target`, and a query is kept only as `resource_query_sha256`, below) and an optional `description` (at most
200 characters, shown to an approver, never interpreted). Addresses are `0x` and 40 hex digits and
are lower-cased by the server. A changed amount, recipient or resource is another snapshot and
another approval (hard rule 4).

**The resource's query** (ADR-009 §2.3a; founder, #278 7485017170). A paid resource often carries
its parameters in the query, and a query is also where keys and signed tokens travel, so it is
**accepted and never stored as text**. The stored `resource` and the snapshot's `target.url` are the
origin and path without the query. When the URL had a query, the payload and the receipt carry
`resource_query_sha256`: the SHA-256 in lower-case hex (`^[0-9a-f]{64}$`) of the text after the
first `?`, exactly as sent. Without a query the key is **absent** (a client reads `null` or absent
the same way). Both are in the snapshot hash, so an approval of `…/report?month=2026-11` is not an
approval of `…/report?month=2026-12` (hard rule 4). Policy conditions and the wallet's recipient list
read origin and path only. A fragment, userinfo or a bare `?` is `invalid_resource`. The SDKs and
the MCP server never write a URL with its query to a log or an error text; they log no request body.

**At propose** (after the policy decided, before any approval) the org's limits for the wallet are
checked under a row lock, counting what pending proposals hold. A refusal writes nothing: no action,
no hold, no event. It is a `409`, and never shows another wallet's or tenant's figure:

- `wallet_not_registered`: no person has set limits for this wallet (default deny);
- `wallet_recipient_not_allowed`: the wallet has a list of recipients and `pay_to` is not on it;
- `wallet_limit_exceeded`: the problem has `limit` (`per_payment`, `per_day` or `per_month`) and, for
  the last two, `held`: how much of that limit pending proposals hold, an atomic string. A day and a
  month are UTC; an amount counts in the day and month of its hold and never moves.

The limit is checked again at the approval and at the token, against the row as it is then: a
recipient removed, a lower per-payment limit or a closed wallet (every limit zero) invalidates the
action, with the closed reason `wallet_limit_changed`, and releases the hold. **Once a token is
issued the agent may pay, and a limit lowered after that moment cannot recall it.** The day and month
totals are **not** compared again. So amounts proposed on several days can all be paid on one day, each
within the limit of its own day, and a day or month limit that is lowered, but not to zero, stops new
proposals only, not the amounts already held. To stop those, lower the per-payment limit, close the
wallet or use the kill switch. What each caller gets:

- _At the token_ (`POST /v1/actions/{id}/execution-token`, §4.2): `409 action_not_executable` with
  `detail` `wallet_limit_changed`. The `INVALIDATED` status and the `RELEASED` hold are **committed**
  although the answer is a `409` (no rollback); a retry gets `action_not_executable` with the state
  as it now is.
- _At the approval_ (`POST /v1/approvals/{action_id}/decision`, §3.4): the decision of the person is
  recorded and answered as usual (`201`, or `200` for a replay): a person did approve. In the same
  transaction the system withdraws it, so the action leaves `PENDING → AUTHORIZED → INVALIDATED`
  (the only way to `INVALIDATED` is from `AUTHORIZED`) and the hold is released. The body does not
  show the status; a client reads the action again, and a dashboard shows `INVALIDATED`.
- _On the receipt:_ the last authorization event is `AUTHORIZED → INVALIDATED`, actor `system`,
  source `wallet_recheck`, reason `wallet_limit_changed`, and `x402.state` is `released`.

**The report** (`POST /v1/actions/{id}/result`, §4.3) of an `x402.payment` action carries
`x402`, always when it is `succeeded` (else `400 validation_failed`), optionally otherwise: `{ "network", "asset", "payer", "pay_to", "amount", "transaction" }`. It is checked for
form only (CAIP-2 id, addresses, atomic string, `transaction` 1–255 printable ASCII characters)
and stored as reported, even when it names an asset or a network Levyrail does not list;
`transaction` is also the `external_action_id` (a report that also sends `external_action_id` sends
the same value; another is `400 validation_failed`, as is the block on any other type). A report that differs from the approved snapshot is
shown on the receipt (`mismatch`); one that names another `network`, `asset`, `payer` or `pay_to`
also raises an anomaly alert (`x402_report_mismatch`).
A report that comes after a person
resolved the action raises the same alert when the hold was released and the report says money may
have left, or when it states more than the wallet counted. The counts are not corrected (ADR-009 §2.6).

A `failed` report of an `x402.payment` that **names a transaction** (the stored report has a
non-null `external_action_id`, which the block's `transaction` always fills) is not a release
(ADR-009 §2.5, amendment of 8/12/2026): it is stored as reported and the execution goes
`DISPATCHING → UNKNOWN` (source `report`, closed reason `failed_with_transaction`) instead of
`FAILED`. The answer is the usual `201` with `execution_status: "UNKNOWN"`. The hold stays `HELD`
(`x402.state: "held"` on the receipt, beside `report.outcome: "failed"`) and the cost hold follows
§4.7 for `UNKNOWN`, until a person resolves it by §4.7: `confirmed_not_written` releases it;
`confirmed_executed` spends it, counting the reported amount by the rules of ADR-009 §2.6 when the
block was sent, else the approved amount. Nothing is retried or released automatically (hard rule
5). A `failed` report with no transaction releases as before.

**The receipt** gains one additive field `x402` (§4.9): `null` for every other type, absent on a
receipt that predates it (a client reads that as `null`). Otherwise: `wallet`, `network`, `asset`,
`pay_to`, `resource`, optional `resource_query_sha256`, `amount` (atomic string), `amount_display` (the same in the asset's decimals,
exact, never rounded; made by the server from the closed list) and `asset_symbol`; `limit`: the
three limits as they were at the hold (`max_per_payment`, `max_per_day`, `max_per_month`, each an
atomic string or `null` for none) and `left_today`, `left_this_month` after this hold (`null`
without such a limit), so a receipt does not change when a limit changes later; `counted_day` (the
UTC day of the **hold**, not of the payment); `state` (`held`, `spent`, `released`); `reported` (the
block above, addresses lower-case, or `null`); `mismatch` (names of reported fields that differ;
empty when equal) and `note`, the fixed code `not_sent_by_levyrail` (an open set: a client shows
one it does not know as "see the dashboard").

**The limits** are two **session** routes of a person of the org (a key is `403 session_required`
or `wrong_principal_kind`; a write needs the CSRF header, §6.1); an agent key can never raise its
own limit.

- `GET /v1/wallets/limits` → `200 { "data": [WalletLimit], "more", "assets" }`, at most 100 wallets.
  `assets` is the closed list of ADR-009 §2.3 that `PUT` accepts, so that a client can offer only
  those and show an atomic amount (here, on the receipt or in `x402_payments` of the report) in the
  asset's decimals: each `{ "network", "asset", "symbol", "decimals", "testnet" }` (`asset`
  lower-case, `decimals` an integer 0 to 36, `testnet` true for a test network's token, which is not
  real money), ordered by network and asset, the same for every org. Absent from a server that
  predates it (a client reads that as "unknown", never as an empty list). A
  `WalletLimit`: `network`, `asset`, `wallet`, `max_per_payment`, `max_per_day`, `max_per_month`
  (atomic strings or `null`), `allowed_recipients` (a list of at most 100 addresses, or `null` for
  any), `totals` (`held_today`, `spent_today`, `held_this_month`, `spent_this_month`, atomic
  strings; each fits 78 digits: a hold that would take the month to 10^78 is refused, and a spent
  total that reports pushed beyond 10^78 − 1 reads as 10^78 − 1, while the true count still blocks
  further holds that month; migration 0101, ADR-009), `updated_at` and `version` (ADR-009a §2.1: the row's own counter, an integer ≥ 1; `1`
  when the row is created and `+1` on every save, also of the same values; never a time, never
  shared with another wallet or org). Ordered by network, asset and wallet; a query parameter is
  `400 validation_failed`; a read needs no CSRF header.
- `PUT /v1/wallets/limits` sets the whole object for one wallet key (`network`, `asset`, `wallet`,
  the three limits, `allowed_recipients` and `if_version`; every field required, `null` means no
  limit of that kind): `201` when the wallet had no row, `200` when it replaced one; the body is the
  `WalletLimit`, with its new `version`. `if_version` (ADR-009a §2.2) is the `version` the save was
  made from: an integer ≥ 1 replaces the row only if that is still its version; `null` creates the
  row only (the wallet has none). A missing `if_version`, or one that is not an integer ≥ 1 or
  `null`, is `400 validation_failed`; so is a bad limit whatever the version.
  A recipient listed twice, an address that is not `0x` and 40 hex digits, a network or an asset
  outside the closed list (an asset is on the list only for its own network): `400
validation_failed`, as is a body over 16 KiB (413 is not used, §1.9). Two spellings of an address are
  one wallet (addresses are lower-cased); an empty `allowed_recipients` list allows no recipient,
  `null` allows any. A row is never deleted: a wallet is closed by
  setting every limit to zero. Every change is kept in an append-only history.
  `409 version_conflict` (not retryable, ADR-009a §2.2) when the wallet is not at `if_version`:
  another save came first (also two creates of a new wallet, or a replace that another change
  overtook), `null` for a wallet that has a row, or an integer for a wallet that has none. Nothing
  is written (no row, no event, no version), and the problem holds no value of the stored row: the
  client reads the list again and the person decides again; the server never merges two saves.
  The `PUT` is never resent by itself (hard rule 5): after a lost answer the client reads the list,
  and the version it sent plus `1` with its values means its save applied; anything else means it
  did not, or another save came after. Another org's wallet with the same key is never involved:
  a version is judged against the org's own row only.

### 4.14a The on-chain check `chain_payment` (`planned`)

ADR-019 and ADR-019a (§3a wins where they differ). Nothing in this section is served yet; the
sections above stay as they are until each part ships, and a client treats every field below as
absent until then.

**The nonce on the token.** The token response of an `x402.payment` action (§4.2) gains one
additive field `x402`: `{ "nonce" }`, `0x` and 64 lower-case hex digits. It is drawn once per
action, the first time a token is issued, and every answer for the action, a replay included,
returns the same value. It is not secret. The agent uses it as the EIP-3009 `nonce` on Base, and as
the Memo v2 data (the same 64 hex without `0x`) on Solana, with the wallet as the memo's one signer
account; `@levyrail/sdk`, `@levyrail/mcp-server` and `@levyrail/agentkit` do both. Any other action
type has no `x402` field. A payment without this nonce still goes through, but its receipt can never
be `VERIFIED` or `FAILED` by this check (`unbound_transfer`).

**The check.** On a mainnet network, while the operator's switch for on-chain checks is on, an
`x402.payment` plans one check, `chain_payment` (`verification.planned_checks`). On a test network
it is planned too. After a `succeeded` report that names a transaction, the server reads that
transaction from two independent sources and compares it with the **approved** snapshot and the
action's nonce, never with the report. Only a read can set the result: a report never does.

- `pass`: final on both sources, which agree; one transfer bound to this action (its nonce, and on
  Solana the wallet's signed memo), with the approved network, asset, payer, payee and amount
  (exactly: one unit more is `fail`); no refund in the transaction. This is the one result that
  can make the receipt `VERIFIED` (hard rule 6).
- `fail`: only positive evidence that the claim is false, on a final reading of a bound transaction
  that two sources agree on: a bound transfer with another payee or another amount, or a failed
  Solana transaction whose binding is visible and binds. A reverted Base transaction binds nothing
  and is `unbound_transfer`. The evidence names what failed (`failed`, a closed set: `payee`,
  `amount`, `failed_transaction`).
- `unknown`, with one reason. **Terminal** reasons end the check and list the action for manual
  review; the others are read again (from 1 minute, doubling, at most hourly, for at most 24 hours).

| Reason                            | Terminal  | Meaning                                                                   |
| --------------------------------- | --------- | ------------------------------------------------------------------------- |
| `network_disabled`                | yes       | the operator switched on-chain checks off for this network                |
| `no_sources`                      | yes       | fewer than two usable sources (one refused at load is not usable)         |
| `source_unreachable`              | no        | a source did not answer                                                   |
| `source_unusable`                 | no        | a source answered something unreadable, or two share a label (re-checked) |
| `sources_disagree`                | no        | the two sources differ on the reading                                     |
| `not_found`                       | after 1 h | no source knows the transaction (a malformed id: at once)                 |
| `unsupported_transaction_version` | yes       | a Solana transaction newer than this check reads                          |
| `unsupported_transaction`         | yes       | the transaction itself cannot be judged (an owner, mint or amount)        |
| `pending_finality`                | no        | not final yet                                                             |
| `clock_anomaly`                   | yes       | a block more than 60 seconds before the nonce was drawn                   |
| `unbound_transfer`                | yes       | no transfer bound to this action (another nonce, no nonce, a seller memo) |
| `unsupported_signer`              | yes       | a Solana transfer signed by a delegate or a multisig                      |
| `unsupported_destination`         | yes       | paid to another account of the payee                                      |
| `binding_unconfirmed`             | yes       | Solana, until its binding is proven on a real network (ADR-019a §3a.4)    |
| `refund_in_transaction`           | yes       | the payee pays back in the same transaction                               |
| `split_payment`                   | yes       | the payer pays the payee and someone else in one transaction              |
| `multiple_matches`                | yes       | more than one bound transfer                                              |
| `finality_timeout`                | yes       | not confirmed within 24 hours                                             |
| `recheck_limit`                   | yes       | the org already has 20 checks waiting to be read again                    |

The reasons are an open set for a client (§1.9): one it does not know reads as "not confirmed".
When several apply, the order of ADR-019a §3a.5 decides. When a check is planned and the
`succeeded` report names no transaction (no `x402` block, which only a report stored before migration
0071 can lack: since then such a report is refused, §4.14 "The report"), the check ends at once as `unknown`
`not_found` (terminal) with nothing read: `transaction`, every read field and `sources` empty or
`null` (ADR-019a §3a.9).

**The evidence** (private receipt only, under the result): `network`; `transaction` (as reported; a
well-formed Base hash lower-cased; `null` only as above); `block` (`number`, the block number on
Base or the slot on Solana, a decimal string, and `hash`, the block's hash on Base and `null` on
Solana, whose block is its slot, ADR-019a §3a.6); `chain_specific`, by family: Base `{ "family":
"evm", "log_index", "builder_codes" }`, Solana `{ "family": "solana", "outer", "inner",
"recent_blockhash" }` (the transaction's `recentBlockhash`, never the block it landed in; with no
transfer, as for a failed transaction, `chain_specific` is `null` and the recent blockhash is only
in the reading's digest); `payer`, `payee`, `asset` (in the network's address form; `payer` and
`payee` are owners on both families, on Solana the owners of the token accounts, never the
accounts), `amount` (atomic string); `nonce` (the action's, as on the token) and `nonce_matched`;
`final`; `sources` (each `{ "label", "reading_version", "reading_sha256" }`, two with distinct
labels for a `pass` or a `fail`); `reason` (`null` on a `pass` and a `fail`); `failed` (empty unless
`fail`); and `fetched_at`. A field the read did not reach is `null`. A `fail` holds one transfer:
the bound one to another destination, or with two or more bound transfers none to the payee's
account the first by position (Base: log index; Solana: outer, then inner, an outer instruction
before its inner ones). Its `payee` is the owner of that destination; `amount` and `failed` describe
that transfer (`amount` named exactly when it differs from the approval). A bound transfer to
another token account of `pay_to` is never a `fail` but `unsupported_destination` (ADR-019a §3a.3).
A source `label` is the operator's name, `^[a-z0-9][a-z0-9_-]{0,31}$`, never a URL or a host, and no
source URL or key is ever part of the evidence. The full reading of each source is stored with the
result, for the re-judge of ADR-019a §3a.4, and is not on the receipt: the receipt shows its version
and digest. `builder_codes` (Base only, information, never part of the result, ADR-019a §4(c)) is `{
"source", "read": "ok" | "unavailable", "present", "levyrail_in_s" }`, with `present` and
`levyrail_in_s` `null` exactly when the read is `unavailable`, or `null` when no read was made.

**What a person sees** (receipt texts, ADR-019 §2.9): `pass` "Payment confirmed on chain";
`unbound_transfer` "Payment not linked to this action (it did not use Levyrail's nonce)";
`network_disabled` "Not checked on chain: checks for this network are switched off" (ADR-019a
§3a.7); `finality_timeout` "Not confirmed on chain within 24 h: held for review"; every other
terminal reason, `binding_unconfirmed` and `unsupported_transaction` included, "Could not confirm
on chain: held for review". A `fail` says what differs: "The amount paid differs from the
approval", "Paid to another address than approved", or "The transaction failed on chain"; never
that the payment was invalid for the seller (ADR-019a §3.3). A re-checked reason has no text of its
own: the check is still open. Nothing reads as "verified" but a `pass`, and nothing as a guarantee
of the payment, custody or compliance (hard rules 6 and 10).

**Test networks** (`testnet` in the closed list, e.g. Base Sepolia, Solana devnet). The receipt's
`x402` block gains `testnet` (a boolean, from the closed list). A test-network receipt reads "test
network", and a `VERIFIED` on it is never shown as real money. It is never signed (`signatures`
empty, `unsigned_reason` `test_network`, a new value of that open set, in the contract from this
section on and never on a public receipt) and cannot be published
(§6.6). In the verified rate (ADR-016 §2.2) it counts like a sandbox action: left out.

**The public receipt** (§6.6, mainnet only, once published). A passing `chain_payment` counts as
a public check: it appears in `verification.checks` with its name, result and time only. The
public receipt and the signed payload carry no transaction id, address, amount, block or reason;
those stay in the private evidence. The paid resource's host may still appear as `target.host`, and
a payee's address is public in its 402 answer, so a reader may find the transfer on chain: the
publish dialog of an `x402.payment` says so.

**Solana** (ADR-019a §3.1). The networks `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` (mainnet) and
`solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (devnet, a test network) join the closed list with their
USDC mint. A Solana address is base58 decoding to 32 bytes, case kept and compared exactly; a
transaction id is a base58 signature of 64 bytes. The payload, the report, the receipt's `x402`
block and the wallet limits accept these forms in the PR that adds the networks; until then they
stay `0x` only, as above.

**Limits while mainnet is new** (ADR-019a §3a.7). Each mainnet network has a ceiling in the closed
list, the same for every org and whatever the switch: `1000000` atomic units (1 USDC) per payment
and `5000000` (5 USDC) per wallet per UTC day at first. The limit that applies is the lower of the
org's own and the ceiling, checked at proposal, approval and token issue; a proposal over it gets
`wallet_limit_exceeded`, and the receipt's `x402.limit` shows the ceiling when it was the limit
that applied. `PUT /v1/wallets/limits` still accepts a higher value, which cannot raise the limit
that applies. A Solana mainnet proposal is `422 invalid_payload` while the switch is off. A field
`fail` also raises the anomaly alert `x402_report_mismatch`; the day and month counts keep what the
report said and are not corrected by the check (ADR-019 §2.8).

### 4.15 Chat approval and alert settings (F2, `implemented`)

docs/debut/f2-chat-approval-spec.md (§2 linking, §5 settings, §7 routes; founder decisions D1–D5).
Every route here is a **session** of a person of the org (`audience: dashboard`, CSRF on writes):
an agent key is `403 wrong_principal_kind`, a human key `403 session_required` (§6.4). The user
comes from the session, never from the body (hard rule 2). Unknown fields are refused,
`400 validation_failed`.

**Linking (§2).** The four routes below exist only when the HMAC key of link codes
(`LEVYRAIL_CHAT_CODE_KEY`, at least 32 bytes) is wired; they are absent (404) until it is.

- `POST /v1/chat/links` `{ "provider": "telegram" | "slack" }` → `201`
  `{ "code", "expires_at" }`. `code` is 10 characters of Crockford's base-32 alphabet
  `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (upper case; no `I`, `L`, `O`, `U`; about 2^50), single use,
  valid 10 minutes; it is shown once and stored only as an HMAC. A fourth open code of the same
  user is `409 too_many_open_codes`. Where a person types it back (Telegram's `/start <code>`), case
  is ignored, `O` reads as `0`, `I` and `L` as `1`, and hyphens and spaces are dropped (Crockford).
- `GET /v1/chat/identities` → `200 { "identities": [ ChatIdentity ] }` (the caller's own, at most 20,
  newest first). `ChatIdentity` has `id`, `provider`, `destination_label`, `state` (`pending`,
  `live` or `revoked`), `linked_at` and `revoked_at` (or `null`); `destination_label` is the provider's
  handle as the dashboard shows it (at most 64 characters of plain text), never a token.
  `destination` is the chat the provider delivers to for this identity (1 to 128 printable ASCII
  characters; for Telegram the private chat id, which a `telegram` destination of
  `PUT /v1/notifications/settings` takes once the identity is `live`). It is shown only to the
  identity's own person, as every route here is. Absent from a server that predates it.
- `POST /v1/chat/identities/{id}/confirm` → `200 ChatIdentity` (now `live`). Not the caller's, not
  pending, or unknown: the generic `404 not_found`. A live identity already held for the same
  `(provider, external id)` or `(user, provider)`: `409 identity_conflict`.
- `DELETE /v1/chat/identities/{id}` → `200 ChatIdentity` (now `revoked`); a second call answers the
  same body (idempotent by state). Not the caller's or unknown: `404 not_found`.

**Settings (§5, D1).** `GET /v1/notifications/settings` → `200 NotificationSettings`;
`PUT /v1/notifications/settings` (the whole object; the `kill_switch:write` rule of feature 4: a
person of the org) → `200 NotificationSettings`.

- `NotificationSettings` has `chat_enabled` (a boolean), `chat_ceiling` (`amount_micros` and
  `currency`, or `null`) and `destinations`: each has `id`, `channel` (`telegram`, `slack` or
  `email`), `destination`, `events` (of `anomaly_alert`, `kill_switch_on`, `verification_mismatch`
  and, on an `email` destination only, `weekly_report`) and `enabled` (a boolean).
  `weekly_report` (ADR-027 §2.1, `planned`) is the weekly e-mail of the org's activity; it is off
  until a person adds it, and on a `telegram` or `slack` destination it is `400 validation_failed`.
  Chat delivery is **off** by default; `chat_ceiling` `null` means no ceiling (D1). The ceiling bounds
  the declared estimate only, and only in its own currency: an estimate in another currency is
  treated as above the ceiling (the prompt is not sent to chat; amounts of two currencies are never
  compared, hard rule 1).
- Every successful `PUT` is recorded as a settings event (who, when, the destinations and events
  before and after, no secret), so that a person who silenced `kill_switch_on` alerts or moved them
  can be found.
- The request has the same fields without `id`; at most 20 destinations; `events` non-empty, each
  once; `amount_micros` an integer string (hard rule 1). A `telegram` destination is the id of one of
  the caller's org's **live** identities' chats, a `slack` destination a channel of the org's own
  installation, an `email` destination an address verified below; anything else is
  `400 validation_failed` (the same answer whatever the reason). `approval_pending` is not an event
  of a destination: approval prompts go to linked identities only (§3).

**E-mail check (§5).** `POST /v1/notifications/email-checks` `{ "email" }` → `202
{ "expires_at" }` (valid 24 hours) and a link is sent to that address. The link opens a dashboard
page, `/settings/approval-channels/email#token=…`, with the token in the URL **fragment** (never sent
to a server, so never in a log); **opening it verifies nothing** (mail scanners and link previews open links on their own).
The page shows a button that sends `POST /v1/notifications/email-checks/confirm` `{ "token" }` →
`200 { "state": "verified" }`; the token is single use, and an unknown, expired, used or other
org's token is the generic `404 not_found`. Neither the token nor a path that holds it is ever
logged. Because the first route sends mail to any address, it is limited before it exists: at most
5 per user per hour and 20 per org per day (`429 rate_limited`, `Retry-After`), and a fourth open
check of the same user is `409 too_many_open_checks`. Both routes exist only when an e-mail sender and the
dashboard origin are wired; they are absent (404) until they are.

**Slack installation (§6, `implemented`).** Slack is installed once per org, per workspace (OAuth v2,
one Levyrail app). These routes exist only when `LEVYRAIL_SLACK_CLIENT_ID` and
`LEVYRAIL_SLACK_CLIENT_SECRET` are set (the rule of ADR-011 §2.7: both or neither, a half pair
stops the start-up, 8 to 512 printable characters, the secret is not the id), the connector sealing
key is wired and sign-in is configured; they are absent (404) until they are.

- `POST /v1/chat/slack/install` (session, CSRF; no body) stores a flow for the session's org and
  user, as `POST /v1/connectors/oauth/{provider}/start` does (§6.6b: `state` stored as a hash, a
  browser binding cookie, 10 minutes), and answers `200 { "authorize_url" }`: Slack's
  `https://slack.com/oauth/v2/authorize` with the bot scopes `chat:write`, `im:write` and
  `im:history` only, no user scope. A live installation of the org is
  `409 slack_already_installed`.
- `GET /v1/chat/slack/install/callback` carries no session cookie (the redirect is cross-site): the
  flow, found by `state` and the binding cookie, names the org and user; the code is exchanged once
  (`oauth.v2.access`, bounded, never retried, rule 5) and the answer is refused unless it is a bot
  token of one workspace (`token_type` `bot`, a `team.id` matching `^T[A-Z0-9]{2,20}$`, not an
  enterprise install) whose granted scopes are exactly the three above. The bot token is sealed with
  the connector key, AAD `slack-installation:<org id>:<installation id>:<team id>`, and stored by
  `install_slack_workspace` in the call that checks the flow's session is still live. In every case
  it can, it answers `303` to `/settings/notifications?slack=installed` or
  `/settings/notifications?error=<code>`, `<code>` one of `oauth_failed`, `provider_unavailable`,
  `slack_already_installed`, `slack_team_taken` (the workspace is installed by another org),
  `account_locked` or `insufficient_role` (`planned`, ADR-017 §2.2: the user is no longer an admin
  or owner when the install completes, §6.3b). The token is never logged or returned.
- `GET /v1/chat/slack/installation` (session, CSRF on this read, as it names a workspace) →
  `200 { "installation": { "id", "team_id", "installed_at" } | null }`, the org's live one.
- `DELETE /v1/chat/slack/installation` (session, CSRF) → `200 { "installation": null }`: revokes the
  org's live installation, deletes its sealed token and revokes the org's Slack identities of that
  team (F2 §6); a second call answers the same (idempotent by state). Levyrail does not call Slack's
  `auth.revoke`: removing the app from the workspace stays the workspace admin's act.

Problem codes added: `slack_already_installed` (409, not retryable). `slack_team_taken` appears only
in the callback's redirect, never as a problem body.

**Provider webhooks.** `POST /internal/chat/telegram` and `POST /internal/chat/slack` are **not** in
this document or the SDKs (like `/internal/e2e/outbox`): they carry no credential and are checked
by the provider's vouching (F2 §4.1).

### 4.16 Sandbox keys (ADR-014)

ADR-014 (docs/adr/ADR-014-sandbox-key-and-sandbox-action.md) decides it; this section fixes the
public shapes. A **sandbox key** is an agent key that runs the whole delegated flow (propose,
approval, token, report, receipt) without touching the org's real budget. Its actions are marked,
held on a separate sandbox budget and labelled SANDBOX. In delegated mode the customer executes,
so `sandbox: true` never says that the customer's own call had no effect (ADR-014 §2.6).

- **Made once, by a person.** `POST /v1/api-keys` takes an optional `"sandbox": true` on an
  agent key (§6.4); a human key with it is `400 validation_failed`, and only `true` is accepted
  (absent is a real key). The flag never changes. The key prefix is unchanged and says nothing
  about the sandbox; `lr_test_` and a trial are not the sandbox. A sandbox key counts toward
  `LEVYRAIL_FREE_MAX_KEYS` like any agent key.
- **From the credential, never from a body** (hard rule 2). `sandbox` in a request body of
  `POST /v1/actions` (or any other action route) stays an unknown field: `400 validation_failed`.
- **Types.** A sandbox key proposes `http.request` and `custom.*` only. Any other type
  (`cms.publish_post` and every managed type, `x402.payment`, the connector types) is
  `422 sandbox_type_unsupported` and nothing is written.
- **Kinds do not mix.** An agent key sees the actions of its own kind only: a sandbox key's request
  for a real action, or a real key's for a sandbox action, gets the same generic `404` as a foreign
  action, on every route that takes an action id (token, report, result, cancel, status, receipt,
  replay). One `Idempotency-Key` under a real and a sandbox key of one agent makes two actions.
- **The same rules otherwise.** Policy, kill switch, rate limit and the daily quota apply as for a
  real key. Approval works in the dashboard only: no chat prompt (§4.15) is offered for a sandbox
  action. The cost block has its normal shape and states (§4.9); its amounts are sandbox amounts.
  `VERIFIED` still needs stored evidence. A used-up sandbox budget refuses the next sandbox
  proposal with the budget errors of §4.10.
- **Reads of the real budget skip it.** `GET /v1/budget`, `GET /v1/report` and the anomaly alerts
  (§4.6a) count no sandbox action and no sandbox amount; a person's session sees both kinds, and
  every row and receipt says which.
- **Fields.** `sandbox: boolean`, always present, on `ApiKey` (§6.4), on the action status and the
  receipt (§4.9) and on each row of the policy preview (§4.5a).
- **The public receipt.** A sandbox receipt cannot be made public: `POST
/v1/actions/{id}/publication` with `"public": true` is `409 sandbox_receipt_not_public` and
  writes nothing, and `GET /public/receipts/{public_id}` never returns a sandbox action (the same
  `404` as for an unpublished one). So `PublicReceiptV1` has no `sandbox` field: every public
  receipt is of a real action (§6.6).

| Code                         | Status | Retryable | Meaning                                                                                               |
| ---------------------------- | ------ | --------- | ----------------------------------------------------------------------------------------------------- |
| `sandbox_type_unsupported`   | 422    | no        | A sandbox key proposed a type other than `http.request` or `custom.*`; nothing is written.            |
| `sandbox_receipt_not_public` | 409    | no        | The action was proposed with a sandbox key, so its receipt cannot be made public; nothing is written. |

### 4.17 `GET /v1/onboarding` — the first-run checklist (`implemented`)

The dashboard's checklist (`/start` and the first welcome screen, C5, #278 7604429261), answered in
one request. Session only, any person of the org; no CSRF (a read). Without a session it is `401`; a
key is refused as on the other session routes: an agent key `403 wrong_principal_kind`, a person's
key `403 session_required` (§6.4); a cookie and a key together `400 ambiguous_credentials`.

Each step is computed when asked, in one transaction, from the rows of the **session's org** only
(the client org when the session acts for a client, §6.3a). Row-level security also shows an org
the rows of the orgs below it (§1.4), so **every subquery filters `org_id = <session org>`**: the
steps of an account never turn true from a client's data, nor the other way round. Nothing is
stored, so there is no flag to set or reset.

```json
{
  "steps": {
    "agent_key": true,
    "agent_called": true,
    "sandbox_action": false,
    "person_decided": false,
    "chat_connected": false,
    "policy_published": true
  }
}
```

| Step               | `true` when (rows of the session's org)                                                                                                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_key`        | an agent key that is live: not revoked and, for a trial key, not past its `expires_at` (§6.4; real or sandbox, §4.16)                                                                                                        |
| `agent_called`     | at least one action, in any state, real or sandbox                                                                                                                                                                           |
| `sandbox_action`   | at least one sandbox action (§4.16)                                                                                                                                                                                          |
| `person_decided`   | at least one `approvals` row (approve or reject, §3.4). Only a person's decision writes one; an automatic policy `ALLOW` (§4.5) writes none. The deciding person may be a user of the agency, so no join on the person's org |
| `chat_connected`   | a `live` chat identity of the **caller** in this org (the rows `GET /v1/chat/identities` lists as `live` in this session), or a Slack installation of this org that is not revoked (§4.15)                                   |
| `policy_published` | a policy version **2 or later**: every org starts with a default policy as version 1 (sign-up, and each new client, §6.3a), so only a version a person published counts (§4.5)                                               |

All six keys are always present and are booleans (`OnboardingResponse`). The server checks its own
answer against that schema; a client ignores a step it does not know (a later step is an additive
change, §1.9). A step goes back to `false` when the thing it names goes away: the last live agent key
revoked or expired, the identity revoked, the Slack installation removed, or the session switched to
a client where the caller linked no chat. The answer says nothing about another org, and there is no
`404`/`403` by tenant. The web treats a `404` (an older API) as "not available" and falls back to its
own reads; it never shows a step as done from a guess. An agent that will connect through remote MCP
(ADR-011a, proposed) holds OAuth tokens rather than an API key: `agent_key` is revisited when that
lands.

### 4.18 `GET /v1/agents/verified-rate` — each agent's verified rate (ADR-016, `implemented`)

The private dashboard's per-agent numbers (ADR-016). Session only, any person of the org; no CSRF (a
read). Without a session it is `401`. A key is refused as on the other session routes: an agent key
gets `403 wrong_principal_kind`, a person's key `403 session_required` (§6.4). A cookie and a key
together get `400 ambiguous_credentials`. **An agent can never read its own rate** (ADR-016 §5).

Query, all optional:

- `since`, `until`: RFC 3339 instants, the window `since <= created_at < until` (ADR-016 §2.4).
  The defaults are `until` = the request's time and `since` = `until` − 30 days. A value that is
  not RFC 3339, a window with `since >= until`, or one longer than 366 days is
  `400 validation_failed`, with `errors[]` naming `since` or `until`: never an empty answer.
- `agent_id`: one agent. A value that is not one of the org's agents, or not a UUID, gives an empty
  `agents` list, never `404` or `403`, so it says nothing about another org (ADR-016 §2.5).

Any other query parameter is `400 validation_failed`, as on the other reads.

The org is the session's (the client org when the session acts for a client, §6.3a). Every agent of
that org is listed, also one with no action in the window: zero counts and `verified_rate_bp: null`.
The agents of a client org never appear in the agency's answer, nor the reverse.

```json
{
  "window": { "since": "2026-11-16T10:00:00Z", "until": "2026-12-16T10:00:00Z" },
  "agents": [
    {
      "agent_id": "01900000-0000-7000-8000-0000000000a1",
      "agent_name": "Content agent",
      "proposed": 51,
      "denied_by_policy": 2,
      "rejected": 1,
      "invalidated": 0,
      "lapsed": 1,
      "pending": 2,
      "execution_failed": 1,
      "unknown": 1,
      "verification_failed": 1,
      "verified": 42,
      "not_checked": 0,
      "sandbox": 7,
      "finished": 45,
      "verified_rate_bp": 9333
    }
  ]
}
```

- **Classes.** Each counted action is in exactly one class, from its current state: the classes are
  checked in ADR-016 §2.1's order and the first match wins. `proposed` is the total of the ten
  classes; `sandbox` is counted apart and is in no class (ADR-016 §2.2).
- **The rate.** `verified_rate_bp` (`scoreBp` in ADR-016 §2.7) is
  `floor(10000 × verified / finished)`, in basis points (0–10000, an integer), and `null` when
  `finished < 5` ("not enough data"), where
  `finished = verified + verification_failed + execution_failed + unknown + not_checked`.
  - Only `verified` counts as good (rule 6). `not_checked` and `unknown` count against it.
  - `denied_by_policy`, `rejected`, `invalidated` and `lapsed` are outside the rate: they are the
    control working, not the agent failing. `pending` and `sandbox` are outside it too (ADR-016
    §2.3).
  - **What the rate does not say.** It counts each action's current verification state, nothing
    after it: an action that Levyrail's undo later reversed (ADR-020) stays `verified`, and the undo
    is itself an action of the same agent, counted in its own class (a verified undo adds one more
    `verified`). An authorized delegated action whose agent never takes its execution token stays
    `pending` until it is cancelled or expires (at its `expires_at`, at most 7 days after the
    proposal), then `lapsed`: outside the rate either way. An agent that runs only the calls it
    expects to work is never marked down for the others; a token taken and never reported ends
    `unknown`, which does count against it. Read the rate beside `pending` and `lapsed`, never
    alone. These are the org's own numbers: the route is session only, never public.
- **Counts are integers**, a JSON number each. They are counts, not money (rule 1 does not apply).
- **Order and paging:** by `agent_name`, then `agent_id`. This read is a deliberate exception to the
  cursor convention of §1.9: one answer holds every agent of the org. A cursor would be an
  additive change if an org's agents outgrow one answer.
- **Wording** (ADR-016 §2.6, rule 10): a client shows it as "verified rate", always with its
  denominator and window ("42 of 45 finished actions verified · last 30 days"). It is never shown as
  a trust score, a rating, certified, safe or a bare percentage. The rate appears on nothing public:
  not on the public receipt, its badge or the signed receipt payload (ADR-022 §2.8 allows plain
  counts only). It is not a guarantee, a certification or a compliance claim, and the client says
  so in one line beside it.

The answer is computed when asked; nothing is stored. A later class or field is an additive change
(§1.9), and a client ignores a field it does not know. No new problem code: §1.7 and §6.7.

This section is the agreed shape. The route is in the §2 endpoint index together with its contract
schema and OpenAPI operation (`implemented`), so the index and the OpenAPI document stay one list.

### 4.19 Outbound webhooks (ADR-028, `implemented`)

Levyrail sends a short signed request to a URL a person of the org typed when something happens to
an action or a kill switch (ADR-028). A webhook is a notification: it is **never evidence and never
a receipt** (hard rule 6). Deliveries can arrive late, twice or not at all; a receiver drops a
repeat by `webhook-id` and reads the API with its own key when it needs more.

**Routes.** Every route is for a **session** of a person of the org, and the org is the session's
(the client org when the session acts for a client, §6.3a), never a body's (hard rule 2). An agent
key is `403 wrong_principal_kind` and a person's key `403 session_required`. Every write needs
`X-CSRF-Token` (§6.1), and so does `GET /v1/webhooks/endpoints`, since it can return a URL that is
a secret. Creating, switching, testing and resending need the role **`admin` or above**; below is
`403 insufficient_role` (§6.3b). Any person of the org may read both lists. Contract:
`packages/contracts/src/api/webhook-endpoints.ts`.

| Route                                             | Body                   | Answer                              |
| ------------------------------------------------- | ---------------------- | ----------------------------------- |
| `GET /v1/webhooks/endpoints`                      | –                      | `200` `WebhookEndpointList`         |
| `POST /v1/webhooks/endpoints`                     | `{ url, event_types }` | `201` `CreatedWebhookEndpoint`      |
| `POST /v1/webhooks/endpoints/{id}/state`          | `{ active }`           | `200` `WebhookEndpoint`             |
| `POST /v1/webhooks/endpoints/{id}/test`           | –                      | `202` `WebhookDelivery` (`pending`) |
| `GET /v1/webhooks/deliveries?endpoint_id=&state=` | –                      | `200` `WebhookDeliveryList`, paged  |
| `POST /v1/webhooks/deliveries/{event_id}/resend`  | `{ endpoint_id }`      | `202` `WebhookDelivery` (`pending`) |

- **An endpoint never changes except `active`.** There is no route that changes its URL, events or
  secret, and none that deletes it. To change one, a person creates a new endpoint and switches the
  old one off; both send while both are on, with the same `webhook-id` for one event.
- **At most 5 active endpoints and 50 rows** per org. A sixth active endpoint, on creation or when
  one is switched on, and a 51st row are `409 too_many_endpoints`; nothing is written.
- **The URL**, checked when it is saved on the parsed URL (WHATWG), and stored as its serialised
  `href`: `https` only, at most 2048 characters in the request and again in the serialised `href`
  (which can be longer, by percent-encoding or punycode), no userinfo, no fragment, the default port or
  `:443`, and a host name of at least two labels that is not an IP literal (`https://127.1/` and
  `https://0x7f.1/` parse to one) and not under `.localhost`, `.local`, `.internal`, `.arpa`,
  `.invalid`, `.test` or `.example`. Anything else is `400 validation_failed` with
  `errors: [{ path: "$.url", message }]` (as every body check of this API; no problem has a `field`
  member) and nothing is stored. A query is allowed, so **the URL is a secret**: the list shows it in full
  to `admin` and `owner` only, and the scheme and host to a `viewer` or an `approver`; it is never
  in a log, an error, an event or a delivery. The destination is checked again on every delivery
  (public addresses only, no redirect followed).
- **`event_types`**: one or more of `action.approval_requested`, `action.authorization`,
  `action.execution`, `action.verification`, `action.verification_mismatch` and
  `kill_switch.changed`, each once. `*`, `webhook.ping`, an unknown type, a repeat and an empty
  list are `400 validation_failed`. An endpoint receives only the types it lists, and only events
  that happen after it is created.
- **The secret** is `whsec_` and 32 random bytes in base64, in the `201` answer only, this once.
  There is no `Idempotency-Key`: if the answer is lost, the person switches that endpoint off and
  creates another. No later read, log, event, delivery or problem holds it.
- **`state`** switches an endpoint on or off; the same state again changes nothing. A switched-off
  endpoint stays in the list with `disabled_reason` `person`, or `failing` when the worker stopped
  it after 50 deliveries in a row ended `failed` or `unknown`.
- **`test`** queues exactly one `webhook.ping` delivery for that endpoint, whatever its
  `event_types`. On a switched-off endpoint it is `409 endpoint_inactive`. Its `202` says the ping
  was queued, not that the receiver took it.
- **The deliveries list** gives the current state of each (event, endpoint) pair of the org, newest
  first by `occurred_at`, paged with `limit` and `cursor` (§1.9): `event_id`, `type`,
  `endpoint_id`, `state` (`pending`, `claimed`, `retry`, `delivered`, `failed` or `unknown`),
  `attempt`, `last_status`, `error`, `occurred_at` and `next_attempt_at`. It holds no body, URL or
  secret. `last_status` is the receiver's last HTTP status, any three-digit number, or `null`.
  `next_attempt_at` is set only for `pending` and `retry`; a `claimed` delivery's lease time is not
  shown (`null`). `error` is a closed code: `destination_refused` (a refused host or address, or DNS, shown
  as one, so the list says nothing about what Levyrail's resolver sees), `connect`, `tls`,
  `timeout`, `too_large`, `redirect`, `http`, `lease_lost`, `endpoint_inactive`, `erased`, or
  `other` for an error recorded before the closed list (its text is never shown). The delivery
  `type`, the endpoint's `event_types` and the delivery `error` are open sets (§1.9): a client shows
  a value it does not know as it is, or as "other", and never fails on it. An `endpoint_id`
  of another org is the generic `404`.
- **`unknown` is never sent again by Levyrail on its own** (hard rule 5): the request left and no
  answer said what happened. **`resend`** is the only way it is sent again: it queues the pair once
  more with the same `webhook-id` and body, and records who pressed. Only a pair whose current
  state is `failed` or `unknown` can be resent; anything else, and the second of two concurrent
  resends, is `409 delivery_not_resendable`. A resend of a pair whose endpoint was switched off since
  is answered `202` and the delivery then closes `failed` with `endpoint_inactive`, without a request
  (the check is the claim's in the database and the sender's, not the route's). `{event_id}` is the textual event id below.
- **Bounded.** `test` and `resend` together allow 10 requests a minute per org, then
  `429 rate_limited` with `Retry-After`; if the limiter's store cannot be read, `503` and nothing is
  written.
- Another org's id on any route, an unknown id, and a resend of a pair with no delivery are the
  generic `404 not_found`, the same answer for each.

**The request a receiver gets.** A `POST` with `Content-Type: application/json` and
`User-Agent: Levyrail-Webhooks/1`, signed as [Standard Webhooks](https://www.standardwebhooks.com/):
`webhook-id` (the event id), `webhook-timestamp` (Unix seconds at sending) and `webhook-signature`
(`v1,` and the base64 HMAC-SHA256 with the endpoint's secret over `<id>.<timestamp>.<body>`). No
other application header is sent. A receiver refuses a timestamp more than 5 minutes from its clock
and drops a repeat by `webhook-id`; a retry keeps the id and the body, with a new timestamp and
signature. `verifyWebhook` of both SDKs does both checks (ADR-028 §6 step 2).

The **event id** is one prefix per type, a colon and the id of the row that caused it:
`approval:<action id>`, `authorization:<action event id>`, `execution:<action event id>`,
`verification:<action event id>`, `mismatch:<action id>`, `kill_switch:<switch id>:<org id>` and
`ping:<UUID>`. One event has one id, however many times it is sent and to however many of the
org's endpoints.

The **body** is at most 4 KiB, with these fields and no others:

```json
{
  "schema": "levyrail.webhook.v1",
  "id": "execution:01900000-0000-7000-8000-0000000000e1",
  "type": "action.execution",
  "occurred_at": "2026-12-16T14:00:10.000Z",
  "action_id": "01900000-0000-7000-8000-0000000000a1",
  "action_type": "cms.publish_post",
  "state": "SUCCEEDED",
  "receipt_url": "https://app.levyrail.com/actions/01900000-0000-7000-8000-0000000000a1/receipt"
}
```

- Every body has `schema`, `id` (equal to `webhook-id`), `type` and `occurred_at` (the time of the
  row that caused it).
- `action.approval_requested` (`state` is `PENDING`), `action.authorization` (`AUTHORIZED`,
  `DENIED`, `REJECTED`, `EXPIRED`, `CANCELLED` or `INVALIDATED`), `action.execution` (`SUCCEEDED`,
  `FAILED` or `UNKNOWN`) and `action.verification` (`VERIFIED`, `FAILED` or `UNKNOWN`) add
  `action_id`, `action_type`, `state` and `receipt_url`.
- `action.verification_mismatch` adds `action_id`, `claimed_by` (`report` or `dispatch`),
  `failed_checks` (1 to 32 closed ids of the checks that failed, each once, never a value) and
  `receipt_url`.
- `kill_switch.changed` adds `kill_switch_id`, `scope` (`org`, `api_key` or `global`) and `state`
  (`on` or `off`). A `global` switch reaches each covered org as its own event, with its own id.
- `webhook.ping` adds nothing.
- `receipt_url` is the dashboard address of the receipt (https with no user, query or fragment,
  at most 512 characters) and shows nothing without a sign-in. No
  body holds a payload, content, title, target host or URL, cost, a person's name or address, an
  agent's name, a note or an error text.
- Events are not ordered: a receiver orders by `occurred_at` and reads the action for its current
  state.

**Problem codes**, all in `PROBLEMS`, none retryable; nothing is written by any of them:

- `409 too_many_endpoints`: a sixth active endpoint (created or switched on) or a 51st row of the
  org.
- `409 delivery_not_resendable`: a resend of a delivery that is not `failed` or `unknown`, or the
  second of two concurrent resends.
- `409 endpoint_inactive`: a test of a switched-off endpoint.

### 4.20 Verify only (ADR-032, `implemented`)

The caller acted with its own tools; Levyrail reads the source with the org's read-only connector
account and answers a **verdict**, signed within seconds. A verification is its own record, never
an action: it has no policy, approval, execution or cost hold (ADR-032 §3.1). The tenant (org,
client, agent) comes from the credential (hard rule 2). Both routes are always registered; a
deployment without `LEVYRAIL_VERIFY_HASH_KEY` (ADR-032 §3.5) answers `POST` with
`503 service_unavailable` and stores nothing.

**`POST /v1/verifications`.** An agent key with `actions:write`, a human key (`approvals:decide`) or
a session, the person's role being `approver` or above, read at each call (§1.3, §6.3b; CSRF as
every session write).
`Idempotency-Key` is required (§1.6). On this route, once unquoted, it is printable ASCII from `!`
to `~`: a space is `400 validation_failed` (the problem's path `header.Idempotency-Key`), before
the body is read or anything is stored. The body (`CreateVerificationRequest`, closed):

| Field      | Required | Meaning                                                                                                                                                                                                                                             |
| ---------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`     | yes      | An action type the registry lists as verifiable; a type with no read, or a reverse type, is `422 type_not_verifiable`                                                                                                                               |
| `account`  | no       | One of the org's connector accounts for the type's provider; an unknown or foreign one is `404`. Without it, the org's single account for the provider (F1 §5)                                                                                      |
| `expected` | yes      | The claimed end state, in the payload the type takes on `POST /v1/actions`, checked by its adapter (`422 invalid_payload`). `expected.account`, if set, equals `account` (`422 account_mismatch`). Never echoed, never stored as sent               |
| `object`   | per type | `{ "id" }`, the provider's id: required for an id the caller reports (`422 object_required`), refused when it differs from an id in `expected` (`422 object_mismatch`), refused for a type found by key (`422 object_not_accepted`)                 |
| `since`    | yes      | RFC 3339 UTC with three fraction digits; at most 7 days before the server's clock and at most 60 seconds after it, else `422 invalid_since`. The object must not be made or changed before it                                                       |
| `tier`     | no       | `lite` (default) or `full` (ADR-032 §3.7)                                                                                                                                                                                                           |
| `wait`     | no       | `sync` (default; up to 10 seconds, then `202`) or `async` (`202` at once)                                                                                                                                                                           |
| `external` | no       | `{ source, action_id, trace_id }`, the caller's own ids: `source` from the closed list of ADR-032 §3.2, `action_id` 1–255 printable ASCII characters with no space (`!` to `~`), `trace_id` 32 lower-case hex. Never used to find or allow anything |

A sandbox key is `422 sandbox_not_verifiable`.

**A type found by key** is read by a key its adapter takes from `expected`: for
`shopify.publish_product` the `handle`; for `shopify.publish_article` `<blog_id>/<handle>`, since a
handle is unique only within its blog. `expected` is checked as the type's payload first, so a
missing `shop`, `handle` or `title` (and, for an article, `blog_id`) is `422 invalid_payload`
(detail `missing_field`), and any other field but `account` is `422 invalid_payload` (detail
`unknown_field`), before the account and object rules. The key finds the object; it is not the duplicate key, which is the `object_id` the read records (ADR-032 §3.4), so
the same handle in two blogs is two objects. `shopify.refund_order` is not found by key: the caller
reports the refund's id, Shopify's REST digits with no leading zero; any other spelling, a GraphQL
`gid://…` among them, is `422 invalid_payload` (detail `object_id_malformed`), never rewritten.

**Answers.** `201` (the read ended: `state: "done"` with its verdict), `202` (`state: "reading"`,
no verdict yet) and `200` (a replay of the same key and body). A replay answers the record's
**current** state, as `GET` does, so a replay after a `202` gives the verdict once there is one;
this is the one exception to §1.6's "same body". `400 idempotency_key_missing` or
`validation_failed`; `403 insufficient_role` or `forbidden_scope`; `404` (an unknown or foreign
`account`); `409 idempotency_key_mismatch`; the `422` codes above; `429 rate_limited` or
`quota_exceeded` (§6.5).

**`GET /v1/verifications/{id}`.** `actions:read`, which every key minted today holds (§6.4), under
the rules of `GET /v1/actions/{id}` (§1.4):
an agent key sees its own agent's verifications, a person the org's; anything else is `404`. A key
with `actions:write` and without `actions:read` can create a verification but cannot read it:
`GET` is `403 forbidden_scope`. It learns the verdict of a `202` by sending the same `POST` again
(same key, same body), which answers the record's current state.

**The record** (`VerificationV1`): `verification_id`, `state` (`reading`, then `done` once),
`type`, `provider`, `account`, `object_id`, `since`, `since_by: "caller"`, `tier`, `verdict` and
`code` (null while reading; `code` is null for `VERIFIED` only), `failed` (the first failing check
of a `MISMATCH`, or `object_older_than_token` on that `UNVERIFIABLE`, else null), `counts` (the counts the judge reports, no field values), `hint`
(`"send an earlier since"`, with `same_second_as_token` only), `matched_by` (`reported` or
`search`; null while reading), `duplicate_of` (an earlier `VERIFIED` of the same object within 30 days that the caller
may read, else null), `rechecks_of`, `external`, `cost` (`{ "state": "known", "amount_micros":
"0" }`, a declared zero, hard rule 7), `signature` (null while reading, `"pending"` once done
until the signer runs, then `{ kid, jws }`), `created_at` and `decided_at`. `planned`, with
the publication route: `GET` alone adds `public` and `public_id` (§6.6k), both or neither,
`public_id` set exactly when `public` is `true`; the answers of `POST`, its `200` replay included,
have neither. The verdict is written once and never changed.

**How the verdict is found** (`verdictOf` in the contract, one source for the API and the worker):
the reads are taken in plan order and the first that is not a pass decides, by the table below; a
plan with no read is `UNVERIFIABLE` with code `invalid_plan`; in `full`, a read still `PENDING`
after the last re-read ends `UNVERIFIABLE`, keeping that read's code (`finalVerdictOf`), so a
`full` record is never done and `PENDING`. In `lite`, `PENDING` is the final,
signed verdict; in `full` the state stays `reading` through the re-reads. A read whose payload is
gone (ADR-032 §3.5) is never judged: `UNVERIFIABLE`, code `payload_gone`. A `MISMATCH` and an
`object_older_than_token` carry `failed`, equal to `code`; no other record does.

**The verdicts** (ADR-032 §3.3, a closed table): `VERIFIED` (at least one planned read, every one
a pass), `MISMATCH` (the object is there but differs), `NOT_FOUND` (the read-only account cannot
see it), `PENDING` (not decided yet, such as a scheduled post) and `UNVERIFIABLE` (Levyrail cannot
say: never a pass). Only `VERIFIED` means the action happened as claimed (hard rule 6).

**The receipt** is `levyrail.verification_receipt.v1` with the header `typ`
`levyrail-verification+jws` (ADR-032 §3.6); the SDKs check it with their own entry point. A
verifier of action receipts answers `malformed` for it. `external` is not signed: the receipt
carries `external_sha256` only.

**The webhook** `verify_only.completed` (ADR-032 §3.5) is specified with the ADR-028 amendment
(ADR-032 §7 step 2), not here.

## 5. Still open

### 5.1 From C1

- **`http.request` payload and `http_check` evidence.** Defined by C1 in docs/lev-013/spec.md §4
  and §5 and summarised in §4.11; the receipt types the evidence (`HttpCheckEvidence`).
- **Confirmation of §4.** C1 confirmed it (#278, 2/12); what waits for the freeze is B1 (money of a
  request at most 2^63 − 1), B3 (`snapshot_schema` an open set) and N9 (`policy.reason` an open
  set), which need the founder's leave to change a merged test (rule 9). A renamed route or code
  is cheap now and impossible after 8 December.
- **Timeout code.** `apps/api/src/app.ts` answers a timed-out request with
  `tax_quote_unavailable` (503), a tax-era code. v1 uses a neutral retryable code,
  `service_unavailable` (503); C1 adds it to `problem.ts` and `app.ts` in a `core` PR before the
  freeze (issue #173).

### 5.2 From C2 (ADR-005)

ADR-005 is merged; its public shapes are in §6. C2 confirms the "proposal" items of §6 on the PR
that merges it.

### 5.3 Tax routes in the OpenAPI document

`/v1/quotes`, `/v1/quotes/{id}/bind`, `/.well-known/levyrail-jwks.json`, `/v1/receipts/{id}` and
`/v1/connectors/**` are not part of v1. They leave `openapi.ts` in the same PR that removes the
routes (LEV-005a, issue #173 point 8).

### 5.4 Known gaps in the frozen status sets

- **`POST /v1/workflows` and `sandbox_type_unsupported`.** The route can answer
  `422 sandbox_type_unsupported` (§4.16), but its status list does not name it: the status set is
  frozen (§1.9). No key reaches it today, since the route is `internal` and a sandbox key has no
  `workflows:write`. The list names it in `/v2`, or when the route leaves `internal` (C4, #278).

## 6. Accounts, sessions, keys, usage and the public receipt

Behaviour is ADR-005 (C2); this section fixes the public shapes, as ADR-005 §2.11 asks of C3.
"Proposal" marks what ADR-005 leaves open; C2 confirms it on the PR that merges this section.
Everything here except `GET /v1/usage` and the public receipt is for the dashboard (a browser):
those operations carry `x-levyrail-audience: dashboard` (§0) and SDKs do not expose them.

### 6.1 Credentials

| Routes                                                                                                   | Credential                                          |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `POST /v1/auth/magic-link`, `POST /v1/auth/magic-link/verify`, `POST /v1/auth/sign-in-code/verify`       | none (Turnstile on `POST /v1/auth/magic-link` only) |
| `GET /v1/session`, `DELETE /v1/session`, `/v1/api-keys/**`, `…/publication`                              | session only                                        |
| `/v1/clients`, `POST /v1/session/client`                                                                 | session only                                        |
| `/v1/members/**` (§6.3b)                                                                                 | session only                                        |
| `GET /v1/agents/verified-rate` (§4.18)                                                                   | session only                                        |
| `/v1/webhooks/**` (§4.19)                                                                                | session only                                        |
| `GET /v1/usage`                                                                                          | session or any API key                              |
| every route a human key may call (§3.4, §4.5–§4.8)                                                       | session or human key                                |
| agent routes: propose, token, result                                                                     | agent key only                                      |
| `GET /public/receipts/{public_id}`, `GET /public/verifications/{public_id}`, `GET /health`, `GET /ready` | none                                                |

A **session** is a cookie `__Host-levyrail_session` (`HttpOnly`, `Secure`, `SameSite=Strict`, 8
hours, no renewal). It acts as a human key of its user's org with the scopes `actions:read`,
`receipts:read`, `approvals:decide`, `policies:write`, `kill_switch:write`, plus the session-only
routes below; the approver recorded is the session's user. Every request with a session cookie and
a method other than `GET` or `HEAD` sends `X-CSRF-Token` (and `GET /v1/api-keys`, `GET /v1/clients`, `GET /v1/members` and `GET /v1/webhooks/endpoints` too, §6.4, §6.3a, §6.3b, §4.19) (the `csrf_token` of sign-in); missing or
wrong is `403 csrf_failed`. A request with a cookie **and** an `Authorization` header is
`400 ambiguous_credentials`. A locked org (ADR-005 §2.4) answers `403 account_locked` to every key
and session.

### 6.2 Magic link (sign-up and sign-in are one flow)

`POST /v1/auth/magic-link` — body `{ "email", "turnstile_token" }`, no credential. Always `202
{ "status": "sent" }`, the same body whether the address is known, unknown or throttled per
address (nothing reveals who asked). The e-mail carries a link whose token is in the **fragment**.
Errors: `400 validation_failed`, `400 turnstile_failed`, `429 rate_limited`, and `503 service_unavailable`
with `Retry-After` while sign-in is not available (ADR-005 §3). `email` is taken as
typed: the server composes it (Unicode NFC), trims it, lower-cases it and composes it again (ADR-005
§7.3), and then it has one `@` with text on both sides, no whitespace, control or invisible format
character, and at most 254 bytes of UTF-8 (`normalizeEmail`, exported from `@levyrail/contracts`
with these schemas, is the one implementation of those steps). `turnstile_token` is any string: a
missing or non-string one is `400 validation_failed`, and every string, the empty one and one longer
than 2048 characters included, goes to the human check, which answers `400 turnstile_failed` (an
empty or oversized token is refused without calling the provider). The request
is `application/json` only, at most 4 KiB, with exactly these two fields and no `Authorization`
header.

`POST /v1/auth/magic-link/verify` — body `{ "token" }`, no credential. A token works once.
`200 { "user": { "id", "display_name", "email" }, "org": { "id", "name" }, "csrf_token",
"expires_at" }` and the two cookies. The first verification creates the account, the sample
workspace (a client org with a budget, an empty policy and `sample-agent`) and the user.
Errors: `400 invalid_token` (unknown, expired, used or malformed: one answer), `403 account_locked`,
`429 rate_limited` (sign-up throttle; the token is then **not** consumed), `503 service_unavailable` (the open default answer of the document: `retryable: true`, with `Retry-After`: the failure counter or a transaction conflict, the token may still be good, send it again; `retryable: false`, without it: a failure after the commit, the token is spent, ask for a new link). `token` is any string, so
a malformed one is `invalid_token` and never a different answer. `email` in an answer is in its
normal form (trimmed, lower case); `csrf_token` is opaque, 16 to 256 characters of `A-Z a-z 0-9 _ -`;
The org `name` is text. `display_name` of a user is text or `null` (a user who has no name), in every
answer that names a user (session, API keys, the receipt's approver).

`POST /v1/auth/sign-in-code/verify` (ADR-005b §2.2; `implemented`) — it exists only while the switch
`LEVYRAIL_SIGNIN_CODE_ENABLED` is `true`. It is off by default, and while it is off the route
answers the generic `404 not_found` and the e-mail carries no code (ADR-005b §2.1). Its body is `application/json`,
`{ "email", "code" }`, closed (an unknown field is `400 validation_failed`); no credential, no
Turnstile (the request for the e-mail passed it). `email` as in `POST /v1/auth/magic-link`; `code`
is exactly six ASCII digits, else `400 validation_failed`. It counts in the same per-IP bucket as
the link's verify (30 an hour, ADR-005 §2.5). The answer on success is the link's:
`200 { "user", "org", "csrf_token", "expires_at" }` and the same two cookies, the account
provisioned on first use. Errors: `400 invalid_code`, one answer with the same body and headers for
an unknown address, no live code, an expired, used, wrong or voided code, and an address whose
day's budget of 10 wrong codes is spent; `403 account_locked`; `429 rate_limited` (the per-IP
bucket, or the sign-up throttle, the token then kept); `503 service_unavailable` as for the link,
where "ask for a new link" reads "ask for a new e-mail". Five wrong codes void a code; the link of
the same token stays valid. `invalid_code` (`400`, not retryable) joins §6.7 and the problem codes
of the contract with the route.

### 6.2a Sign-in with a provider (ADR-011 §2.2, §2.6; all `implemented`)

`GET /v1/auth/providers` → `200 { "providers": [...] }`: the providers whose sign-in is configured
(`google`, `github`; an open list, `apple` joins after the debut), each once; empty when sign-in is
not wired or switched off. `start` exists only where sign-in and a provider's app are wired
(the route is absent until then).

`POST /v1/auth/oauth/{provider}/start` is an HTML **form** (`application/x-www-form-urlencoded`)
with `turnstile_token` only, counted in the per-IP bucket of the magic-link request. `303` to the
provider, with the binding cookie `__Host-levyrail_oauth`. Where to land after sign-in is not a
field (no open redirect). Errors as §6.2: `400 validation_failed`, `400 turnstile_failed`,
`404` for any other provider, `429 rate_limited`, `503 service_unavailable`.

`GET /v1/auth/oauth/{provider}/callback` reads `code`, `state` and `error` and lets the provider's
other parameters through to its checks. In every case it can, it answers `303`: to
`/auth/callback#token=…` (the one-time token in the fragment, which the web page sends to
`POST /v1/auth/magic-link/verify`, §6.2) or to `/sign-in?error=<code>`. No session is made here;
the one existing sign-in path makes it.

### 6.3 Session

`GET /v1/session` → `{ "user": { "id", "display_name", "email", "role" }, "org": { "id", "name" },
"expires_at", "locked" }`. `role` (`planned`, ADR-017, §6.3b) is the user's role in the session's
org, read on this request; it is also in the `200` of `POST /v1/session/client`. The sign-in answer
(`POST /v1/auth/magic-link/verify`, §6.2) carries no role: the dashboard reads it here. It is additive
(§1.9): until the route sends it, a client treats a missing `role` as unknown, never as `owner`. `DELETE /v1/session` → `204`, also for an ended session (needs CSRF).
No cookie, or a revoked or expired one, is `401 unauthorized`.

**Session tag (ADR-005 §9, issue #340; additive, §1.9).** The cookie is shared by every tab of a
browser, so a tab can send a request as a session it is not showing. Every answer to a request
whose cookie named a **live** session (active or locked), whatever its status, carries
`Levyrail-Session: <tag>`: 43 characters of base64url, the same for the life of one session,
different between two sessions, with no org or user id in it. The answer of
`POST /v1/auth/magic-link/verify` that sets the cookies carries the tag of the new session, and so
does the `200` of `POST /v1/session/client` (§6.3a);
`DELETE /v1/session` carries the tag of the session it ended. An answer to a request with no
cookie, an invalid cookie or an API key has none. A client that shows one session remembers its tag
and drops an answer with another one (or none, on a `2xx`) and asks `GET /v1/session` again.
A write with the cookie **may** send `Levyrail-Expected-Session: <tag>`: when it is not the tag of
the session the cookie names, the answer is `409 session_changed` (§1.7), nothing is written and the
answer carries the tag of the session that was found. The check runs after the session is resolved
and a lock answered, and before CSRF, the limit, the scope and the route. It is optional, ignored
with an API key, and can only make a request fail: the tenant still comes from the credential
(hard rule 2). The tag is not a secret and not a credential. SDKs, the MCP server and the
templates use API keys and never see either header. OpenAPI: the response header on every answer of
an operation that takes the cookie, the optional request header on its writes, and the code in the
open set of problems (not a new response status).

### 6.3a Clients of an account (ADR-005 §12)

An agency has one account org and up to `LEVYRAIL_FREE_MAX_CLIENTS` client orgs (default 3, the
sample workspace of sign-up counted). A session is bound to **one** client org, which every session
route (report, budget, approvals, branding, policy) reads as "the session's client". The person
chooses another client by **replacing the session**; nothing lets one session act in two orgs, and
`GET /v1/session` is unchanged (its `org` is the session's client). All three routes are session
only and need the CSRF header, the read too (it lists tenants): an agent key is
`403 wrong_principal_kind`, a person's key `403 session_required`. Each takes the per-session and
per-IP buckets of §6.5; the add and the switch also share one bucket of 30 per person per hour, so
over it is `429 rate_limited` (a failed write of the bucket is `503`, fail closed).

| Route                     | Answer                                                                                                                                                                                                                             |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/clients`         | `{ "clients": [{ "id", "name", "current" }] }`: the account's clients where the session's person has a user, ordered by name then id; `current` is `true` for the session's own client only. The only route that lists client ids. |
| `POST /v1/session/client` | Body `{ "client_id" }`. `200`: the body of `GET /v1/session` for the **new** session plus its `csrf_token`, both cookies set, `Levyrail-Session` with the new tag. The old session is revoked at once (its cookie is `401`).       |
| `POST /v1/clients`        | Body `{ "name" }`, `Idempotency-Key` required. `201 { "id", "name" }`; a replay is `200` with the same body (§1.6) and adds no second client. It does **not** switch: the dashboard sends `POST /v1/session/client` next.          |

**The switch.** A client the session may choose is a client org of the same account where the
session's person has a user; nothing else. Another account's client, a client of the same account
without a user of this person, and an id that does not exist are all the generic `404 not_found` of
§1.4, the same body; never a `403`, which would say the client exists. A malformed `client_id` is
`400 validation_failed`. The body is closed (an unknown field is `400 validation_failed`). Switching
to the session's own client is allowed and also makes a new session. The new session has a new id,
so a new CSRF token and a new tag (§6.3): another tab sees the tag change, and its write with
`Levyrail-Expected-Session` is `409 session_changed`. Its `expires_at` is the **old** session's: a
switch is not a renewal. A connect flow started before the switch is bound to the old session, so
its callback is refused (§6.6b). The current or the chosen client's org locked (ADR-005 §2.4) is
`403 account_locked`, and nothing is written.

**The add.** The body is closed: `name` only, by the rules of `display_name` (§4.12a: 1–80
characters after NFC, one line); a `budget`, `currency` or org field is `400 validation_failed`. The
new client is provisioned as sign-up provisions one (§6.2): its user for the same person, its budget
from the server's configuration, the default policy and an agent. The `Idempotency-Key` is scoped
to the **account** and the route, not to the session's current client, so a retry sent after a
switch is still a replay. A locked account is `403 account_locked`. One client more than the limit
is `409 client_limit_reached`, and nothing is written.

| Code                   | Status | Retryable | Meaning                                                                                    |
| ---------------------- | ------ | --------- | ------------------------------------------------------------------------------------------ |
| `client_limit_reached` | 409    | no        | The account already has `LEVYRAIL_FREE_MAX_CLIENTS` clients, the sample workspace counted. |

### 6.3b Roles and members (ADR-017, `planned`)

Each user of a client org has one **role**: `viewer`, `approver`, `admin` or `owner`, from least to
most (ADR-017 §2.1). A role is per client org, so a person can be `owner` in one client and `viewer`
in another. Every member reads everything of the org, with one exception: the audit export
`GET /v1/report/export` (§4.12b) is a bulk copy and needs `admin`. Otherwise a role limits what the
member may **change**.
The minimum role of each route is the table of ADR-017 §2.2, which is the one source: this file
does not copy it. A session or person-key route that the table does not list needs `owner`.

**The check.** The role is the role of the credential's user in the credential's org, read on every
request (no cache across requests), so a lowered role applies to the next request and to every key
of that user at once. A request below the minimum is `403 insufficient_role` (below), nothing is
written, and the problem carries `required_role`, the least role the route needs. The order is:
credential → lock → `session_changed` → CSRF → limits → scope → **role** → body → route. Two
routes need a role that depends on the request, so they check it later:

- `POST /v1/api-keys`: an agent key needs `admin`; the role is checked after the body is valid.
- `POST /v1/api-keys/{id}/revoke` of another user's key needs `admin`; the role is checked after
  the key is found, so another org's key is still the generic `404` of §1.4, never a `403`.

The two callbacks that finish a connect or an install (`GET /v1/connectors/oauth/{provider}/callback`,
`GET /v1/chat/slack/install/callback`) check the role when they complete and answer
`303 …?error=insufficient_role` (§6.6b, §4.15), not a problem body. An agent key holds no role and
is unchanged: it never approves (ADR-001 §10). The check is served on the routes of the `admin`
row and on `POST /v1/clients` (ADR-017 §2.2; the drift test `apps/api/test/role-admin-row.pg.test.ts`);
the other rows follow with their route PRs. Where it is served, the problem carries `required_role`;
the OpenAPI `403` text of some of these operations does not name `insufficient_role` yet.

**Adding a client** (`POST /v1/clients`, §6.3a) needs an `owner` **who is the account's holder**
(ADR-017 §2.5). An owner who is not the holder (every owner, while the account has no holder) is
`403 not_account_holder`: the role is enough, the holding is not, so `insufficient_role` would
mislead.

**Members.** Both routes are session only and need the CSRF header, the read too (it lists the org's
people): an agent key is `403 wrong_principal_kind`, a person's key `403 session_required`. The org
is the session's; no body names one.

| Route                            | Min. role | Answer                                                                                                                                                                                                                          |
| -------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/members`                | `viewer`  | `{ "members": [{ "user_id", "display_name", "role", "you" }] }`: the org's users that have a person, ordered by `display_name` (nulls last) then `user_id`; `you` is `true` for the session's own user only. No e-mail address. |
| `PUT /v1/members/{user_id}/role` | `owner`   | Body `{ "role" }`, closed. `200` the member, as in the list, with the role now held. The same role again is `200` and changes nothing (no `membership_events` row).                                                             |

A legacy user with no person is not a member: it is not listed, and naming it is the generic `404`,
the same body as another org's user or an id that does not exist. A role outside the four, an
unknown field or a malformed id is `400 validation_failed`. A change that would leave the org with
no active owner is `409 last_owner`, and nothing is written; the check runs under the org lock of
ADR-017 §2.4, so two owners lowering each other at once leave one of them. An owner may lower their
own role while another active owner remains. A change and its `membership_events` row commit
together (hard rule 3).

Problem answers (added to `PROBLEMS` by C2 with the routes):

| Code                 | Status | Retryable | Meaning                                                                   |
| -------------------- | ------ | --------- | ------------------------------------------------------------------------- |
| `insufficient_role`  | 403    | no        | The caller's role is below the route's minimum; `required_role` names it. |
| `last_owner`         | 409    | no        | The change would leave the org with no active owner. Nothing is written.  |
| `not_account_holder` | 403    | no        | `POST /v1/clients` by an owner who is not the account's holder.           |

Later, with ADR-017a: the members' e-mail addresses (who may read them), invitations, removal and
their codes. The receipt does not change (ADR-017 §2.7).

### 6.4 API keys (session only, every call needs CSRF)

| Route                           | Answer                                                                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/api-keys`              | `{ "data": [ApiKey], "next_cursor" }` of the session's org, revoked keys included, paged as §4.8 (`limit`, `cursor`). Never a secret or a hash.    |
| `POST /v1/api-keys`             | Body `{ "kind": "agent", "agent_name", "sandbox"? }` or `{ "kind": "human" }`. `201` an `ApiKey` plus `key`, **shown once**. No `Idempotency-Key`. |
| `POST /v1/api-keys/{id}/revoke` | `200` the `ApiKey` with `revoked_at`; already revoked → `200`, same body; another org's id → the generic `404`. Revocation is immediate.           |

Revoking a key also cancels the actions it proposed that have not started, except a person's undo:
one cancel each, with its own event, as the signed-in person, in bounded batches inside the
request's time budget. This is best effort: an action already claimed by the worker, dispatching
or holding an execution token is not cancelled, and the same `200` comes when the bound, the
deadline or a failed batch left actions open. A second `revoke` of a key already revoked goes on
with what the first left, and each action can also be cancelled on its own (§3.3). The request
and the answer do not change (ADR-005 §19).

`ApiKey`: `id`, `prefix` (`lr_live_xxxxxxxx` or `lr_test_xxxxxxxx`), `kind` (`agent` or `human`),
`agent_name` (agent keys) or `user` (`{ id, display_name }`, human keys), `scopes`, `created_at`,
`revoked_at` (null while live), and `sandbox` (§4.16: a boolean, always present; `true` only on a
sandbox agent key). Scopes are fixed by kind, never chosen: agent `actions:write`,
`actions:read`, `receipts:read`; human `actions:read`, `receipts:read`, `approvals:decide`,
`policies:write`, `kill_switch:write`. A Bearer key on these routes is `403 session_required`;
more than `LEVYRAIL_FREE_MAX_KEYS` live keys is `409 key_limit_reached`.

**Trial keys** (ADR-005 §10, `planned` until the route serves them). The agent body may add
`"trial": true`: a key that stops working 24 hours after it is made, for the install prompt.
`trial` on a human key or `trial` that is not a boolean is `400 validation_failed` and makes no
key; `false` or absent is an ordinary key, and a sandbox key may also be a trial key (ADR-014).
Every `ApiKey` then carries `expires_at`: `created_at` plus 24 hours on a trial key, set by the
server, never changed; `null` on every other key. An expired key answers as a revoked one does
(`401`), is not revoked in the list, and does not count toward `LEVYRAIL_FREE_MAX_KEYS`.

`agent_name` (proposal for C2 to confirm) matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`. A key's
`scopes` are exactly the ones of its kind, each once, in any order; a request that names `scopes`,
an org or a user is `400`. The secret `key` of a `201` is `lr_live_` or `lr_test_`, the 8 characters
of the key's `prefix` (lower-case letters and digits), `_`, and 43 base64url characters (the
encoding of 32 bytes); it starts with that `prefix`, it comes with `revoked_at: null` (a new key is
live), and it is in no other answer.

`sandbox` (ADR-014 §2.1, §4.16): optional on an agent key, and only `true`; absent makes a real
key. A human key with it, or any other value, is `400 validation_failed`.

### 6.5 Usage, daily quota and rate-limit headers

`GET /v1/usage` — session or any key with `actions:read`:
`{ "plan": "free", "day": "2026-12-10", "actions": { "limit", "used", "remaining", "resets_at" }, "verifications": { … } }`;
`plan` is an open label (`^[a-z][a-z0-9_]{0,63}$`) whose only value today is `free`.
These are counts, not money: plain non-negative integers, with `remaining` equal to what is left of
`limit` (never below 0) and `resets_at` the next UTC midnight after `day`. An action is counted when it is **created**, a replay or a refused
body costs nothing, and a `DENY` decision counts. Over the limit, propose answers
`429 quota_exceeded` with `Retry-After` (seconds to UTC midnight); nothing is written.

The answer also has `verifications` with the same four fields (§4.20). A verification counts when
it is created (`201` or `202`), whatever its verdict; a replay or a re-check Levyrail made itself does not. The free plan's daily
number is 20, a configuration value (`LEVYRAIL_FREE_VERIFICATIONS_PER_DAY`, ADR-032 §9). Over it,
`POST /v1/verifications` answers `429 quota_exceeded`; actions and verifications are counted
apart.

For a session or a person's key, the answer also has `api_keys: { "limit", "live" }` (ADR-032
§3.8; always absent for an agent key): `limit` is
`LEVYRAIL_FREE_MAX_KEYS` and `live` the org's keys that count toward it, unrevoked and not expired
(§6.4): the same count the `409` check uses (OAuth grants, ADR-011a §2.7, once
they exist, counted by both). Plain non-negative integers; `live` may exceed `limit` after the limit is lowered, and then
`POST /v1/api-keys` answers `409 key_limit_reached` until enough keys are revoked.

Every limited route answers `429 rate_limited` with `Retry-After` (seconds) and, on every limited
route, `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (seconds) for the narrowest
bucket that applied. The order is per IP, authentication, account lock, per key or session, scope,
route, so a refusal happens before any work. Clients retry a `429` after `Retry-After` and never
before (§1.8).

### 6.6 Publication and the public receipt

`POST /v1/actions/{id}/publication` — session only, CSRF; body `{ "public": true | false }`,
closed (an unknown field or a body over 1 KiB is `400 validation_failed`). The org and the user come
from the session. `200 { "action_id", "public", "public_id", "occurred_at" }`, with
`Cache-Control: no-store`: `public_id` is a 128-bit random value in base64url (22 characters, the
last one of `A`, `Q`, `g`, `w`) while public and `null` otherwise; `occurred_at` is the time of the
publication or withdrawal the answer rests on, or the server's clock for an action never published.
The answer is the state that stands, so a second call changes nothing:

| Body              | Now                       | Answer and effect                                                                                                |
| ----------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `"public": true`  | not public, eligible      | `200`, a new `public_id`; publishing again after a withdrawal mints a new one, and an old id stays `404` forever |
| `"public": true`  | public, still eligible    | `200`, the same `public_id`; nothing is written (a double click does not rotate the link)                        |
| `"public": true`  | not eligible              | `409 not_publishable`; nothing is written                                                                        |
| `"public": true`  | a sandbox action          | `409 sandbox_receipt_not_public`; nothing is written (§4.16; ADR-014 §2.6)                                       |
| `"public": false` | public                    | `200`, `public_id: null`; the link stops working at once                                                         |
| `"public": false` | not public (or never was) | `200`, `public_id: null`; nothing is written                                                                     |

When the database is busy (a lock or statement timeout, a serialisation failure or a
deadlock), the answer is the retryable `503 service_unavailable` with `Retry-After: 1`, and
nothing was written.

Eligible (ADR-005 §2.11, read again at every public read): execution `SUCCEEDED`, verification
`VERIFIED` with `evidence_level` `verified`, not a sandbox action, the org's content not erased;
every check the latest verification cites passed; every cited check that has an address class has
`public` (`dev_allowed` is never public), and at least one has one, **or** (ADR-037 §2,
`planned`) at least one passing `connector_read` whose reading account is the action's org's and
was live at the time of the read (a later revoke or reconnect does not end the page); an action
verified only by `rest_readback` is not eligible; `planned` (ADR-006 §7.2 item 6): an
`http.request` also needs an eligible `http_check` (§4.11); a `cms_post` also needs a
passing `rest_readback` and a passing `public_url` (docs/lev-002/api-spec.md §4.3). `planned`
(§4.14a): a `chain_payment` row has the address class `public`, and an action on a test network is
not eligible. Another org's action, an unknown one and a malformed id are the generic `404`.

`GET /public/receipts/{public_id}` — no credential, `Cache-Control: no-store`. Unknown, withdrawn,
never selected, replaced by a newer one, no longer eligible, dev-allowed, a sandbox action's or another
tenant's: the **same generic `404`**. The body
is built by copying an allowlist, never by deleting from the private receipt:

| Field                           | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`                        | `levyrail.public_receipt.v1`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `action_id`, `type`             |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `snapshot.hash`                 | 64 hex                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `target.host`                   | The public host of the target (without the port: a server that builds this answer from a target host that has one drops it, or leaves `target` out), only if the adapter names one **and** it is public: a name of at least two labels (at most 253 characters, no scheme, port or path) whose last label is not a number and not a local-only suffix (`localhost`, `local`, `internal`, `localdomain`, `lan`, `home`, `corp`, `intranet`, `test`, `invalid`, `example`), or a public IPv4 address in dotted-quad form (not private, loopback, link-local, shared, documentation, multicast or reserved). Otherwise `target` is left out; it is never `{}`. The vectors of `tests/contract/fixtures/signed-receipts/public-host.json` define this rule (input, and the host shown or none): if this text and the file disagree, the file wins; a change to the rule changes that file first, and every copy of the rule must be tested on it |
| `verification.checks`           | `[{ "check", "result": "pass", "checked_at" }]`, public passing checks only, at least one and at most 50; `check` is a label as in `planned_checks` (`^[a-z][a-z0-9_]{0,63}$`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `signatures`, `unsigned_reason` | The action's own signatures and whether its current content is signed (§6.6d); `planned`: absent until signing runs on production                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `anchors`                       | Each signature's place in a day's Merkle tree and that tree's record on chain, salt included (§6.6e). Absent where no signature is served, or when the record could not be read                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

`confirmations` (ADR-034 §3.2, `planned`: absent until the projection serves it): the list of
`GET /v1/actions/{id}/confirmations` (§6.6j), `{ "data", "state" }`, every row of this action's
receipt. On a connector receipt that does not show its host (no `target`; `host_private`, §6.6d,
is one) it is instead an array of `{ "as", "confirmed_at", "status",
"address_changed_since_confirmation" }`, one per confirmation, signed or not: no JWS and no anchor
entry, since a confirmation's JWS holds a hash of the payload that names the owner's host. No
person and no address in either form.

`undone` (ADR-020 §13 A6): `null`, or `{ "at" }`,
the `occurred_at` of the undo's event that recorded its verification as `VERIFIED`, read at each
public read and not signed. It is on every action type, `host_private` included, and always `null`
on an undo's own public receipt. It names no undo id, person, reason or target. The page shows the
date in UTC ("29 Dec 2026") above the verified line: "Undone on <date>; Levyrail verified the undo.
This receipt shows what was done and checked before it." An undo in progress, failed or `UNKNOWN`
gives `null`. The signed receipt and the public evidence pack do not change.

Never: tenant, user, agent or key ids, payload, cost, policy, request headers, credentials. A
**connector receipt** (ADR-037 §3, `planned`: every shown check is `connector_read`) adds exactly
`provider` (the prefix of `type`), `verification.status` (`VERIFIED`) and `evidence_level`
(`verified`), and `execution` with `status` (`SUCCEEDED`) and `closed_at`, no attempts; its
`target.host` is shown only when it is one of `PUBLIC_PROVIDER_HOSTS` (`api.mailchimp.com`,
`api.notion.com`, `api.stripe.com`, `api.webflow.com`, `discord.com`, `graph.microsoft.com`,
`searchconsole.googleapis.com`, `slack.com`). Any other signed host (a Shopify shop, a WooCommerce
store) is `unsigned_reason: host_private` (§6.6d): no `target`, `signatures: []`, no `anchors`.
A signed connector receipt always shows its `target.host` (every connector adapter signs one). A
receipt that mixes `connector_read` with another check keeps the generic shape (no connector
fields, no `host_private`); no adapter plans both today, and one that does needs its own line here
first.
Never: object or page ids, the account or its label, property names or values, titles, amounts,
people or `target.url`. A
`cms_post` receipt (managed demo, `internal`) carries the additional fields of
docs/lev-002/api-spec.md §4.3 under the same `schema`; clients ignore fields they do not know.

#### 6.6.1 The public receipt of a `cms_post` action

The exact JSON of lev-002 §4.3's allowed column. They are optional fields of the same
`PublicReceiptV1`, so the frozen document only grows: present exactly when `type` is
`cms.publish_post` (`authorization`, `execution`, `cost`, `events`, `snapshot.schema` and
`verification.status` always; the others when they can be shown), and never on another type. The
generic fields above keep their meaning. Every field is copied from an allowed row of the eligible
action (lev-002 §4.3 "Provenance"); a field that cannot be shown that way is left out, never sent
empty.

| Field                   | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot.schema`       | `levyrail.cms_publish.v1`                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `snapshot.title`        | The snapshot title, only when the passing `rest_readback` row matched the content hash (`checks.content` true; lev-002 §4.3). Otherwise absent.                                                                                                                                                                                                                                                                                                                |
| `target.host`           | As above (public host only).                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `target.post_id`        | `post_id` of the passing `rest_readback` row, a string of digits.                                                                                                                                                                                                                                                                                                                                                                                              |
| `target.link`           | `url` of the passing `public_url` row, rebuilt as `https://` + host (+ `:port` if not 443) + path; no userinfo, query or fragment. Its host is `target.host`.                                                                                                                                                                                                                                                                                                  |
| `authorization`         | `{ "status": "AUTHORIZED", "approval": null \| { "decision": "approve", "decided_at", "approved_by": "client_approver" } }`. `approval` is `null` when policy allowed it. `approved_by` names a role, never a person or an employer: someone who held the approver role or above in the client org when deciding (ADR-017 §2.2). That can be an agency member with a role in the client org (ADR-034 §3.2), so the value never means "the client's own staff". |
| `execution`             | `{ "status": "SUCCEEDED", "closed_at", "attempts": [{ "started_at", "outcome" }] }`; the number of attempts is the array's length.                                                                                                                                                                                                                                                                                                                             |
| `verification.status`   | `VERIFIED`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `verification.checks[]` | As above, plus `url` on a `public_url` row (its `url`, rebuilt as `target.link`) and `content_match` on a `rest_readback` row (its `checks.content`).                                                                                                                                                                                                                                                                                                          |
| `cost`                  | `{ "currency", "lines": [{ "kind", "cost_status", "amount" }], "total" }`, the amounts of §4.9 (strings of micro-units, tagged). A line keeps the status table of §4.9 for its `amount` and the total is pending exactly when a line is (§3.2 rule 3), so a pending cost is never shown as 0. No `operation_id`.                                                                                                                                               |
| `events[]`              | `{ "seq", "axis", "from", "to", "actor": { "kind" }, "source", "reason", "occurred_at" }`; `reason` only when `actor.kind` is `system` (a code the server wrote), else `null`.                                                                                                                                                                                                                                                                                 |

Never in it, besides the list above: `workflow_id`, `site_id`, `draft_version`, the snapshot
content, the approver's name or id, HTTP statuses, error classes, raw responses, IPs,
`provider_request_id`, reservation ids, budget limits, `actor.id`, free-text reasons, event `data`.

### 6.6a Connector accounts (session only, every call needs CSRF)

The routes of `docs/debut/f1-connectors-spec.md` §5b: the person pastes a **read-only** key, Levyrail
checks it with one bounded `GET` to the provider, seals it and stores the account. Levyrail reads
with that key to verify a delegated action (`connector_read`, §4.1b); it never writes with it. Every
call needs a session of a person of the org and the CSRF header; an agent key is `403
wrong_principal_kind` and a human key `403 session_required`. The org comes from the session, never
from the body.

| Route                                           | Answer                                                                                                                                                                                                                                                           |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/connectors/accounts`                   | `{ "data": [ConnectorAccount], "more" }`: the org's accounts, live and revoked, newest first, at most 100 (`more` says rows exist beyond them).                                                                                                                  |
| `POST /v1/connectors/accounts`                  | Body below. `201` the `ConnectorAccount`. No `Idempotency-Key`: a second `POST` of a live provider is `409 connector_exists`.                                                                                                                                    |
| `DELETE /v1/connectors/accounts/{id}`           | `200` the `ConnectorAccount` with `revoked_at`; already revoked → `200`, same body; another org's id → the generic `404`. The ciphertext is deleted. With `?withdraw_public_links=true`, see below.                                                              |
| `GET /v1/connectors/accounts/{id}/public-links` | ADR-037 §2. `200 { "account_id", "count" }`: the number of the org's public links that rest on the account now, live or revoked account; another org's id → the generic `404`. Any query is `400 validation_failed`. Role: see below. `Cache-Control: no-store`. |

**Public links that rest on an account (ADR-037 §2).** A link **rests on** an account
when the action is public now (§6.6) and its latest verification cites a passing `connector_read`
whose reading account is that account: the row's `verification_results.connector_account_id`, or,
for a row written before that column, the account ADR-037 §2 derives (the one account of the org
with that provider, and host, live at `checked_at`; none or several, and the row rests on no
account). Other checks the verification cites do not matter. A later revoke or reconnect does not
end such a page. Revoking can end them too, if the person asks:

- **Before the revoke,** the dashboard shows `GET …/public-links`'s `count`, and offers "withdraw
  them as well", **off by default**. With `count` 0 it does not ask.
- **`DELETE /v1/connectors/accounts/{id}?withdraw_public_links=true`** revokes the account and, in
  the same transaction, withdraws each link resting on it at that moment, each as the same
  append-only withdrawal as `POST /v1/actions/{id}/publication` with `"public": false` (its row and
  its event, by this person; the old `public_id` stays `404` forever). Only this org's publications
  are touched (rule 2). An account already revoked stays as it is, and the links resting on it now
  are withdrawn by the same rule.
- **Who and in what order.** The revoke already needs `admin` (ADR-017 §2.2), the role that may
  withdraw a publication, so the query adds no role. The order is §6.3b's, then: the query (any
  value but `true` or `false`, or another query field, is `400 validation_failed`), then the
  account (another org's id is the generic `404`). Any refusal writes nothing, the revoke included.
- **The answer** is the `ConnectorAccount` plus `withdrawn_public_links`, the number withdrawn
  (`0` without the query). Absent or `false`, nothing is withdrawn and the revoke is as today.
- **Every revoke answer carries `withdrawn_public_links`,** with or without the query. The contract
  keeps the field optional so that an answer of an API older than ADR-037 still parses.
- **`GET …/public-links`** needs `admin` (ADR-017 §2.2), the role of the revoke it comes before: an
  admin sees the count, and may then be offered the withdrawal. Below `admin` is
  `403 insufficient_role`.

`ConnectorAccount`: `id`, `provider` (an open string: `stripe`, `shopify` and `notion` among others), `label`,
`host` (the account's host or site as its provider defines it, such as the Shopify shop host or
the Search Console property, at most 2048 characters; `null` for a provider without one),
`created_at`, `revoked_at` (null while live). **No
answer, log line, event or error holds the secret or a part of it, nor its `credential_ref` name.**

`POST` body, closed (an unknown field is `400 validation_failed`): `provider` (`stripe`, `shopify` or
`notion`; `slack` and `gmail` are refused at the debut), `label` (1 to 80 characters, no control
character), `host` (Shopify only: `<shop>.myshopify.com` in lower case, required for Shopify and
refused for the others), `secret` (1 to 4096 characters of visible ASCII: no space, no CR or LF) and
`read_only_confirmed` (a boolean, required: the person's statement that the key cannot write; `false`
is `422 credential_can_write`). A body over 8 KiB is `400 validation_failed` (413 is not used, §1.9).

Problem answers (all but the shape are added to `PROBLEMS` by C1 with the routes):

| Code                   | Status | Retryable | Meaning                                                                                                                                                             |
| ---------------------- | ------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `credential_can_write` | 422    | no        | A secret key, a `write_` scope, or no read-only confirmation. Nothing is stored.                                                                                    |
| `credential_refused`   | 422    | no        | The provider refused the key (a 4xx other than 429) or its answer does not show the read Levyrail needs (Shopify: `read_orders`; Notion: a bot). Nothing is stored. |
| `connector_exists`     | 409    | no        | The org already has a live account of this provider: revoke it first.                                                                                               |
| `provider_unavailable` | 503    | yes       | The check timed out or the provider answered 429 or 5xx. Nothing is stored; try again.                                                                              |
| `rate_limited`         | 429    | yes       | More than ten `POST`s per org per hour, refused ones included (`Retry-After` in seconds).                                                                           |

### 6.6b Connect buttons (ADR-011 §2.5, §2.6; `implemented`)

`POST /v1/connectors/oauth/{provider}/start` (session, CSRF; `notion` or `shopify`, any other
`404`) takes `{ "shop" }` for Shopify only (`^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$`) or no
body, stores the flow for the session's org and user, and answers `200 { "authorize_url" }` (an
`https` address for the dashboard to open). A live account of that provider is
`409 connector_exists` (§6.6a); no sealing key is `503 service_unavailable`.

`GET /v1/connectors/oauth/{provider}/callback` carries no session cookie (it is `SameSite=Strict`
and the provider's redirect is cross-site): the flow, found by `state` and the binding cookie,
names the org, and the database checks that its session is still live in the call that stores the
account. In every case it can, it answers `303` to `/connections?connected=<provider>` or
`/connections?error=<code>`. A grant that can write is refused and nothing is stored.

### 6.6c Public numbers and plan reservations (ADR-022; `planned`)

Both routes take no credential, read no tenant from anything and are the website's
(`x-levyrail-audience: dashboard`): only Levyrail's own page and form call them, so the SDKs and
the MCP server leave them out (unlike `GET /public/receipts/{public_id}`, which a reader of a
receipt calls; exposing the numbers to an SDK later would be an addition). The contract is
`packages/contracts/src/api/public-metrics.ts`. (ADR-022 §6 names this section §6.6b, which the
connect buttons already use.)

`GET /public/metrics` answers `200` with the newest daily snapshot that `public_metrics()` returns
(ADR-022 §2.1, §2.3). Every key is always present:

```json
{
  "as_of": "2027-03-01T00:00:00Z",
  "outcomes_all_time": { "verified": 1840, "failed": 112, "unknown": 9, "not_checked": 431 },
  "outcomes_30d": { "verified": 402, "failed": 21, "unknown": 2, "not_checked": 77 },
  "organizations_with_verified_action": 14,
  "chain_verified_payments": null,
  "signed_receipts": 2210
}
```

| Field                                | Meaning (ADR-022 §2.2)                                                     |
| ------------------------------------ | -------------------------------------------------------------------------- |
| `as_of`                              | the start of the UTC day of the snapshot, `YYYY-MM-DDT00:00:00Z`           |
| `outcomes_all_time`                  | `verified`, `failed`, `unknown`, `not_checked`: plain counts, or `null`    |
| `outcomes_30d`                       | the same four for actions created in the 30 days before `as_of`, or `null` |
| `organizations_with_verified_action` | distinct counted organisations with a `verified` action, or `null`         |
| `chain_verified_payments`            | passed `chain_payment` checks on a mainnet, or `null`                      |
| `signed_receipts`                    | distinct signed (action, version) pairs, or `null`                         |

- "Not measured yet" is `null`, never `0`; `outcomes_30d` and `outcomes_all_time` are `null` as one
  object. Below ten counted organisations **all five** counts are `null`; above it the three
  outcome fields are set, and `chain_verified_payments` and `signed_receipts` can still be `null`
  on their own (no table yet, or fewer than three organisations with a passed mainnet check).
- There is no rate, no percentage, no total and no breakdown, and no other key.
- `Cache-Control: public, max-age=3600` when `as_of` is today (UTC), `public, max-age=60` for an
  older snapshot. Only `GET` is served (any other method is `405`); a query string is not read.
- No snapshot yet, or a failed read: `503 service_unavailable`, with `Retry-After` (a constant
  number of seconds). An old number is never served as
  new: the answer carries its own `as_of`. Rate limit: the per-IP class of the public receipt,
  `429 rate_limited`.

`POST /public/plan-reservations` reserves a place for a paid plan. It is not a payment: nothing is
charged, nothing is promised and no e-mail is sent (ADR-022 §4). The body is `application/json`
and closed, at most 4 KiB; an unknown field, a larger body or another content type is
`400 validation_failed` (413 and 415 are not used):

```json
{
  "email": "someone@example.com",
  "plan": "plan_1",
  "clients": 3,
  "consent": true,
  "consent_text_version": "plan-reservation-v1",
  "human_check": "<Turnstile token>"
}
```

- `email`: the rules of §6.2 (normalised by the server). `plan`: one of `plan_1`, `plan_2`,
  `plan_3`, placeholders until the plan names are approved. `clients`: an integer from 1 to 1000.
  `consent`: `true` only. `consent_text_version`: one id of the closed list
  `CONSENT_TEXT_VERSIONS` in the contract, naming the consent sentence and privacy text the
  submitter was shown. `plan-reservation-v1` is the approved consent sentence and privacy section
  (maintainer decision of 17/12, ADR-022 §7) and the only id in the list; `plan-reservation-v0`,
  the placeholder wording of ADR-022 §4, left the list once the form sent `plan-reservation-v1`
  and is `400 validation_failed`. Ids match `^[a-z0-9][a-z0-9-]{0,62}$`, the format `reserve_plan` checks.
  `human_check`: the Turnstile token, with the rules of `turnstile_token` in §6.2; any string, and
  a failed check is `400 turnstile_failed`.
- There is no free-text field. The server sets `consented_at` from its own clock and stores no IP
  address, user agent or other header. The route takes no credential: a request with an
  `Authorization` header is `400 validation_failed` (the `503` for an unconfigured human check
  comes first).
- `202 {}`, the same for a new and for an address already there. Limits: `429 rate_limited` at
  five per IP per hour and three per address per day. `503 service_unavailable` (with
  `Retry-After`) when the human check is not configured or the daily ceiling of 500 attempts is
  reached. Every attempt that passes the human check counts, so no limit tells whether an address
  was already there.
- `Retry-After` of a `503` is the seconds until the next UTC midnight when the daily ceiling is
  reached, and a constant otherwise.
- The web origin is enforced by CORS only: the answer names the web origin and no other (no
  wildcard). The server refuses nothing by `Origin`, so there is no `403`.
- Every problem answer of both routes is `Cache-Control: no-store`, so no cache keeps an error.

### 6.6d Signed receipts (ADR-018, ADR-018a; `planned`)

Both receipts (`GET /v1/actions/{id}/receipt` and, for an eligible action,
`GET /public/receipts/{public_id}`) gain two fields, served together once the worker signs on
production and absent before that (a client reads an absent `signatures` as "not signed"):

```json
{
  "signatures": [
    {
      "receipt_version": 2,
      "kid": "lr-202612-21fe31df",
      "jws": "eyJhbGciOiJFZERTQSIsImtpZCI6ImxyLTIwMjYxMi0yMWZlMzFkZiIsInR5cCI6ImxldnlyYWlsLXJlY2VpcHQrandzIn0.eyJhY3Rpb25faWQiOiLigKYifQ.c2lnbmF0dXJl",
      "signed_at": "2026-12-16T14:00:01.250Z"
    }
  ],
  "unsigned_reason": null
}
```

- `signatures[]` (the `jws` above is shortened: its payload and signature are stand-ins): only the
  action's own rows, newest `receipt_version` first, then oldest `signed_at` first. Each `jws` is
  a compact JWS (RFC 7515) whose protected header is exactly
  `{"alg":"EdDSA","kid":"<kid>","typ":"levyrail-receipt+jws"}` and whose payload is the JCS bytes
  of `levyrail.signed_receipt.v1`, or `v2` for an undo's receipt, which is v1 plus `undoes`
  (ADR-018 §2, ADR-020 §3.6; both are accepted by the TS and Python verifiers).
  `receipt_version`, `kid` and `signed_at` beside it are not signed: a verifier trusts only the JWS
  and refuses an entry whose labels differ from it. `signed_at` is when Levyrail recorded the
  signature.
- A non-empty `signatures` does not mean that the content shown is signed: an older version may be
  signed while the current content is not yet (or is held). `unsigned_reason` says which: when it
  is set, a verifier compares only the fields no later version can change and, if the older
  signature checks out, answers `older_version_signed`, never "signed" (ADR-018 §4, §6 step 4,
  amended by #1388); otherwise its result stays as it is (`key_revoked`, `payload_mismatch`, …).
- `[]` means not signed, never an error. `unsigned_reason` is about the current content: `null`
  exactly when it equals the newest signed payload (apart from `iss` and `receipt_version`), and
  otherwise the case of ADR-018 §7. With `signatures: []` it is never `null`; beside older
  signatures it is only `not_signed_yet` or `held_for_review`:

  | `unsigned_reason`        | Meaning                                                                                                                                                                                                             |
  | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `sandbox`                | a sandbox action, never signed (private receipt only)                                                                                                                                                               |
  | `test_network`           | `planned` (§4.14a): an x402 payment on a test network, never signed                                                                                                                                                 |
  | `held_for_review`        | held for manual review by Levyrail (over 16 KiB, or the data drifted)                                                                                                                                               |
  | `before_signing_started` | its last change was before the first key's `activated_at`, and none since                                                                                                                                           |
  | `not_signed_yet`         | any other case                                                                                                                                                                                                      |
  | `host_private`           | public receipt only (ADR-037 §4, `planned`): signed, but the signed `target.host` is the owner's own; always with `signatures: []` and no `anchors`, so a verifier answers `unsigned`, never the older-version path |

- **What the public receipt adds.** `signatures[]` and `unsigned_reason` join the allowlist of
  §6.6. A public JWS payload shows more than the generic §6.6 fields: `execution.status` and
  `closed_at`, `verification.status`, `evidence_level`, and every check the latest verification
  cites, with its result and time (failed, unknown and address-less checks included). None of these
  is a tenant id, content or an address. Its other keys are `iss`, `schema`, `action_id`,
  `receipt_version`, `type`, `snapshot.hash` and, under the public-host rule of §6.6,
  `target.host`.
- "Signed by Levyrail" means Levyrail recorded the receipt as shown. It is not `VERIFIED` (rule 6)
  and makes no compliance, tax or legal claim (rule 10).

`GET /.well-known/levyrail-receipt-keys.json` (`implemented`; the `signatures` fields above stay
`planned`) takes no credential and answers `200` with
`Cache-Control: public, max-age=300` (never `no-store`). The body (`ReceiptKeysResponse`) is a
JWKS (RFC 7517) of this deployment's issuer only:

```json
{
  "issuer": "https://api.levyrail.com",
  "keys": [
    {
      "kty": "OKP",
      "crv": "Ed25519",
      "alg": "EdDSA",
      "use": "sig",
      "kid": "lr-202612-21fe31df",
      "x": "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
      "status": "active",
      "created_at": "2026-12-15T10:00:00.000Z",
      "activated_at": "2026-12-16T10:00:00.000Z",
      "retired_at": null,
      "revoked_at": null,
      "untrusted_from": null
    }
  ]
}
```

- `kid` is `lr-<yyyymm>-<8 hex>` (ADR-018a §2.1); `x` is the raw 32-byte key in base64url without
  padding (the example is the test key of RFC 8037 §A.2). There is never a private member (`d`).
  v1 lists Ed25519 keys only (another algorithm is a new ADR).
- This document is not `/.well-known/levyrail-jwks.json`, the older key set of the tax archive.
- When this deployment cannot serve its keys (no receipt issuer is configured, or a key cannot be
  listed as described here), the answer is `503 service_unavailable` (`retryable: true`, with a
  constant `Retry-After` in seconds), never a partial or non-conforming list. A verifier keeps the
  keys it has and tries again later. "Never `no-store`" above is about the `200`: every problem
  answer of this route is `Cache-Control: no-store`, so no cache keeps an error in place of the
  keys.
- `untrusted_from` is set exactly on a revoked key: the earliest time its private key may have been
  in other hands, at or after `created_at` and at or before `revoked_at` (`revoked_at` itself for a
  lost key). It comes from ADR-023 §4.3 (amending ADR-018 §5); an on-chain anchor older than it
  gives `key_revoked_anchored_before`.
- `issuer` is an `https` origin; a development deployment may name `http://localhost` or
  `http://127.0.0.1` (with a port), and a production JWKS never does.
- `status` is `revoked` when `revoked_at` is set, else `retired` when `retired_at` is set, else
  `active`. It is an open set: a verifier treats a status it does not know as `revoked`, and a key
  of any other shape as absent. An `active` key may have an `activated_at` in the future: it is
  listed from `created_at`. Retired and revoked keys stay listed for ever.
- A key of this document counts from its `activated_at` (ADR-018 §6, amended for C13-S1): until then
  a verifier treats it as absent (`unknown_kid`), by the reader's own clock with five minutes
  allowed, never by a time in the payload. A revoked key gives `key_revoked`, also one revoked
  before its time. A saved copy needs no update once the time has passed. A key whose `activated_at`
  is not an RFC 3339 time is absent. A key with no `activated_at` is taken as given; every key
  Levyrail serves names one.
- The verifier libraries never fetch this document on their own and never follow a URL in a JWS
  (ADR-018 §6); they take a saved copy and the issuer the caller expects.

### 6.6e Receipt anchoring (ADR-023; `planned`)

Both receipts (`GET /v1/actions/{id}/receipt` and, for an eligible action,
`GET /public/receipts/{public_id}`) gain `anchors[]`, served only beside `signatures[]` (§6.6d)
once production anchors on mainnet, and absent before that (a client reads an absent `anchors`
as "not anchored"). `GET /public/receipts/{public_id}` serves it now; the private receipt does not yet. Each entry is a `levyrail.receipt_anchor.v1` object (`ReceiptAnchor`):

```json
{
  "anchors": [
    {
      "schema": "levyrail.receipt_anchor.v1",
      "receipt_version": 2,
      "kid": "lr-202612-21fe31df",
      "period": "2026-12-16",
      "tree_size": 16,
      "leaf_index": 5,
      "salt": "<64 lower-case hex>",
      "path": ["<64 lower-case hex>", "<…>", "<…>", "<…>"],
      "root": "<64 lower-case hex>",
      "chains": [
        {
          "chain": "eip155:8453",
          "tx": "0x<64 lower-case hex>",
          "status": "anchored",
          "block": "24681012",
          "block_time": "2026-12-17T00:16:04.000Z"
        },
        {
          "chain": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
          "tx": null,
          "status": "pending",
          "block": null,
          "block_time": null
        }
      ]
    }
  ]
}
```

- **What it is.** One entry per signature that is in a batch: the leaf's place in that day's
  RFC 9162 Merkle tree (`tree_size`, `leaf_index`, `path`, `root`), the leaf's secret `salt`, and
  the record of the batch on each chain. The leaf data is `salt ‖ jws_ascii`, so a holder of the
  receipt recomputes the leaf and the root itself (ADR-023 §2.1, §2.2). Nothing in the entry is
  signed by the receipt key; a verifier trusts the recomputed root and what it reads on chain.
- **Labels and order.** `receipt_version` and `kid` point at the matching entry of
  `signatures[]`; `anchors[]` follows the order of `signatures[]` and names each signature at most
  once. `chains[]` is sorted by `chain`, byte by byte, one entry per chain, and names test networks
  only or mainnets only, never both: a deployment anchors on one kind.
- **Numbers.** `tree_size` is a power of two from 16 to 2^20; `leaf_index` is below it; `path` has
  exactly `log2(tree_size)` hashes. They are the only numbers, all below 2^31.
- **`period`** is the batch's UTC date label (`YYYY-MM-DD`). It is not a time claim: only a
  chain's `block_time` is one.
- **`chain`** is a CAIP-2 id: `eip155:8453` (Base), `eip155:84532` (Base Sepolia, test network),
  `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` (Solana), `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`
  (Solana devnet, test network). A UI names a test network "(test network)".
- **`status`** is `pending`, `anchored` or `unknown` (ADR-023 §4.1 table). `tx`, `block` (a
  decimal string) and `block_time` are set exactly when `status` is `anchored`, which means final
  and confirmed by two independent sources; until then a reader is never shown a transaction.
  `tx` is a Base transaction hash (`0x` and 64 lower-case hex) or a Solana signature (base58).
- `block_time` is RFC 3339 UTC with exactly three fractional digits and `Z` (ADR-018 §2), as
  `2026-12-17T00:16:04.000Z`; no other spelling of the same instant.
- **`[]` means not anchored yet**, never an error: a signature newer than the last batch, or a
  receipt with no signature. Sandbox and test-network actions are never signed, so never anchored.
- **An absent `anchors` says nothing about anchoring.** The receipt serves no signature list, its public
  view may hold no signature (`host_private`, §6.6d), or the record could not be read at that moment; the
  rest of the receipt is served either way.
- **What anchoring claims.** That the signature existed by the block's time, if the reader's own
  check of the chain passes (ADR-023 §4.3). It never turns an invalid signature into a valid one,
  and it says nothing about completeness. "Anchored on-chain" is shown only once production
  anchors on mainnet.

`GET /.well-known/levyrail-anchor-addresses.json` (C2's route) takes no credential and answers
`200` with `Cache-Control: public, max-age=300`. A deployment with no list, or whose list was
refused at start, answers `503 service_unavailable` with `Cache-Control: no-store` and a constant
`Retry-After`: never an empty or trimmed list, which a verifier would read as complete. The body (`AnchorAddressesResponse`)
lists every anchor address this deployment has used:

```json
{
  "issuer": "https://api.levyrail.com",
  "addresses": [
    {
      "chain": "eip155:8453",
      "address": "0x<40 lower-case hex>",
      "from": "2026-12-20T00:00:00.000Z",
      "until": null
    },
    {
      "chain": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      "address": "<base58>",
      "from": "2026-12-20T00:00:00.000Z",
      "until": null
    }
  ]
}
```

- Sorted by `chain`, then by `from`. An address of the chain's family (EVM addresses lower-case).
  Test networks only or mainnets only, never both.
  `until` is `null` for an address in use, and after `from` when set.
- One chain's windows never overlap: each entry ends (`until`) at or before the next one of its
  chain starts, so at most one entry of a chain is open, the last. An entry is never removed: a
  retired address keeps its window, so a receipt anchored from it stays explainable.
- A record from an address counts only in a block whose time is at or after its `from` and, when
  `until` is set, before it. After a key leak the old address gets an `until` and a new one is
  listed with its `from` (ADR-023 §5.4).
- The verifier libraries never fetch this document on their own: `checkAnchorOnChain` takes the
  address and window the caller trusts as required options, as `expectedIssuer` is for keys.

**The day's timestamp (ADR-035 §3.4; `planned`).** Each `anchors[]` entry may carry one more key,
`timestamp`, for its period; it is absent while the timestamp authority is off:

```json
{
  "timestamp": {
    "status": "stamped",
    "gen_time": "2026-12-24T00:16:31.000Z",
    "tsa": "CN=Example TSA 01,O=Example,C=EU",
    "token_sha256": "<64 lower-case hex>"
  }
}
```

- `status` is `pending` (no stored token yet: attempts in progress, `unknown` and `rejected` ones), `stamped`, or
  `failed` (five attempts without a stored token). `gen_time`, `tsa` and `token_sha256` are set
  exactly when it is `stamped`, and `null` otherwise.
- `gen_time` is the token's `genTime` in the spelling of `block_time`. `tsa` is the signer
  certificate's subject as an RFC 4514 string, printable ASCII only (anything else is already
  escaped as `\XX`), at most 256 characters; a page escapes it again before showing it.
- `token_sha256` is the SHA-256 of the token's DER, so a reader can match it to the `.tst` file
  below or to the one in an evidence pack.
- Like the rest of `anchors[]`, it is outside the receipt's signature: Levyrail's statement of what
  its worker checked, not a signed claim. The verifier libraries, given the token, answer only
  `matches_receipt`, `mismatch` or `absent` (ADR-035 §3.4); they never check the token's signature.
  Public text says "dated by <authority>" and uses no other wording for it (ADR-035 §6.2).

**The public roots (ADR-035 §6.1; C2's routes; `planned`).** No credential;
`Cache-Control: public, max-age=300`; rate-limited (`429 rate_limited`). Nothing in them is tenant
data: only what is already public on chain or in a receipt (no leaf, salt or path).

- `GET /public/anchors?before=<YYYY-MM-DD>&limit=<1..100>` answers `{ "periods": [...] }`
  (`PublicAnchorsResponse`): the days strictly before `before` (all days when absent), newest
  first, each once, at most `limit` (25 when absent). A malformed `before` or `limit`, or an
  unknown parameter, is `400 validation_failed`. Each day (`PublicAnchorPeriod`) has `period`,
  `tree_size`, `root`, `chains[]` (as in `anchors[]`) and, unless the authority is off,
  `timestamp`.
- `GET /public/anchors/{period}` answers the same object for one day.
- `GET /public/anchors/{period}.tst` answers the stored token's DER as
  `application/octet-stream` with `Content-Disposition: attachment; filename="<period>.tst"`,
  `404` until the day is stamped. `GET /public/anchors/{period}.root` answers the 32 raw bytes of
  `root` the same way (`<period>.root`), so a person gives a validator the same two files as in a
  pack. Both send `X-Content-Type-Options: nosniff`.
- `{period}` is exactly `YYYY-MM-DD` and the suffix is none, `.tst` or `.root`, picked explicitly:
  a day with no batch and any other path (`2026-12-24.tst.root`, `2026-12-24.json`, a lower or
  longer date) all give the same `404 not_found`.

### 6.6f WooCommerce connect (ADR-011c §2; `planned`)

A WooCommerce store is self-hosted, so it hands Levyrail a read key through its own application
authentication endpoint (`/wc-auth/v1/authorize`, `scope=read`); a pasted key is refused. The
detailed flow is `docs/connectors/woocommerce.md` §5; the contract is
`packages/contracts/src/api/connectors.ts`. An org has one account per store host.

`POST /v1/connectors/woocommerce/start` (session, CSRF, owner or admin) takes
`{ "store": "<URL or host>" }` (1 to 2048 characters; the route normalises it to the host of the
spec §1, at most 200 characters, https, no IP literal, no Levyrail host, no private address). It
checks that `https://<store>/wp-json/` lists `wc/v3`, stores a flow (a single-use state, the org,
the user, the session, the host, 10 minutes), sets the binding cookie of §6.6b and answers
`200 { "authorize_url" }`, the store's authorize page. A store name that is not valid is
`400 validation_failed` (`detail` names `store`); a store without `wc/v3` is
`422 rest_unavailable` (its `detail` says to turn on pretty permalinks); a live account for that
store is `409 connector_exists`; no sealing key is `503 service_unavailable`.

`POST /v1/connectors/woocommerce/callback` is called by the **store's server**, never by a client,
with no session. Its body is closed and at most 4 KiB: `key_id`, `user_id`, `consumer_key`
(`ck_` and 40 hex), `consumer_secret` (`cs_` and 40 hex) and `key_permissions`. The names are
WooCommerce's: `user_id` carries the flow's state that Levyrail put in the authorize URL
(43 characters, base64url), not a user of Levyrail, and no tenant is read from the body (§1.4): the
org, user and host come from the flow the state names. The state is consumed before anything else
happens. `consumer_key` and `consumer_secret` are write-only: they never appear in an answer, a log,
an event or evidence. Only `key_permissions` `read` is kept, and that claim proves nothing. The
answer is `200 {}`, or `400 validation_failed` for every refusal (an unknown, used or expired
state, another shape, another permission), so the store learns nothing more. The key is held
sealed as pending; nothing is an account yet.

`GET /v1/connectors/woocommerce/return` is where the store sends the person's browser. It reads
only `success` and `user_id` and compares the binding cookie with the flow's state first. It then
checks, pinned to the store's host, that the key reads (`GET …/wp-json/wc/v3/products`) and cannot
write (the one refused-write probe of ADR-011c §2 item 5), and only then stores the account
(`provider` `woocommerce`, `host` the store). Every case is a `303` to
`/connections?connected=woocommerce` or `/connections?error=<code>`. The closed list of codes
(`ConnectorConnectError`) is §6.6b's (`oauth_denied`, `oauth_failed`, `provider_unavailable`,
`scope_refused`, `connector_exists`, `credential_refused`, and `insufficient_role` of §6.3b) and
three for this flow: `key_can_write` (the probe shows the key can write: nothing is stored, and the
person deletes the key in WooCommerce), `key_check_failed` (the key check or the probe gave any
other answer) and `rest_unavailable`.

### 6.6g Mailchimp connect (docs/connectors/mailchimp.md §5, D-m1 to D-m4; `planned`)

Mailchimp issues no read-only key (docs/connectors/mailchimp.md §5), so the read-only paste of
§6.6a does not fit it and its body stays as it is. The person pastes a Mailchimp API key, says that
they know it can write, and names the audiences an agent may draft for. Levyrail still only reads
with the key (§4.1b). The contract is `MailchimpConnectRequest` in
`packages/contracts/src/api/connectors.ts`. The route exists only while the switch
`LEVYRAIL_MAILCHIMP_CONNECT` is `on`. It is `off` by default, and while it is off the answer is the
generic `404`. As with `LEVYRAIL_WOOCOMMERCE_CONNECT`, any value other than `off` or `on` stops the
API at start-up.

`POST /v1/connectors/mailchimp/connect` takes a session of an owner or admin of the org and the
CSRF header. A lower role gets `403 insufficient_role` with `required_role` `admin`, an agent key
gets `403 wrong_principal_kind`, and a person's key gets `403 session_required`. The org comes from
the session, never from the body (hard rule 2). There is no `Idempotency-Key`. The checks run in
this order: the credential, CSRF and role first, then the rate limit, then the body, and only then
the account read. A refused request makes no call to Mailchimp.

**Body.** The body is closed: an unknown member, or a body over 8 KiB, is `400 validation_failed`.

- `label`: 1 to 80 characters, with no control character.
- `secret`: the API key, 32 lower-case hexadecimal characters, a hyphen, then the data center,
  which is `us` and one or two digits (`^[0-9a-f]{32}-us[0-9]{1,2}$`).
- `audience_ids`: 1 to 20 distinct audience ids, each `^[0-9a-z]{1,20}$`.
- `writes_acknowledged`: exactly `true`. It is the person's statement that they read the sentence of
  docs/connectors/mailchimp.md §5 guard 5, which the dashboard shows before this call. Any other
  value is `400 validation_failed`.

A body that fails these checks is answered with a code and the field's name only. No answer,
problem, log line, event or evidence holds the key or a part of it, nor its `credential_ref` name.

**The one account read.**

- The data center comes from the key's suffix only. Nothing else in the request names a host, so
  the only host is `https://<data center>.api.mailchimp.com`.
- The route makes one call there: `GET /3.0/?fields=account_id` (Mailchimp's API root), with the
  key as the password of Basic authentication and a fixed user name, `levyrail` (Mailchimp ignores
  the user name). It goes through `packages/bounded-http`, with the host pinned, no redirect
  followed, and a timeout and a size bound.
- That call and its fixed query are the connect-time entry of guard 1's allowlist, and guard 2's
  test covers them.
- Its `account_id` must match `^[0-9a-z]{1,64}$` (the CHECK of migration 0138).
- The answers map to the following, and in every refused case nothing is stored:
  - a `4xx` other than `429` (the key refused, the path not found): `422 credential_refused`;
  - a `2xx` JSON object without such an `account_id`: `422 credential_refused`;
  - a timeout, a network error, a `429`, a `5xx`, a `3xx` (never followed), or an answer that is cut
    off, over the size bound or not JSON: `503 provider_unavailable`.

**Before the switch goes on.** Mailchimp's documents give the key's form, the API root and its
`account_id`, but Levyrail has not yet seen them on a real account (docs/connectors/mailchimp.md
marks its Mailchimp facts "to check"). The route's runbook therefore records one connect with a
real key on a test account before the switch is turned on. If a real key does not match the form,
the pattern is widened; widening is additive (§1.9). The data center keeps the form
`us[0-9]{1,2}`, and nothing in the request may name a host.

**The audiences are not read at connect**, so the route does not check that each id belongs to the
account. D-m4 keeps the connector to one read (no audience list, no pagination). The check would add
nothing that a verdict needs:

- prepare refuses a `list_id` that is not on the account's list;
- the verify read is made with this key, so it can see only this account's campaigns, and a
  campaign of another account is not found;
- the read also compares the campaign's audience with the payload's (docs/connectors/mailchimp.md
  §4).

An id the person mistyped therefore gives no `verified` result. It can never give a false one.

**What is stored.** In one call to `connect_connector_account`, the route stores:

- the account with `provider` `mailchimp`;
- `host` `<data center>.api.mailchimp.com`, which shows the person the data center (D-m2);
- the sealed key;
- the `account_id` as `provider_account_id`;
- the audience ids as `allowed_object_ids`;
- no read scopes (`p_read_scopes` null: Mailchimp keys have none, mailchimp.md §5).

`writes_acknowledged` is not stored: a Mailchimp account can only be made through this route, and
the route refuses any body without it. The answer is `201` with the `ConnectorAccount` of §6.6a. That
object does not include the audience ids or the account id, so a mistyped id shows only at prepare,
as `account_mismatch`.

**One live account.** The org may have one live Mailchimp account (F1 §5). A second connect while
one is live is `409 connector_exists`. The database decides this when it stores the account: two
concurrent or replayed connects leave one live account, and the other is `409`. Revoking is
`DELETE /v1/connectors/accounts/{id}` (§6.6a).

**Limits.** The route shares the bucket of `POST /v1/connectors/accounts` (§6.6a): ten per org per
hour, refused ones included, and over it is `429 rate_limited`. No sealing key is
`503 service_unavailable`. A locked org is `403 account_locked`.

All the codes are already in `PROBLEMS`; this route adds none.

**Tests the route's PR carries** (C4's conditions, which the gate checks):

- two orgs and two sites, with the org taken only from the session;
- a replayed connect and two concurrent connects leave one live account, and the other answer is `409`;
- the key, or any part of it, is absent from every answer, problem, log line and event, including a
  refused one;
- the connect read is in guard 2's allowlist test (method, host, path, fixed query), and a key whose
  suffix is not `us[0-9]{1,2}` makes no call;
- each answer of the mapping above;
- the switch: `off` and unset answer `404`, and another value stops start-up.

### 6.6h The public OpenAPI document (docs/integrations/agent-discovery.md §4.2; `implemented`)

`GET /openapi.json` (C2's route) takes no credential and answers `200` with
`Cache-Control: public, max-age=300`. The body is the **live projection** (§0) of the OpenAPI
document of the deployed commit: the same document as `apps/api/openapi.json`, with

- only the operations whose `x-levyrail-status` is `implemented` and whose `x-levyrail-audience`
  is not `dashboard`;
- no component that no kept operation reaches, and no `oneOf` or `anyOf` branch that points at a
  component marked `x-levyrail-status: internal`;
- the security schemes that a kept operation names.

"Live" therefore means implemented in the document built from the commit that is deployed. The
document is built once when the process starts and is the same for every caller. The route reads
no table and sets no cookie; the per-IP limiter of `GET /public/*` applies (`429 rate_limited`), and a
database login that has not been checked yet, or a limiter that cannot count, answers `503
service_unavailable` with `Retry-After: 5` (the shared start-up check of §6.6, as for every public
route; this route itself reads no table).
The projection is one function (`apps/api/src/openapi-public.ts`), which the generator of
`llms-full.txt` shares, so the two cannot disagree.

### 6.6i The evidence pack (ADR-034 §4; `implemented`)

A ZIP of one receipt's proofs, for a reader who checks them off-line. The routes assemble it from
stored rows and stored signatures only: they sign nothing and call no provider (rule 5).

| Route                                            | Who                                                                                                                                                         |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/actions/{id}/evidence-pack`             | A session, or a key with `receipts:read`, under the receipt's visibility (§1.4); otherwise the generic `404`                                                |
| `GET /v1/verifications/{id}/evidence-pack`       | The same, for a verification receipt (§4.20)                                                                                                                |
| `GET /public/receipts/{public_id}/evidence-pack` | No credential; only for a public action receipt (§6.6), with its public files; anything else is the generic `404`. Rate-limited per IP (`429 rate_limited`) |

- **The answer:** `200 application/zip`, `Content-Disposition: attachment;
filename="levyrail-evidence-<id>.zip"` (`<id>` is the action or verification id; on the public
  route, the `public_id`, never the action id), `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff`. A pack over 25 MiB, as a ZIP or as the sum of the
  listed `size` values of the served list (ADR-034 §4.1), is `413 pack_too_large` and is never built in part.
- **The public pack** carries every confirmation of the receipt, so publishing shows them. A pack
  once downloaded cannot be recalled: withdrawing the publication stops new downloads only.
- **The list:** `snapshot/` files go only to a session of `approver` or above (list `private`).
  Any other private caller gets them listed as withheld (list `private_withheld`); the public pack
  is list `public`. Each list is signed on its own.
- **The form:** `manifest.json` is `EvidencePackManifest` and `manifest.jws` signs
  `EvidencePackPayload`, `levyrail.evidence_pack.v1` (`packages/contracts/src/api/evidence-pack.ts`).
  The files, the meaning codes, the verifier's steps and its results (`EvidencePackResult`) are
  ADR-034 §4.2's; this section does not repeat them.
- **What a pack proves**, and what the EU DSS validator checks in it, is ADR-034 §4.4's.
- **A revoked key:** when a key that signed the receipt or a confirmation is revoked, the pack is served
  as before: its `jwks.json` lists the key as `revoked` with `untrusted_from`, and `summary.pdf` says
  so. If the key of the **stored list** is revoked, that list is not served: the pack is served
  unsigned and a new list is queued.
- **No issuer configured:** `503 service_unavailable` with `Retry-After: 60` and `Cache-Control:
no-store`, but only for a receipt the caller may read: any other id is the generic `404`.
- `pack_too_large` is added to the problem codes with the routes.

### 6.6j Confirmations by agency and client (ADR-034 §3; the client's part is `planned`)

A confirmation is a person's statement that they have seen a receipt and confirm it. Levyrail
records it and signs it with the receipt keys. It is not that person's signature, and it adds no
verification of its own. The contracts are in `packages/contracts/src/api/confirmations.ts`.

- **What can be confirmed:** an action or verification receipt that is `VERIFIED` and signed.
  Confirming anything else is `409 not_confirmable`; a withdrawal never is. At most one
  confirmation per receipt and side is active, in any version.
- **As the agency** (`POST …/confirmations`, `{ "as": "agency" }`): a session whose person has a row
  in the account org and a row of `approver` or above in the receipt's client org, both read at
  each call. It may name the version the person saw, `"receipt_version": 2` (an integer from 1 to
  2147483647; not beside `withdraws`). When that is not the receipt's current version, nothing is
  written and the answer is `409 receipt_version_changed` with `current_receipt_version`: show the
  receipt again and let the person decide; never send the new number by yourself. Without the field
  the current version is confirmed. The order is `not_confirmable`, `already_confirmed`,
  `receipt_version_changed`, `rate_limited`. `{ "withdraws": <id> }` withdraws an agency confirmation; it is a new row,
  never an edit. A second agency confirmation while one is active is `409 already_confirmed`; a
  `withdraws` that names no active agency confirmation is `409 not_withdrawable`. A version the agency
  confirmed ten times, or a client org with 1,000 agency confirmations, in the last 24 hours is `429 rate_limited` with `Retry-After: 86400`; a
  withdrawal is never refused for it. A role below
  `approver` is `403 insufficient_role`, and a person with no row in the account org is
  `403 not_agency_member` (no `required_role`), both before the receipt is read. When the database is busy (a lock or statement timeout, a serialisation failure or a
  deadlock), the answer is the retryable `503 service_unavailable` with `Retry-After: 1`, and
  nothing was written.
- **As the client:** an agency person asks with `POST …/confirmation-requests` and `{}` or no body.
  The client is the receipt's own org and is never named in a request. Levyrail e-mails the client
  org's checked address a single-use link, valid 7 days, with a 128-bit token in the URL fragment.
  At most one open request per receipt (`409 confirmation_request_open`) and 20 per org per hour
  (`429`); with no checked address it is `409 confirmation_email_unchecked`. The token is the 16
  random bytes in base64url without padding; only the SHA-256 of those 22 characters is stored.
- **The request's answer** (`implemented`): `201` with `{ id, receipt_kind, receipt_id, status: "open",
created_at, expires_at }`: no address, no token, no link. The route sends no mail: the request, its
  event and the mail's outbox row commit together and the worker makes the link when it sends it. A
  limit of 20 per org per hour is `429 rate_limited` with `Retry-After: 3600` (the window, since the
  database says only "refused"; it can be late, never early). The per-session limit answers
  `429 rate_limited` too, with its own `Retry-After`. A malformed id and another org's receipt are the generic `404`.
  A busy database is `503 service_unavailable` with `Retry-After: 1`, and nothing was written.
- **The address** (`admin` only, `implemented`): `PUT /v1/client-org/confirmation-email` stores it
  unchecked and e-mails a 6-digit code; `POST …/confirmation-email/check` checks it (30 minutes, 5
  attempts). A wrong, an expired and an exhausted code give the same `409 code_invalid`. A busy
  database is `503 service_unavailable` with `Retry-After: 1` on both, and nothing was written. Both answer
  `200` with `{ email, status }`: the `PUT` `unchecked` (or `checked` when it was the checked
  address already: nothing is sent and nothing changes), the `check` `checked`. The address is
  stored as typed after the sign-in's normalisation (NFC, trimmed, lower case) and must be printable
  ASCII, 3 to 254 characters, with none of `< > ( ) [ ] \ , ; : "` (no display-name or list syntax), else `400 validation_failed`. The code is e-mailed once, after the
  commit, to the address only, naming no agency, org or person; a mail that fails is not sent again,
  and the same `PUT` sends a new code. The person (`not_agency_member`, `insufficient_role`) is
  decided before the body and before any limit counts. The limits are 5 code e-mails per client org
  and 3 per address an hour across all orgs (`429 rate_limited` with `Retry-After`); each `PUT` with a
  valid address counts, one that ends `unchanged` too. The per-address limit counts the whole
  normalised address: addresses that differ by a `+tag` are separate buckets (the per-org limit
  still holds). The code's stored form is the HMAC-SHA-256
  of the org and the code under an HKDF key of the session secret with its own label (ADR-034 §3.2).
- **The link page** sends the token in a `POST` body only. `POST /public/confirmations/view` returns
  its own allowlist: the type, the verdict, each check's `check`, `result` and `checked_at`, the
  signature status and the agency's display name. Never the payload, cost, policy, any id or the
  address. It also gives `client_confirmed_version`: the version of the client's active
  confirmation, or `null`. The lines shown are those of that version when it is set, else of the
  current one, so they are always of a `VERIFIED`, signed version. Opening the link never confirms. `POST /public/confirmations/confirm`
  takes `{ "token" }` only: with an active client confirmation it records its withdrawal, else a
  confirmation of the current version, and consumes the token. Its answer says `withdrawn` and
  carries no id. The view's `client_confirmed_version` decides the button: "Withdraw the
  confirmation" or "Confirm as the client". A foreign, used, expired or voided token, or a receipt with a
  newer version, is the same `404`. Both are rate-limited per IP. A body that is not exactly
  `{ "token" }` with 22 characters of base64url, or is over 1 KiB, is `400 validation_failed`, which says
  nothing about a link. What the two routes answer, and the `429`, is `Cache-Control: no-store`. A confirm that ends in a `5xx` or with
  no answer may have been recorded: it is not sent again, and the page says so.
- **The signed record,** `levyrail.confirmation.v1` (header `typ` `levyrail-confirmation+jws`,
  at most 22036 characters): exactly `iss`, `schema`, `confirmation_id`, `receipt_kind`,
  `receipt_id`, `receipt_version` (an integer; `1` for a verification), `receipt_payload_sha256`,
  `as`, `channel` (`session` for the agency; `email_link` or `agency_registered_email` for the client, both a
  link sent to the address the agency registered, ADR-034 §9), `withdraws` and
  `confirmed_at`. No name, address, user id or org id. The worker signs it; an answer says
  `signature_status: "pending"` until then.
- **The list,** `GET /v1/{actions|verifications}/{id}/confirmations` (any credential with
  `receipts:read`, under the receipt's visibility, else the generic `404`): every row oldest first,
  each with its signatures once signed (one per `kid`; `[]` while pending) and their
  `levyrail.confirmation_anchor.v1` entries (`[]` until
  confirmation leaves are anchored), and each confirmation's state, `active` or `withdrawn`. A
  client withdrawal whose link went to an address checked after the confirmation carries
  `address_changed_since_confirmation: true`, and its words add "The address was changed after the confirmation."
- **The words** are "Confirmed by the agency" and "Confirmed through a link sent to the address the
  agency registered for the client", and for a withdrawal "Withdrawn by the agency" and "Withdrawn
  through a link sent to the address the agency registered for the client", and no more (rule 10). A JWS once handed out cannot be
  recalled: a reader learns of a withdrawal only from the page or a newer pack.
- **Not here yet:** the public receipt's `confirmations` field. A published action receipt gains the
  same list; on a `host_private` receipt (`signatures: []`) each item is `PublicConfirmation`, its
  state only. It comes with the public receipt's contract. The codes below are in the problem
  table (none retryable):

  | Code                           | Status | When                                                                                      |
  | ------------------------------ | ------ | ----------------------------------------------------------------------------------------- |
  | `not_agency_member`            | 403    | a person with a role in the client org but no row in the account org (no `required_role`) |
  | `not_confirmable`              | 409    | confirming, or asking the client, for a receipt that is not `VERIFIED` and signed         |
  | `already_confirmed`            | 409    | an agency confirmation of the receipt is active                                           |
  | `not_withdrawable`             | 409    | `withdraws` names no active agency confirmation of this receipt                           |
  | `receipt_version_changed`      | 409    | `receipt_version` is not the current one; `current_receipt_version` gives it              |
  | `confirmation_email_unchecked` | 409    | the client org has no checked confirmation address                                        |
  | `confirmation_request_open`    | 409    | a request for the receipt is already open                                                 |
  | `code_invalid`                 | 409    | a wrong, an expired or an exhausted address code (one body)                               |

- These follow ADR-034 §3.2 as amended by the signing amendment, which is under review.

### 6.6k Publishing a verification (ADR-032 §3.6a)

Each route's status is its row in §2.

`POST /v1/verifications/{id}/publication` — session only, CSRF, minimum role `admin` (ADR-017
§2.2); an agent key is `403 wrong_principal_kind` and a person's key `403 session_required`. Body `VerificationPublicationRequest`,
`{ "public": true | false }`, closed (an unknown field or a body over 1 KiB is
`400 validation_failed`). `200 VerificationPublicationResponse`,
`{ "verification_id", "public", "public_id", "occurred_at" }`, with `Cache-Control: no-store`;
`public_id` and `occurred_at` have §6.6's forms and meaning. The table of §6.6 holds row for row,
without its sandbox row (a sandbox key makes no verification, §4.20). Another org's verification,
an unknown one and a malformed id are the generic `404`.

**Eligible** (read again at every public read): `done`, verdict `VERIFIED`, not a re-check
(`rechecks_of` is `null`), signed by a key that is not revoked (with every key revoked the page is the `404`, and the same
`public_id` answers again once the verification is signed again), and the org's content not erased;
for `web.page_contains` also: its retention time has not passed (ADR-038 §2.6).
While the org is locked by the operator nothing of it is eligible: its pages are the `404`, and after the unlock the same
`public_id` answers again.
Otherwise `"public": true` is `409 not_publishable`, a signature still `"pending"` included. When the database is busy (a lock or statement timeout, a serialisation failure or a
deadlock), the answer is the retryable `503 service_unavailable` with `Retry-After: 1`, and
nothing was written. A later
re-check does not end a page. Each publication or withdrawal records `verify_only.published` or
`verify_only.unpublished` in the ledger; neither is sent as a webhook. `planned`:
`GET /v1/verifications/{id}` (§4.20) gains `public` and `public_id` (optional in
`VerificationV1`, which `POST` shares and never sends them in), `true` and the id only while
the public read answers that id, else `false` and `null` (agent keys read them too); and a connector revoke's
count and `withdraw_public_links` (§6.6a) include verification pages on that account.

`GET /public/verifications/{public_id}` — no credential, `Cache-Control: no-store`, the per-IP
class of `GET /public/receipts/{public_id}`. Unknown, withdrawn, replaced, no longer eligible or
another tenant's: the **same generic `404`**. The body `PublicVerificationV1` is an allowlist copy:

| Field                                                  | Notes                                                                                                                        |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `schema`                                               | `levyrail.public_verification.v1`                                                                                            |
| `verification_id`, `type`, `provider`, `since`, `tier` | As signed (ADR-032 §3.6)                                                                                                     |
| `verdict`                                              | Always `VERIFIED`                                                                                                            |
| `checks`                                               | `[{ "check", "result", "checked_at" }]` as signed, at least one                                                              |
| `object_sha256`                                        | Plain sha256 of `<provider>:<id>`: it binds the object and does not hide a short id                                          |
| `signature`                                            | `{ "kid", "jws" }`: the newest stored signature whose `kid` is not revoked, checked offline with `verifyVerificationReceipt` |
| `published_at`                                         | The `occurred_at` of the publishing row that stands (never `since`)                                                          |
| `host`                                                 | Only for `web.page_contains`, and **not signed** (below)                                                                     |

For `web.page_contains`, `object_sha256` is the sha256 of `web:<url>` (ADR-038 §2.5), not of
`<provider>:<id>`. `host` (ADR-038 §2.5): the host of the checked address, lower case, an IDN in
its `xn--` form, absent once the address is cleared. The signature covers a hash of the full
address, not the host.

Never: `external`, `expected`, the object's id or URL (a page check's `host` is the one exception), the account, or any tenant, client, user,
agent, key or site id. Not in this version: `anchors` (none while anchoring is off, until January
2027), `confirmations` and a public evidence pack. The JWS shows its whole signed payload
(ADR-032 §3.6a lists what that adds), and the publish dialog says so before the person confirms.

### 6.7 Problem codes of ADR-005

All are added to `PROBLEMS` by C2 before the freeze (open set, §1.9).

| Code                    | Status | Retryable | Meaning                                                                          |
| ----------------------- | ------ | --------- | -------------------------------------------------------------------------------- |
| `turnstile_failed`      | 400    | no        | The human check failed.                                                          |
| `invalid_token`         | 400    | no        | A magic-link token is unknown, expired, used or malformed.                       |
| `invalid_code`          | 400    | no        | A six-digit sign-in code is unknown, expired, used, wrong or voided.             |
| `ambiguous_credentials` | 400    | no        | A session cookie and an `Authorization` header in one request.                   |
| `csrf_failed`           | 403    | no        | `X-CSRF-Token` missing or wrong.                                                 |
| `session_required`      | 403    | no        | A key was used on a session-only route.                                          |
| `account_locked`        | 403    | no        | The org is locked by the operator.                                               |
| `key_limit_reached`     | 409    | no        | The org has the maximum number of live API keys.                                 |
| `not_publishable`       | 409    | no        | The action is not eligible for a public receipt.                                 |
| `quota_exceeded`        | 429    | yes       | The daily quota of actions or of verifications is used; `Retry-After` says when. |
