# ADR-028 — Outbound webhooks

- Status: **Proposed** (wave 2, outbound webhooks)
- Date: 2026-12-16
- Ticket: wave 2 · hard rules 2, 3, 5, 8, 10 and 16
- Follows:
  - ADR-001c §3–§4 and `packages/bounded-http` (address classes, pinned connections, no
    redirect);
  - ADR-011 (sealed secrets, `sealConnectorSecret`);
  - ADR-017 (roles);
  - spec §4.15 (notification settings, for the dashboard's place).
- Changes:
  - the routes of §2.6;
  - the webhook body `levyrail.webhook.v1` (§2.3) and its signature headers (§2.4);
  - two tables, written by C1 (§2.5).
  - No receipt meaning: a webhook is a notification, never evidence (rule 6) and never a receipt.
- Gate: `core`, C4 (it holds a sealed secret and makes an outbound call).
- Owners of the code that follows (§5): C3 (spec, contract, SDK verifier), C1 (tables, outbox,
  worker sender), C2 (routes), C5 (dashboard).

## 1. Context

Customers want their own systems told when something happens to an action: an approval is waiting,
an action ended, a check found a mismatch, the kill switch moved. Polling the API works but is slow
and wasteful.

An outbound webhook makes Levyrail send a request to a URL a customer typed. The test matrix
(`docs/lev-001/test-matrix.md`, wave 2) rates it High: "access to protected destinations or
disclosure in payloads". It lists what must hold:

- destination validation through delivery;
- signature and replay checks;
- tenant secret separation;
- a payload allowlist;
- bounded retries.

## 2. Decision

### 2.1 An endpoint

- An org has at most **5 endpoints**. Each has an `id`, a `url`, a list of `events` (§2.2),
  `enabled`, a signing secret (§2.4), `created_by_user_id`, `created_at`, and a `disabled_reason`
  (`person` or `failing`, else `null`).
- **Who.** A session of a person of the org with role `admin` or `owner` (ADR-017 §2.2) creates,
  changes and deletes endpoints. A `viewer` may read the list and the deliveries. No key, agent or
  person, may manage endpoints in v1. Tenant scope comes from the session, never from the body
  (rule 2).
- **The URL, checked when it is saved:**
  - `https` only, at most 2048 characters;
  - no userinfo and no fragment;
  - the default port or `:443`;
  - a host name with at least two labels. An IP literal is refused.
  - A query is allowed, because many receivers put a token there, and so the URL is treated as a
    secret: it is shown in full only to `admin` and `owner`, and never written to a log.
- **The URL, checked again on every delivery** (§2.6), since a name can move to another address
  between save and send: through `boundedPostJson` of `packages/bounded-http`.
  - Every resolved address must be public: no private, loopback, link-local, reserved or
    metadata address (ADR-001c §4).
  - The connection is pinned to the address that was checked.
  - The certificate is verified.
  - A redirect is never followed: a `3xx` is a refusal.
  - One 10-second deadline covers the whole request.
  - At most 64 KiB of the answer is read; then it is discarded.
  - In development only, the exact hosts of `LEVYRAIL_DEV_PRIVATE_HOSTS` may resolve to loopback
    or private addresses (ADR-001b). Never in staging or production.

### 2.2 Events (an allowlist)

v1 has these event types and no others. A type not on the list is `400 validation_failed` when
an endpoint is saved.

| Type                        | Sent when                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `action.approval_requested` | an action's policy decision is `REQUIRE_APPROVAL`                                                             |
| `action.authorization`      | an action moves to `AUTHORIZED`, `DENIED`, `REJECTED`, `EXPIRED`, `CANCELLED` or `INVALIDATED`                |
| `action.execution`          | an execution reaches `SUCCEEDED`, `FAILED` or `UNKNOWN`                                                       |
| `action.verification`       | verification reaches `VERIFIED`, `FAILED` or `UNKNOWN`                                                        |
| `kill_switch.changed`       | a kill switch of the org or one of its keys turns on or off; a `global` switch is sent to every org it covers |
| `webhook.ping`              | a person presses "send a test" (§2.6)                                                                         |

Each event comes from an event row the ledger already writes. A webhook adds no new state to an
action.

### 2.3 The body: thin, and an allowlist

```jsonc
{
  "schema": "levyrail.webhook.v1",
  "id": "<the delivery id, a UUID: equal to the webhook-id header>",
  "type": "action.execution",
  "occurred_at": "2026-12-16T14:00:10.000Z", // the event's own time
  "data": {
    "action_id": "<UUID>",
    "action_type": "cms.publish_post",
    "state": "SUCCEEDED",
    "receipt_url": "https://api.levyrail.com/v1/actions/<UUID>/receipt",
  },
}
```

- `data` holds **only** these fields, per type:
  - ids: `action_id`, `kill_switch_id`;
  - `action_type`;
  - `state`, an enum of §2.2;
  - `scope` (`org` | `api_key` | `global`), for a kill switch;
  - `receipt_url`, a fixed API path with the action's id.
- It holds no payload, content, title, target host or URL, cost, person's name or address, agent
  name, note or error text. A receiver that needs more reads the API with its own key. That read
  goes through the usual tenant checks.
- The contract defines the body as a strict schema. A test serialises every event type and
  compares its keys with the allowlist, so a field cannot be added by accident.
- The body is at most 4 KiB. Order between events is not guaranteed: a receiver orders by
  `occurred_at` and reads the action when it needs the current state.

### 2.4 Signature and replay

- **Format.** The [Standard Webhooks](https://www.standardwebhooks.com/) format, so receivers can
  use an existing library:
  - headers `webhook-id` (the delivery id), `webhook-timestamp` (Unix seconds at sending) and
    `webhook-signature`: `v1,<base64 HMAC-SHA256(secret, "<id>.<timestamp>.<body>")>`;
  - `Content-Type: application/json`;
  - a `User-Agent` of `Levyrail-Webhooks/1`.
- **The secret is per endpoint and per org:** 32 random bytes, shown once on creation as
  `whsec_<base64>`, never again.
  - It is stored sealed like a connector secret (ADR-011) and opened only in the worker at send.
  - It is never written to a log, an event, a delivery row or a problem body.
  - Two endpoints never share a secret, within an org or across orgs.
- **Rotation.** `POST …/rotate-secret` gives a new secret, shown once. For 24 hours each request
  carries two signatures, the new and the old, space-separated (the format allows that). After
  that only the new.
- **Replay.** The SDKs' verifier (§5) refuses a timestamp more than 5 minutes from the receiver's
  clock, and documents that `webhook-id` is the key to drop a repeated delivery. A retry (§2.5)
  keeps its `webhook-id` and body, with a new timestamp and signature.

### 2.5 Delivery: recorded first, retried only after a known failure (rules 3 and 5)

- **Tables** (C1), both with RLS and a two-tenant test (rule 2):
  - `webhook_endpoints`, the rows of §2.1.
  - `webhook_deliveries`:
    - `id` (the `webhook-id`), `org_id`, `endpoint_id` (same org, checked in the database), the
      event's id and type;
    - `state`: `queued`, `sending`, `delivered`, `retrying`, `failed` or `unknown`;
    - `attempts`, `next_attempt_at`;
    - `last_status` (the HTTP status, or `null`) and `last_error`, a closed code: `blocked_address`,
      `dns`, `connect`, `tls`, `timeout`, `too_large`, `redirect` or `http`.
    - No request or response body is stored: the body is rebuilt from the event.
    - Rows are kept 30 days.
- **Queueing.** The delivery rows of an event are written in the same transaction as the event
  (rule 3), one per enabled endpoint of the **same org** that lists the type. An endpoint of
  another org can never be chosen: the outbox query is scoped by the event's `org_id`, and the
  database checks that the endpoint's org is the delivery's.
- **Sending.** The worker sets the row `sending` and commits **before** the request (rule 5). Then
  one of four outcomes:
  - **`2xx`:** `delivered`.
  - **Refused before the request left** (a blocked address, DNS, connect, TLS) **or answered `408`,
    `429` or `5xx`:** a known failure. It is `retrying` with the next attempt at 1 min, 5 min,
    30 min, 2 h, 6 h and 12 h. After the 7th attempt it is `failed`. A `Retry-After` is honoured up
    to the next step's delay.
  - **Any other `4xx` or a `3xx`:** `failed` at once. The receiver refused it.
  - **The request was sent and no answer came** (a timeout, or a reset after sending): `unknown`.
    It is **never resent automatically**, because the receiver may have acted on it (rule 5). A
    person may resend it (§2.6), with the same `webhook-id`.
- **A failing endpoint stops.** After 50 deliveries in a row that end `failed` or `unknown`, the
  endpoint is disabled with `disabled_reason: failing` and shown so in the dashboard. A person
  turns it back on. An alert of its own (a new notification event) is left to a later spec.
- **One org cannot slow another.** Each org has at most 20 deliveries in flight, and the worker
  takes deliveries fairly across orgs.

### 2.6 Routes

Every route here is for a **session** of a person of the org (CSRF on writes, spec §6.1). A key is
`403 session_required`. The roles are those of §2.1. Status `planned` until the code lands.

- `GET /v1/webhooks/endpoints`: the list, with no secret. The URL is in full for `admin` and
  `owner`; for a `viewer`, the scheme and host only.
- `POST /v1/webhooks/endpoints` `{ url, events }` → `201`, with `secret` (shown this once).
- `PATCH /v1/webhooks/endpoints/{id}` `{ url?, events?, enabled? }`. A new `url` keeps the secret.
- `DELETE /v1/webhooks/endpoints/{id}`: the endpoint and its queued deliveries; delivered rows
  keep their history until they expire.
- `POST /v1/webhooks/endpoints/{id}/rotate-secret` → `200` `{ secret }`.
- `POST /v1/webhooks/endpoints/{id}/test`: queues one `webhook.ping`.
- `GET /v1/webhooks/deliveries?endpoint_id=&state=`: newest first, at most 100 a page.
- `POST /v1/webhooks/deliveries/{id}/resend`: for `failed` or `unknown` only. It queues the same
  delivery id again, recorded with who pressed it. It is the only way an `unknown` is sent again.

Errors:

- another org's or an unknown id: the generic `404 not_found`;
- a URL out of form: `400 validation_failed` with `field: "url"`;
- a sixth endpoint: `409 too_many_endpoints`.

### 2.7 Tests

1. **Destination** (C1 worker, through a test resolver):
   - a name that resolves to a private, loopback, link-local, reserved or metadata address at
     delivery is not sent (`blocked_address`), even though it was public when saved;
   - a mix of a public and a private address is refused;
   - a `3xx` is not followed;
   - the 64 KiB and 10 s bounds hold;
   - in development, only `LEVYRAIL_DEV_PRIVATE_HOSTS` may be private.
2. **Body** (C3, contract):
   - each event type's body has exactly the allowlisted keys;
   - a test seeds payload text, a host, a cost, an agent name and a note with marker strings and
     finds none of them in any body;
   - the body is at most 4 KiB.
3. **Signature** (C3, both SDKs): Standard Webhooks' published test vectors; two signatures during
   a rotation; a timestamp 5 minutes and 1 second old is refused; a changed byte is refused.
4. **Secret** (C1 and C2, two tenants):
   - the secret is returned only by create and rotate;
   - it appears in no log line, event, delivery row or problem body (a marker-string search over
     each);
   - org B's worker run cannot open org A's sealed secret for org B's delivery.
5. **Tenant** (two tenants, two sites, rule 16): an event of org A queues no delivery to org B's
   endpoints; every route answers `404` for the other org's ids.
6. **Delivery** (C1):
   - the row is `sending` and committed before the request;
   - each class of outcome of §2.5 gives its state;
   - `unknown` is never retried by the worker;
   - `resend` keeps the delivery id;
   - the 7th failed attempt is `failed`;
   - 50 failures in a row disable the endpoint;
   - one org's 20 in flight do not hold another's.
7. **Roles** (C2): `viewer` cannot create, change, delete, rotate, test or resend, and sees no
   full URL; the route table of ADR-017 §2.2 lists every new route.

## 3. Consequences

- A customer's system learns of approvals, ends and mismatches within seconds, and checks each
  request with a standard library.
- A thin body means a receiver usually reads the API once more. That is on purpose: the API's
  tenant checks stay the only place data leaves.
- An `unknown` delivery waits for a person. A receiver that needs every event reconciles from the
  API (`GET /v1/actions`, newest first, paged back to the last action it has seen), which the docs
  explain.

## 4. Rejected

- **A full action in the body.** Disclosure to a URL that may be logged, forwarded or wrong.
- **Retrying a delivery whose answer was lost.** Rule 5. At-least-once delivery is common
  elsewhere; here a person decides, and the `webhook-id` lets the receiver drop a repeat.
- **A challenge the endpoint must echo before it is used.** Common receivers (no-code tools) cannot
  echo one, and the harm it guards against is bounded here: an org sends only its own events, to
  at most 5 URLs, at a bounded rate, with no body worth stealing.
- **Our own signature format.** Standard Webhooks has libraries in many languages; a format of our
  own would need one per language.
- **IP literals, other ports, `http`.** Every one widens what a typed URL can reach, for no common
  receiver that needs it.
- **Agent or person keys managing endpoints.** An agent that can point Levyrail's requests at a URL
  of its choosing is the risk this ADR bounds. A later ADR may allow person keys.

## 5. Plan

- **C3, spec PR (docs):** spec §4.19 (routes, body, headers, `planned`) and the OpenAPI entries.
  This ADR's acceptance comes first.
- **C3, contract and SDK PR (`core`):**
  - the body schema;
  - `verifyWebhook(headers, body, secret)` in both SDKs, with tests 2 and 3.
- **C1 (`core`):** the migration (two tables, RLS, the same-org checks), the outbox step in the
  event transactions, and the worker sender with tests 1, 4, 5 and 6.
- **C2 (`core`):** the routes, the sealing at create and rotate, and test 7. It adds the new routes
  to ADR-017's table and its drift test.
- **C5:** the endpoints page and the deliveries list.
