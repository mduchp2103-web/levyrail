# ADR-028 — Outbound webhooks

- Status: **Proposed** (wave 2, outbound webhooks)
- Date: 2026-12-16
- Ticket: wave 2 · hard rules 2, 3, 5, 6, 8, 10 and 16
- Follows:
  - the outbox and endpoints of migration 0012 (`docs/decisions/2026-11-19-ha-tang-vong-2.md` B):
    `webhook_endpoints`, `webhook_endpoint_events`, `outbox_events`, `outbox_deliveries`,
    `packages/db/src/events/outbox.ts`, and Standard Webhooks signing in
    `packages/contracts/src/webhooks.ts`;
  - ADR-001b and ADR-001c §3–§4 and `packages/bounded-http` (address classes, pinned connections,
    no redirect);
  - ADR-017 (roles), spec §6.1 (CSRF) and the delivery rules of ADR-027 §2.3 for comparison.
- Amends: the decision of 19/11/2026 B, "at least once": a delivery whose outcome is unknown is no
  longer sent again by the worker (§2.5). No other decision of that file changes.
- Changes:
  - the routes of §2.6, all new;
  - the event types and the body of §2.2 and §2.3;
  - one migration (§2.5), written by C1: it adds the `unknown` state, closed error codes, the
    claim rules and the reason of a switched-off endpoint. It adds no table.
  - No receipt meaning: a webhook is a notification, never evidence (rule 6) and never a receipt.
- Gate: `core`, C4 (it holds a secret and makes an outbound call to an address a person typed).
- Owners of the code that follows (§6): C3 (spec, contract, SDK verifier), C1 (migration, outbox
  steps, worker sender, the bounded sender), C2 (routes), C8 (the screens).

## 1. Context

Customers want their own systems told when something happens to an action: an approval is waiting,
an action ended, a check found a mismatch, the kill switch moved. Polling the API works but is slow
and wasteful.

An outbound webhook makes Levyrail send a request to a URL a customer typed. The test matrix
(`docs/lev-001/test-matrix.md`, wave 2) rates it High: "access to protected destinations or
disclosure in payloads". It lists what must hold: destination validation through delivery,
signature and replay checks, tenant secret separation, a payload allowlist and bounded retries.

**What exists today** (migration 0012 and `outbox.ts`), and what this ADR changes:

| Exists                                                                                                 | Today's gap                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webhook_endpoints`: https URL, `event_types`, `active`, the secret in the PII vault (`secret_pii_id`) | Only `active` may change (a trigger). No route. No URL check beyond `https://`.                                                                            |
| `outbox_events` (a JSON event, one per id and org) and `outbox_deliveries` (an append-only state log)  | Only `action.verification_mismatch` is enqueued, and nothing sends it: no worker calls `claimDueDeliveries`.                                               |
| `deliver()`: Standard Webhooks headers, `webhook-id` = the event id                                    | It calls `fetch` with no address check, keeps the error text (which can hold the URL), and **resends after a lease runs out**, whatever happened (rule 5). |
| `claim_due_deliveries`                                                                                 | It re-claims a `claimed` row when its lease ends, does not check that the endpoint is still `active`, and has no per-org limit.                            |
| `packages/bounded-http`                                                                                | `boundedPostJson` takes no caller header, so a signature cannot be sent, and a failure does not say whether the request left.                              |

## 2. Decision

### 2.1 An endpoint

- An org has at most **5 active endpoints** and at most **50 endpoint rows** in all (rows are never
  deleted, §2.6). An endpoint is the row of `webhook_endpoints`: `id`, `url`, `event_types`,
  `active`, `created_at`, and the secret in the vault. Who created it and who switched it is in
  `webhook_endpoint_events`, which gains the kind `created` and a nullable `user_id` (§2.5).
- **An endpoint never changes except `active`.** This is what the table already enforces. A person
  who wants another URL, other events or a new secret **creates a new endpoint and switches the old
  one off**. Both send for as long as both are on, with the same `webhook-id` for one event (§2.4),
  so a receiver that drops repeats by id sees no double, and the new secret can be put in place
  before the old endpoint is switched off. There is no rotation endpoint.
- **Who.** A session of a person of the org with role `admin` or `owner` (ADR-017 §2.2) creates,
  switches, tests and resends. A `viewer` and an `approver` may read the list and the deliveries.
  No key, agent or person, may manage endpoints in v1. The org comes from the session, never from
  the body (rule 2).
- **The URL, checked when it is saved** (a refusal is `400 validation_failed`, `field: "url"`):
  - `https` only, at most 2048 characters;
  - no userinfo and no fragment;
  - the default port or `:443`;
  - a host name with at least two labels. An IP literal is refused.
  - A query is allowed, because many receivers put a token there, so **the URL is a secret**: it
    is shown in full only to `admin` and `owner`, and never written to a log, an error, an event
    or a delivery row.
- **The destination, checked again on every delivery** (§2.5), since a name can move to another
  address between save and send. It goes through `packages/bounded-http` (§2.5a):
  - every resolved address must be public: no private, loopback, link-local, reserved or metadata
    address (ADR-001c §4);
  - the connection is pinned to the address that was checked, and the certificate is verified;
  - a redirect is never followed: a `3xx` is a refusal;
  - one 10-second deadline covers the whole request, and at most 64 KiB of the answer is read;
  - in development only, the exact hosts of `LEVYRAIL_DEV_PRIVATE_HOSTS` may resolve to loopback or
    private addresses (ADR-001b), never in staging or production.

### 2.2 Events (an allowlist)

v1 has these event types and no others. An endpoint's `event_types` holds only these; `*` (all)
is refused in the routes, so a new type is never sent to an endpoint that did not ask for it. A type
not on the list is `400 validation_failed`.

| Type                           | Sent when                                                                                                      |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `action.approval_requested`    | an action's policy decision is `REQUIRE_APPROVAL`                                                              |
| `action.authorization`         | an action moves to `AUTHORIZED`, `DENIED`, `REJECTED`, `EXPIRED`, `CANCELLED` or `INVALIDATED`                 |
| `action.execution`             | an execution reaches `SUCCEEDED`, `FAILED` or `UNKNOWN`                                                        |
| `action.verification`          | verification reaches `VERIFIED`, `FAILED` or `UNKNOWN`                                                         |
| `action.verification_mismatch` | the existing event of the f8 spec: a verification `FAILED` on an execution that `SUCCEEDED` (already enqueued) |
| `kill_switch.changed`          | a kill switch of the org or one of its keys turns on or off; a `global` switch is sent to every org it covers  |
| `webhook.ping`                 | a person presses "send a test" (§2.6)                                                                          |

- Each event comes from a row the ledger already writes. A webhook adds no state to an action.
- **The same transaction (rule 3).** The outbox event and its delivery rows are written in the
  transaction that writes the ledger event, so one exists if and only if the other does. C1 chooses
  the mechanism (a trigger on the ledger events, or an explicit call in each writer); the test is
  AC-E2, which covers **every** writer of a transition, so no path is missed.
- **Only when someone listens.** An outbox event is stored only if the org has at least one active
  endpoint that lists its type, so an org with no endpoint stores nothing. An endpoint made later
  never receives earlier events.
- **The event id** is deterministic: the type, a colon and the id of the ledger row that caused it
  (for `approval_requested` the action id; for `kill_switch.changed` the switch row's id; for a
  ping a fresh UUID), for example `execution:<ledger event id>`. It has no `.` and no space (the
  Standard Webhooks id rule). The unique key `(org_id, event id)` of `outbox_events` therefore
  stores one event once, however many times the code runs.

### 2.3 The body: thin, and an allowlist

The body is the stored event as JSON, at most 4 KiB, with these fields and no others:

```jsonc
{
  "schema": "levyrail.webhook.v1",
  "id": "execution:<ledger event id>", // equal to the webhook-id header
  "type": "action.execution",
  "occurred_at": "2026-12-16T14:00:10.000Z", // the ledger event's own time
  "action_id": "<UUID>",
  "action_type": "cms.publish_post",
  "state": "SUCCEEDED",
  "receipt_url": "https://app.levyrail.com/…", // the dashboard address, needs a sign-in
}
```

- **Fields per type**, all of them required for the type and no others:
  - the four `action.*` types: `action_id`, `action_type`, `state` (a value of §2.2), `receipt_url`;
  - `action.verification_mismatch`: `action_id`, `claimed_by` (`report` or `dispatch`),
    `failed_checks` (the closed ids of the checks that failed, never a value or a text) and
    `receipt_url`. Its `recorded_at` is renamed `occurred_at`, and it gains `schema`; nothing sent it
    yet, so no receiver depends on the old name;
  - `kill_switch.changed`: `kill_switch_id`, `scope` (`org`, `api_key` or `global`), `state`
    (`on` or `off`);
  - `webhook.ping`: nothing else.
- `receipt_url` is the **dashboard address** of the receipt, built by the caller from
  `LEVYRAIL_APP_URL` as the mismatch event does today (https, no userinfo, query or fragment). It
  shows nothing without a sign-in.
- It holds no payload, content, title, target host or URL, cost, person's name or address, agent
  name, note or error text. A receiver that needs more reads the API with its own key; that read
  goes through the usual tenant checks. `enqueueEvent` also refuses the personal-data keys it
  already refuses.
- The contract defines each body as a strict schema (C3). A test serialises every type and compares
  its keys with the allowlist (AC-B1), so a field cannot be added by accident.
- Order between events is not guaranteed: a receiver orders by `occurred_at` and reads the action
  when it needs the current state.

### 2.4 Signature and replay

- **Format.** [Standard Webhooks](https://www.standardwebhooks.com/), as `signWebhook` already does:
  `webhook-id` (the event id), `webhook-timestamp` (Unix seconds at sending) and
  `webhook-signature` (`v1,<base64 HMAC-SHA256(secret, "<id>.<timestamp>.<body>")>`);
  `Content-Type: application/json`; `User-Agent: Levyrail-Webhooks/1`. No other header is sent.
- **The secret is per endpoint:** `whsec_` and 32 random bytes in base64, shown once in the
  answer that creates the endpoint, never again.
  - It is stored in the PII vault under the subject `webhook:<endpoint id>`, as today, so account
    erasure removes it with the rest, and it is opened only in the worker at send.
  - It is never written to a log, an event, a delivery row or a problem body.
  - Two endpoints never share a secret, within an org or across orgs.
- **Replay.** The SDK verifiers refuse a timestamp more than 5 minutes from the receiver's clock
  (`verifyWebhook` of the contract does), and the docs say that `webhook-id` is the key to drop a
  repeat. A retry keeps its `webhook-id` and body, with a new timestamp and signature. Two
  endpoints of one org receiving the same event get the same `webhook-id`, with different secrets.

### 2.5 Delivery: recorded first, retried only after a known failure (rules 3 and 5)

The delivery log is `outbox_deliveries`: one append-only row per state, the row with the highest
`seq` of an (event, endpoint) pair is the current one. The migration (C1) changes it as follows:

- **`webhook_endpoint_events`** gains the kinds `created` and `auto_deactivated`, and a nullable
  `user_id` (a user of the same org, checked in the database; null for the system), written by the
  creation and by `set_webhook_endpoint_active`.
- **A new state `unknown`**, and closed error codes in place of free text: `error` is `null` or one
  of `blocked_host`, `blocked_address`, `dns`, `connect`, `tls`, `timeout`, `too_large`, `redirect`,
  `http` and `lease_lost`, by a CHECK. The existing free text, which can hold a URL, is never
  written again.
- **A claim is the record of the attempt.** `claim_due_deliveries` writes the `claimed` row (as it
  does) and **never claims a `claimed` row again**: a `claimed` row whose lease has ended is closed
  as `unknown` with `lease_lost`. The lease no longer means "try again"; it means "the worker did not
  say what happened". This replaces the at-least-once rule of 19/11.
- The claim also: skips a delivery whose endpoint is no longer `active` (closed `failed`, no
  request); takes at most **20 claimed deliveries per org** in flight, so one org's slow receiver
  cannot hold every worker; and orders by due time across orgs.
- **Sending.** After the claim commits, and not before (rule 5), the worker reads the event and the
  secret and calls the bounded sender (§2.5a). One of four outcomes:
  - **`2xx`:** `delivered`.
  - **A known failure.** Either the request never left (a blocked host or address, DNS, connect, TLS)
    or the receiver answered `408`, `429` or `5xx`, which says it did not take the event. The row is
    `retry`, with the retry rules that exist today (first retry after 30 s, then doubling, none that
    would fall more than 24 hours after the event). A `Retry-After` is honoured up to the next step's
    delay. After the last one: `failed`.
  - **Any other `4xx`, or a `3xx`:** `failed` at once. The receiver refused it.
  - **The request left and no answer came** (a timeout, a reset after sending, an answer that is cut
    or too large): `unknown`. **It is never sent again automatically**, because the receiver may have
    acted on it (rule 5). A person may send it again (§2.6), with the same `webhook-id`.
- **A failing endpoint stops.** After 50 deliveries in a row of one endpoint that end `failed` or
  `unknown` (a ping does not count), the endpoint is switched off, as `set_webhook_endpoint_active`
  does for a person, with a `webhook_endpoint_events` row of the new kind `auto_deactivated`. The
  dashboard shows it. A person switches it back on. A notification of its own is left to a later
  spec.
- **A person's resend** appends a `pending` row with the next `seq`, `attempt` 0 and the new column
  `resent_by_user_id` (a user of the same org, checked in the database). It is allowed for the
  current state `unknown` or `failed` only, and it is the only way an `unknown` is sent again.
- **Retention.** The tables are append-only and are not pruned in v1; storing an event only when
  someone listens (§2.2) bounds the growth. A purge by a table-owner function is a later ADR.
  Account erasure removes the org's rows, as today.

### 2.5a The bounded sender

`boundedPostJson` takes no caller header and does not say whether the request left. C1 adds a
function to `packages/bounded-http` (for example `boundedPostWebhook`) with these properties:

- every check of `bounded()` (host and address classes, pinned address, verified certificate, one
  deadline, size cap, no redirect), and the destination host as its only allowed host;
- it sends **only** `Content-Type`, `User-Agent` and the three `webhook-*` headers, by name, and a
  caller cannot add another;
- its result says `request_sent: boolean`: false when the failure came before the first byte was
  written (a refused host or address, DNS, connect, TLS), true after. A failure with
  `request_sent: false` is a known failure; with `true` and no status it is `unknown`;
- it never logs or returns the URL: the failure it gives is one of the closed codes above.

`outbox.ts`'s `sendWebhook` (a plain `fetch`) is removed.

### 2.6 Routes

Every route here is for a **session** of a person of the org. Writes need the CSRF header (spec
§6.1), and so does `GET /v1/webhooks/endpoints`, because it can return a URL that is a secret, as
the other reads that name secrets or tenants do (spec §6.1, §4.15); it joins the web's `CSRF_READ`
list. A key is `403 session_required`. Roles are those of §2.1; every route is added to ADR-017
§2.2 by C2 (the drift test fails closed without it). Status `planned` until the code lands.

- `GET /v1/webhooks/endpoints`: every row of the org, newest first: `id`, `url` (in full for `admin`
  and `owner`; for a `viewer` or an `approver` the scheme and host only), `event_types`, `active`,
  `disabled_reason` (`person`, `failing` or `null`, read from the latest endpoint event) and
  `created_at`. Never a secret.
- `POST /v1/webhooks/endpoints` `{ url, event_types }` → `201` with the endpoint and `secret`, shown
  this once. There is no `Idempotency-Key` (spec §1.6) and the secret is
  stored nowhere in clear: if the answer is lost, the person switches that endpoint off and creates
  another.
- `POST /v1/webhooks/endpoints/{id}/state` `{ active: boolean }` → `200` the endpoint: switches it
  on or off through `set_webhook_endpoint_active`. Switching on an endpoint that fails again is
  allowed. There is no `PATCH` of the URL, events or secret and no `DELETE` (§2.1).
- `POST /v1/webhooks/endpoints/{id}/test`: stores one `webhook.ping` event and queues its delivery
  for **that endpoint only**, whether or not the endpoint lists the type.
- `GET /v1/webhooks/deliveries?endpoint_id=&state=`: the current state of each (event, endpoint)
  pair, newest first, at most 100 a page: `event_id`, `type`, `endpoint_id`, `state` (`pending`,
  `claimed`, `retry`, `delivered`, `failed` or `unknown`), `attempt`, `last_status`, `error` (a
  closed code), `occurred_at` and `next_attempt_at`. No body, no URL, no secret.
- `POST /v1/webhooks/deliveries/{event_id}/resend` `{ endpoint_id }`: §2.5.

Errors:

- another org's or an unknown id: the generic `404 not_found`;
- a URL or event type out of form: `400 validation_failed` with `field`;
- a sixth active endpoint or a 51st row: `409 too_many_endpoints` (`retryable: false`);
- a resend of a delivery that is not `unknown` or `failed`: `409 delivery_not_resendable`;
- a role below `admin` on a write: `403 insufficient_role`.

## 3. Acceptance cases

A test names the case it covers. Every database, worker or route test uses two orgs and two sites
(rules 2 and 16).

### 3.1 Destination (C1, worker, through a test resolver)

- **AC-N1.** A name that resolves to a private, loopback, link-local, reserved or metadata address at
  delivery is not sent (`blocked_address`), though it was public when saved. A mix of a public and a
  private address is refused. Both are a known failure (`request_sent: false`).
- **AC-N2.** A `3xx` is not followed and is `failed`. The 64 KiB and 10 s bounds hold. A redirect
  never leads the secret or the body to another host.
- **AC-N3.** In development only the exact hosts of `LEVYRAIL_DEV_PRIVATE_HOSTS` may be private; in
  staging and production the same host is refused.
- **AC-N4.** The sender emits exactly the headers of §2.4, a caller cannot add one, and no log line,
  error or row holds the URL (a marker string in the query is searched for in each).
- **AC-N5.** `request_sent` is `false` for a refused host or address, DNS, connect and TLS failures,
  and `true` for a reset after the first byte, a timeout after sending and a cut answer.

### 3.2 Events and body (C3 contract; C1 for AC-E)

- **AC-B1.** Each type's body has exactly the allowlisted keys and is at most 4 KiB. A test seeds
  payload text, a host, a cost, an agent name, a note and an e-mail address with marker strings and
  finds none of them in any body.
- **AC-B2.** `receipt_url` is the dashboard address with no userinfo, query or fragment; a value that
  is not refuses the event.
- **AC-B3.** `*` as an event type, an unknown type and an empty list are `400`.
- **AC-E1.** An event of org A queues no delivery to org B's endpoints, and an org with no endpoint
  that lists the type stores no outbox event.
- **AC-E2, every writer.** For each way an action's authorization, execution or verification
  changes, and for each kill-switch change, the ledger event and the outbox event commit together
  or not at all (a table-driven test over the writers; a writer that is not on the table fails the
  test that lists them).
- **AC-E3.** The same ledger row never gives two outbox events; running the writer twice stores one.

### 3.3 Signature and secret (C3 both SDKs; C1 and C2 two tenants)

- **AC-S1.** Standard Webhooks' published vectors verify; two signatures verify during a window where
  two secrets are given; a timestamp 5 minutes and 1 second old is refused; a changed byte is
  refused.
- **AC-S2.** The secret is returned only by the create answer. It appears in no log line, event,
  delivery row, problem body or later read (a marker-string search over each).
- **AC-S3.** Org B's worker run cannot open org A's secret for org B's delivery; a delivery whose
  endpoint belongs to another org than its event is refused by the database.
- **AC-S4.** Two endpoints get two different secrets; one event for two endpoints has one
  `webhook-id` and two signatures.

### 3.4 Delivery (C1)

- **AC-D1.** The `claimed` row is committed before the request (a receiver double checks the row's
  state when it is called).
- **AC-D2.** Each outcome of §2.5 gives its state: `2xx` `delivered`; blocked address, DNS, connect,
  TLS, `408`, `429`, `5xx` `retry`; other `4xx` and `3xx` `failed`; timeout and reset after sending
  `unknown`.
- **AC-D3.** A `claimed` row whose lease has ended becomes `unknown` with `lease_lost` and is never
  claimed again; two workers never send one delivery; a crash after the request leaves one call at
  the receiver double, not two.
- **AC-D4.** A resend appends one row with the next `seq`, keeps the `webhook-id`, records the user,
  and is refused (`409`) unless the state is `unknown` or `failed`; a user of another org cannot be
  written as the author.
- **AC-D5.** The last retry gives `failed`; a retry is never due more than 24 hours after its event.
- **AC-D6.** Fifty deliveries in a row ending `failed` or `unknown` switch the endpoint off with an
  `auto_deactivated` event; a ping does not count; a person can switch it on again.
- **AC-D7.** A delivery whose endpoint was switched off after queueing is closed `failed` with no
  request.
- **AC-D8.** One org with 20 claimed deliveries cannot take a 21st, and another org's delivery is
  still claimed in the same run.
- **AC-D9.** The free-text `error` of the old rows is never written again; the CHECK refuses a
  value outside the closed list.

### 3.5 Routes and roles (C2)

- **AC-R1.** A `viewer` and an `approver` cannot create, switch, test or resend (`403
insufficient_role`), and see only the scheme and host of a URL. `admin` and `owner` see it in
  full. A key is `403 session_required`. Without the CSRF header, every route is `403 csrf_failed`
  and nothing is read or written.
- **AC-R2.** Another org's id on every route is the generic `404`, and the answer is the same as for
  an id that does not exist.
- **AC-R3.** The sixth active endpoint and the 51st row are `409 too_many_endpoints`; switching one
  off lets another be created; a switched-off endpoint stays in the list.
- **AC-R4.** A URL out of form (http, userinfo, fragment, a port other than 443, one label, an IP
  literal, 2049 characters) is `400` with `field: "url"` and nothing is stored.
- **AC-R5.** No route changes a URL, events or secret, and none deletes a row.
- **AC-R6.** ADR-017 §2.2 lists every route, and its drift test passes.

### 3.6 The screens (C8)

- **AC-U1, the list.** Each endpoint shows its host, its events, "on" or "off" and, when off, why
  (`person` or "stopped after repeated failures"). A `viewer` sees no query part of a URL.
- **AC-U2, create.** The form takes a URL and event types from the list of §2.2 (never "all"). The
  secret is shown once, with a copy control and the line "You will not see it again. To change it,
  add a new endpoint and switch this one off." Leaving the page without copying asks first.
- **AC-U3, replace.** "Replace" is a flow of create then switch off, in that order, and says that
  both send until the old one is off.
- **AC-U4, deliveries.** The list shows state and closed error, with the word "unknown" explained as
  "we sent it and did not hear back; we will not send it again by ourselves". `failed` and
  `unknown` offer "Send again". After a press the screen reads the delivery again and never presses
  twice.
- **AC-U5, test.** "Send a test" shows the resulting delivery state, and does not say that the
  receiver processed it.
- **AC-U6, no claim.** No text calls a webhook "secure", "guaranteed" or "real time"; the page says
  deliveries can arrive late, twice or not at all, and that the receiver should drop repeats by
  `webhook-id`.

## 4. Rejected

- **Two new tables.** The tables for endpoints, events and deliveries exist. A second set would
  duplicate the vault secret, the same-org checks and the erasure paths.
- **A full action in the body.** Disclosure to a URL that may be logged, forwarded or wrong.
- **Sending an `unknown` delivery again by the worker.** Rule 5. At-least-once delivery is common
  elsewhere; here a person decides, and the `webhook-id` lets the receiver drop a repeat. The same
  receiver may get a repeat after a known failure (`5xx`, `429`): the receiver said it did not take
  the event, and the id is the same.
- **In-place change and rotation of an endpoint.** The table is append-only except `active` by
  design; replacing an endpoint gives the same overlap with no new mechanism.
- **A challenge the endpoint must echo before use.** Common receivers (no-code tools) cannot echo
  one, and the harm it guards against is bounded here: an org sends only its own events, to at most
  5 URLs, at a bounded rate, with no body worth stealing.
- **Our own signature format.** Standard Webhooks has libraries in many languages, and
  `packages/contracts` already signs and verifies it.
- **IP literals, other ports, `http`.** Every one widens what a typed URL can reach, for no common
  receiver that needs it.
- **Agent or person keys managing endpoints.** An agent that can point Levyrail's requests at a URL
  of its choosing is the risk this ADR bounds. A later ADR may allow person keys.
- **The wildcard `*` for event types.** A type added later would flow to endpoints that never chose
  it. The table's `*` stays for existing code and is refused by the routes.
- **A dashboard route that shows the body of a delivery.** The body is rebuilt from the event, and a
  second place that shows it is a second place to protect.

## 5. Consequences

- A customer's system learns of approvals, ends and mismatches within seconds, and checks each
  request with a standard library.
- A thin body means a receiver usually reads the API once more. That is on purpose: the API's tenant
  checks stay the only place data leaves.
- An `unknown` delivery waits for a person. A receiver that needs every event reconciles from the
  API (`GET /v1/actions`, newest first, paged back to the last action it has seen), which the docs
  explain.
- One migration changes a core table and a claim function that no worker uses yet, so no live
  behaviour changes before the worker is wired.
- Tables only grow in v1. The volume is bounded by events stored only for subscribed types, and by
  five active endpoints per org.

## 6. Plan

Written in this order, as layers (working agreement §4a), each a PR that stands alone:

1. **C3, spec PR (docs):** spec §4.19 (the routes, the bodies, the headers, `planned`), the new
   problem codes, and the OpenAPI entries. This ADR's acceptance comes first.
2. **C3, contract and SDK PR (`core`):** the body schemas, the event-id rule, and `verifyWebhook` in
   both SDKs with AC-B1, B2 and S1.
3. **C1, migration and functions (`core`):** §2.5's changes to `outbox_deliveries`, the claim,
   `webhook_endpoint_events` kinds, `resent_by_user_id`, the per-org cap, with AC-D3, D4, D7 to D9
   and AC-S3. C4 gates it.
4. **C1, the bounded sender (`core`):** §2.5a, with AC-N1 to N5.
5. **C1, the worker and the outbox steps (`core`):** the delivery loop, the endpoint stop, the
   events of §2.2 in the ledger transactions, with AC-D1, D2, D5, D6, AC-E1 to E3 and AC-S2, S4.
6. **C2, the routes (`core`):** §2.6, the vault secret, the ADR-017 §2.2 rows, the `CSRF_READ` entry,
   with AC-R1 to R6.
7. **C8:** the screens of §3.6 once the routes are on `main`. The endpoints page is last in the cut
   order of the launch scope: if the launch is short, steps 1 and 2 may land and the rest wait,
   because the outbox sends nothing until step 5.
