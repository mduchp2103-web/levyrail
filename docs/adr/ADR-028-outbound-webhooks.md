# ADR-028 — Outbound webhooks

- Status: **Accepted** on 18/12/2026, as written (levyrail-ops #4, 7835787166). Wave 2, outbound
  webhooks.
  - Erratum, no change of meaning (18/12): the worker's setting is `LEVYRAIL_APP_ORIGIN`, the name
    the code and `render.yaml` use, not `LEVYRAIL_APP_URL`.
  - The sections marked "amended 18/12" (a sandbox action stores no event; kill switch events written
    by the worker, with `kill_switch_events_progress` and `store_kill_switch_events`; AC-E2 narrowed;
    AC-E5; plan steps 3 and 5) are **Accepted** on 18/12/2026 (levyrail-ops #4, 7843229459; the
    proposal is 7838358915). They were written after the first acceptance above. AC-E2 and plan steps
    3 and 5 carry no marker in the body; they are accepted as changed by the amendment. The sandbox
    rule is already built in the ledger events (#1738); ADR-014 §2.5 implies it but does not state it.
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
    claim rules and the reason of a switched-off endpoint. It adds one table,
    `kill_switch_events_progress` (§2.2, amended 18/12, accepted; switch and org ids, no other tenant data; RLS with no policy), and the function
    `store_kill_switch_events`.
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
- **The URL, checked when it is saved** (a refusal is `400 validation_failed` with `errors: [{ path: "$.url", message }]`, as every body check of the API; no problem has a `field` member):
  - the checks run on the **parsed** URL (WHATWG), not on the raw text, and the stored `url` is the
    serialised `href`: `https://127.1/` and `https://0x7f.1/` parse to an IP and are refused;
  - `https` only, at most 2048 characters;
  - no userinfo and no fragment;
  - the default port or `:443`;
  - a host name with at least two labels, never an IP literal, and none of the special-use names
    `.localhost`, `.local`, `.internal`, `.arpa`, `.invalid`, `.test` and `.example`. In development,
    the exact hosts of `LEVYRAIL_DEV_PRIVATE_HOSTS` are exempt from this line and from the two-label
    rule, so the local tests keep their hosts.
  - A query is allowed, because many receivers put a token there, so **the URL is a secret**: it
    is shown in full only to `admin` and `owner`, and never written to a log, an error, an event
    or a delivery row.
- **The destination, checked again on every delivery** (§2.5), since a name can move to another
  address between save and send. The sender refuses a port other than 443 and an IP-literal host
  again, and goes through `packages/bounded-http` (§2.5a):
  - every resolved address must be public: no private, loopback, link-local, reserved or metadata
    address (ADR-001c §4);
  - the connection is pinned to the address that was checked, and the certificate is verified;
  - a redirect is never followed: a `3xx` is a refusal;
  - one 10-second deadline covers the whole request, and at most 64 KiB of the answer is read;
  - in development only, the exact hosts of `LEVYRAIL_DEV_PRIVATE_HOSTS` may resolve to loopback or
    private addresses (ADR-001b), never in staging or production.

### 2.2 Events (an allowlist)

v1 has these event types and no others. An endpoint's `event_types` holds only these; `*` (all)
is refused in the routes, and C1 removes the `*` match from `enqueueEvent` and adds a CHECK on
`event_types` for new rows (`NOT VALID`, so a row of the old shape stays readable), so a new type is
never sent to an endpoint that did not ask for it. A type not on the list, and `webhook.ping` (it is
never subscribed, §2.6), is `400 validation_failed`.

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
  AC-E2, which covers **every** writer of a transition, so no path is missed. The stored event holds
  ids and states only (§2.3), so a trigger can write it. The one exception is `kill_switch.changed`,
  which the worker writes from the switch row (below, amended 18/12, accepted).
- **Only when someone listens.** An outbox event is stored only if the org has at least one active
  endpoint that lists its type, so an org with no endpoint stores nothing. An endpoint made later
  never receives earlier events.
- **A sandbox action stores no event** (amended 18/12, accepted; ADR-014: nothing outside the account hears of
  a test, and the body has no field that says it is one). This holds for the four action types and
  for `action.verification_mismatch`.
- **Kill switch events are written by the worker, from the row, not by the setter** (amended 18/12,
  accepted).
  A trigger in the setter would write the outbox rows while the setter holds the switch's gate and
  hold rows; the erasure guard of an outbox insert then takes the org's erasure rows after them, the
  reverse of the order of ADR-010 §2.8 (a deadlock with `erase_account`), and a global switch would
  hold the global gate for as long as one event per covered org takes to write (measured: seconds
  for a thousand orgs, a failure for ten thousand). The switch must stay fast (ADR-008 §2.5). So:
  - The row of `kill_switches` is the record and commits with the change, as today. The migration
    marks every existing row complete, so no old switch is sent to an endpoint made later.
  - A named `SECURITY DEFINER` function `store_kill_switch_events(limit)`, executable by the worker
    role only, is **one transaction per call**: it takes the oldest row without a completion mark,
    writes the events of at most `limit` orgs (`limit` is at most 100; the function refuses a larger
    value instead of clamping it),
    advances that row's progress in the **same transaction**, and returns whether it found a change to
    work on. `false` means "nothing claimable now", not "nothing will ever be left" (a change another
    worker is claiming, or one whose progress row a concurrent call is creating, can show up on the
    next call). The worker calls it again until it returns `false`, at most 50 calls per pass (the
    next poll goes on from the stored cursor), and again on every poll. A function cannot commit part-way, so each call is
    its own short transaction.
  - The progress row (last org written; the completion mark after the last batch) lives in
    `kill_switch_events_progress` (switch id, last org, done). It holds org ids, so RLS is enabled
    with no policy and `REVOKE ALL` from the runtime roles: access is only through the
    `SECURITY DEFINER` function, and a test shows the runtime roles read no row. The function takes
    it `FOR UPDATE SKIP LOCKED` (created under its unique key on first use), so two workers never
    write the same row's batch.
  - A switch of one org or key covers that org; a `global` switch covers every org whose `created_at`
    is not after the row's `occurred_at`, taken in ascending `org_id`. An org listens if it has an
    endpoint that is active now, lists the type and was created at or before the row's
    `occurred_at` (an endpoint made later never receives an earlier event). Each listening org gets
    one event and its deliveries, in its own rows; an erased org has no active endpoint and stores
    nothing. The event is `INSERT … ON CONFLICT (org_id, id) DO NOTHING`, and delivery rows are
    written only for an event this call inserted, so a repeat stores nothing. An endpoint whose
    transaction began at or before the change's `occurred_at` but committed after the call that
    covered its org (or after the change was marked complete) gets no event (it was made
    concurrently with the change); that is not a lost event. The event's `occurred_at`
    keeps microseconds, so an `off` and an `on` within one millisecond stay distinct (see
    `unlock_account` below); a receiver parses `occurred_at` as a time and does not compare it as a
    string, because the other types carry milliseconds.
  - Lock order: each org's erasure pass comes first (ADR-010 §2.8), orgs in ascending `org_id`, and
    the function takes no `kill_switch_locks` row (neither gate nor hold), so it never holds a
    kill-switch row before an erasure row.
  - `occurred_at` of the event is the `occurred_at` of the `kill_switches` row (the database clock at
    its insert), not the time the worker wrote it. `unlock_account`, which restores a switch with an
    `off` row and an `on` row, writes them with distinct, ordered times.
  - The key switch of a **sandbox** key sends no event (ADR-014: nothing outside the account hears
    of a test); the other scopes do.
  - Storing starts at the next worker poll, after any older change that is still being written, and
    runs in batches of at most 100 orgs, at most 50 batches per poll, until done; the stop of dispatch is not delayed (it is the setter's own effect). This is rule 3 met by the row: the unmarked row is
    the job, committed with the change, and no event is lost. The event id carries the org id
    (§2.2's table), so a receiver that serves two orgs, an agency's endpoints for example, gets two
    distinct `webhook-id`s for one global switch and a repeat-dropping receiver keeps both. The org
    id goes only to that org's own endpoints, so it discloses nothing.
- **The event id** is deterministic, one prefix per type, then a colon and the id of the row that
  caused it. The prefix has no `.` and the id no space (the Standard Webhooks id rule, which
  `signWebhook` enforces):

  | Type                           | Event id                                      |
  | ------------------------------ | --------------------------------------------- |
  | `action.approval_requested`    | `approval:<action id>`                        |
  | `action.authorization`         | `authorization:<id of the action event>`      |
  | `action.execution`             | `execution:<id of the action event>`          |
  | `action.verification`          | `verification:<id of the action event>`       |
  | `action.verification_mismatch` | `mismatch:<action id>` (unchanged)            |
  | `kill_switch.changed`          | `kill_switch:<id of the switch row>:<org id>` |
  | `webhook.ping`                 | `ping:<a fresh UUID>`                         |

  The unique key `(org_id, event id)` of `outbox_events` therefore stores one event once, however
  many times the code runs. For any type, **two events of different orgs never share a `webhook-id`
  that one receiver could see**: the ids of the other types hold an id that belongs to one org's
  rows, and the global switch holds the org id.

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
  "receipt_url": "https://app.levyrail.com/…", // added by the worker at send, needs a sign-in
}
```

- **Fields per type**, all of them required for the type and no others:
  - the four `action.*` types: `action_id`, `action_type`, `state` (a value of §2.2, and `PENDING`
    for `action.approval_requested`), `receipt_url`;
  - `action.verification_mismatch`: `action_id`, `claimed_by` (`report` or `dispatch`),
    `failed_checks` (the closed ids of the checks that failed, never a value or a text) and
    `receipt_url`. Its `recorded_at` is renamed `occurred_at`, and it gains `schema`; nothing sent it
    yet, so no receiver depends on the old name;
  - `kill_switch.changed`: `kill_switch_id`, `scope` (`org`, `api_key` or `global`), `state`
    (`on` or `off`);
  - `webhook.ping`: nothing else.
- `receipt_url` is the **dashboard address** of the receipt. It is **not stored** in the event: the
  worker builds it at send from `LEVYRAIL_APP_ORIGIN` (erratum 18/12: the name the code and
  `render.yaml` use; the worker's own setting, `https://host`) and the action id (https, no
  userinfo, query or fragment; `http://localhost` only in development, as `assertReceiptUrl` allows
  today). It shows nothing without a sign-in. The mismatch event stops storing its own copy (a change in
  `mismatch.ts`, with the rename above).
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
  `Content-Type: application/json`; `User-Agent: Levyrail-Webhooks/1`. No other application header
  is sent: only `Accept` (set by the sender) and the transport headers `Host`, `Content-Length` and
  `Connection`.
- **The secret is per endpoint:** `whsec_` and 32 random bytes in base64, shown once in the
  answer that creates the endpoint, never again.
  - It is stored in the PII vault under the subject `webhook:<endpoint id>`, as today, so account
    erasure shreds it with the rest, and it is opened only in the worker at send.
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
  `user_id` (a user of the same org, checked in the database; null for the system). The app role can
  only read this table, so two `SECURITY DEFINER` functions write it (§2.1's caps need them too):
  - `create_webhook_endpoint(...)` takes a lock on the org, checks 5 active endpoints and 50 rows,
    stores the endpoint, its vault secret and its `created` event in one transaction;
  - `set_webhook_endpoint_active` gains the user, takes the same lock, and refuses to switch on a
    sixth active endpoint.
- **A new state `unknown`**, and closed error codes in place of free text. `error` is `null` or one
  of `blocked_host`, `blocked_address`, `dns`, `connect`, `tls`, `timeout`, `too_large`, `redirect`,
  `http`, `lease_lost`, `endpoint_inactive` and `erased`, by a CHECK. `erased` is the tombstone that
  account erasure writes (`erasure_columns` registers `outbox_deliveries.error`, migration 0067), so
  erasure keeps working. The CHECK is added `NOT VALID`: rows written before it keep their text,
  and the code never writes free text again.
- **A claim is the record of the attempt.** `claim_due_deliveries` writes the `claimed` row (as it
  does) and **never claims a `claimed` row again**: a `claimed` row whose lease has ended is closed
  as `unknown` with `lease_lost`. The lease no longer means "try again"; it means "the worker did not
  say what happened". This replaces the at-least-once rule of 19/11.
  - **The lease is fixed in the claim function at 120 seconds**, never passed by the caller (today's
    `claimDueDeliveries` takes it as an argument, and that argument goes). It must stay well above
    the sender's 10-second deadline plus the event and vault reads, because a lease that is shorter
    than one delivery turns normal deliveries into `unknown`, which nothing resends.
  - **The first commit wins.** The closing row and the worker's own result are both written at the
    next `seq`. If the worker returns after the lease, its insert hits the unique key
    `(event, endpoint, seq)`; the worker reads that as "already closed" and drops its outcome, with
    no crash and no retry.
  - If the worker fails before it calls the sender (the vault or the read fails), it closes the row
    as `retry` with `request_sent: false`, not as `lease_lost`.
- The claim also:
  - skips a delivery whose endpoint is no longer `active`, closing it `failed` with
    `endpoint_inactive` and no request; the worker checks the endpoint again before it sends;
  - takes at most **20 claimed deliveries per org** in flight, counted under a lock on the org, so
    two concurrent claims cannot both pass at 19. The filter is in the scan's `WHERE`, **before**
    `LIMIT`, so one org's backlog cannot fill the whole page and starve the others;
  - orders round robin across orgs: each org's first due delivery, then each one's second, and so
    on; among the orgs, the one served least recently first; due time inside one org (amended
    28/12, R7-4: in due order alone, one org's earlier backlog filled every batch; needs maintainer
    approval).
- **Sending.** After the claim commits, and not before (rule 5), the worker reads the event and the
  secret and calls the bounded sender (§2.5a). **Once a status line has arrived, the status alone
  decides**; the body is read up to 64 KiB and dropped, so a `2xx` with a large or cut body is still
  `delivered`. One of four outcomes:
  - **`2xx`:** `delivered`.
  - **A known failure.** The request never left (a blocked host or address, DNS, connect, TLS; that
    is `request_sent: false`), or the receiver answered `408` or `429`, or `503` with a
    `Retry-After`. The row is `retry`, with the retry rules that exist today (first retry after
    30 s, then doubling, none that would fall more than 24 hours after the event). A `Retry-After`
    longer than the next step's delay is **not** honoured beyond it: the next step's delay is used,
    so a receiver cannot push a retry past the 24-hour bound. After the last one: `failed`.
  - **Any other `4xx`, or a `3xx`:** `failed` at once. The receiver refused it.
  - **Anything else after the request left** (a timeout after sending, a reset, no status line, any
    other `5xx`, `500`, `502` and `504` included, since the receiver may have acted before it
    failed): `unknown`. **It is never sent again automatically** (rule 5, and the classification of
    `docs/debut/f2-chat-approval-spec.md`, where `5xx` is `unknown`). A person may send it again
    (§2.6), with the same `webhook-id`.
- **A failing endpoint stops.** After 50 deliveries in a row of one endpoint that end `failed` or
  `unknown`, counted from the endpoint's latest `created` or `activated` event, the endpoint is
  switched off with a `webhook_endpoint_events` row of the kind `auto_deactivated`. A ping does not
  count, and neither does a delivery closed `endpoint_inactive`. After a person switches it back
  on, the count starts at zero: one failure does not switch it off again. The dashboard shows it. A
  notification of its own is left to a later spec. The database function that does it is called by the
  worker role only, after each `failed` or `unknown` closing that the sender (`deliver`) writes (when
  `deliver` closes `endpoint_inactive` the check runs and does nothing: the endpoint is already
  off). The closings that the claim function writes itself, `lease_lost` and `endpoint_inactive`, do
  not trigger the check. A `lease_lost` still counts in the 50, because what happened at the receiver
  is unknown; it does not trigger the check because the worker failed, not the receiver, so a
  switch-off that it would complete waits for the next `failed` or `unknown` closing that the sender
  writes. An `endpoint_inactive` closing does not count. The function compares the stamps of the
  rows (the sender's clock, or the database clock for the claim's own closings) with the database
  clock of the switch-on: a sender clock that runs a few seconds ahead can count a failure that
  finished just before it. That edge is accepted.
- **A person's resend** appends a `pending` row with the next `seq`, `attempt` 0 and the new column
  `resent_by_user_id` (a user of the same org, checked in the database). It is allowed only for a
  pair that has a delivery row, and only when its current state is `unknown` or `failed`; two
  concurrent resends of one pair give one row and one `409`. It is the only way an `unknown` is
  sent again.
- **Retention and erasure.** The tables are append-only and are not pruned in v1; storing an event
  only when someone listens (§2.2) bounds the growth. A purge by a table-owner function is a later
  ADR. Account erasure keeps the rows and tombstones them: `outbox_events.event` becomes
  `{erased, id, type}`, `outbox_deliveries.error` becomes `erased`, the URL becomes
  `https://erased.invalid/<id>`, the endpoint is switched off and its vault secret is shredded
  (migrations 0067 and 0068). A delivery still pending at erasure closes `endpoint_inactive` and
  never sends the tombstone as a body.

### 2.5a The bounded sender

`boundedPostJson` takes no caller header and does not say whether the request left. C1 adds a
function to `packages/bounded-http` (for example `boundedPostWebhook`) with these properties:

- every check of `bounded()` (host and address classes, pinned address, verified certificate, one
  deadline, size cap, no redirect), the destination host as its only allowed host, and a refusal of
  a port other than 443 and of an IP-literal host;
- it sends **only** `Content-Type`, `User-Agent`, `Accept` and the three `webhook-*` headers, by
  name, and a caller cannot add another; Node adds `Host`, `Content-Length` and `Connection`;
- its result says `request_sent: boolean`: **true once the TLS handshake has completed** (Node
  writes the request at once, so no later point can be observed), false before. A failure with
  `request_sent: false` is a known failure; with `true` and no status line it is `unknown`. A DNS-phase
  timeout is `timeout` with `request_sent: false`;
- its result carries **no URL**, final or otherwise (today's `Trace` does), and it logs none: the
  failure it gives is one of the closed codes of §2.5.

`outbox.ts`'s `sendWebhook` (a plain `fetch`) is removed.

### 2.6 Routes

Every route here is for a **session** of a person of the org. Writes need the CSRF header (spec
§6.1), and so does `GET /v1/webhooks/endpoints`, because it can return a URL that is a secret, as
the other reads that name secrets or tenants do (spec §6.1, §4.15); it joins the web's `CSRF_READ`
list and the explicit list in spec §6.1. An agent key is `403 wrong_principal_kind` and a person
key `403 session_required`, as for the other session routes. Roles are those of §2.1; every route
is added to ADR-017 §2.2 by C2 (the drift test fails closed without it). Status `implemented`: the six
routes are served (C2, #1604 and #1625).

- `GET /v1/webhooks/endpoints`: every row of the org, newest first: `id`, `url` (in full for `admin`
  and `owner`; for a `viewer` or an `approver` the scheme and host only), `event_types`, `active`,
  `disabled_reason` (`person`, `failing` or `null`, read from the latest endpoint event) and
  `created_at`. Never a secret.
- `POST /v1/webhooks/endpoints` `{ url, event_types }` → `201` with the endpoint and `secret`, shown
  this once. There is no `Idempotency-Key` (spec §1.6) and the secret is stored nowhere in clear: if
  the answer is lost, the person switches that endpoint off and creates another.
- `POST /v1/webhooks/endpoints/{id}/state` `{ active: boolean }` → `200` the endpoint: switches it
  on or off through `set_webhook_endpoint_active`. There is no `PATCH` of the URL, events or secret
  and no `DELETE` (§2.1).
- `POST /v1/webhooks/endpoints/{id}/test`: a dedicated function stores one `webhook.ping` event and
  queues **exactly one** delivery, for that endpoint, whether or not the endpoint lists the type
  (`webhook.ping` is never in `event_types`). On a switched-off endpoint: `409 endpoint_inactive`.
- `GET /v1/webhooks/deliveries?endpoint_id=&state=`: the current state of each (event, endpoint)
  pair, newest first, paged with `limit` and `cursor` as spec §1.9 says: `event_id`, `type`,
  `endpoint_id`, `state` (`pending`, `claimed`, `retry`, `delivered`, `failed` or `unknown`),
  `attempt`, `last_status`, `error`, `occurred_at` and `next_attempt_at`. `error` is a closed code
  in which `blocked_host`, `blocked_address` and `dns` are shown as one, `destination_refused`, so
  an admin cannot use the list to probe what Levyrail's resolver sees. No body, no URL, no secret.
- `POST /v1/webhooks/deliveries/{event_id}/resend` `{ endpoint_id }`: §2.5. `{event_id}` is the
  textual event id of §2.2.
- **A rate limit** of 10 requests a minute per org shared by `test` and `resend`, then
  `429 rate_limited` with `Retry-After`, and `503` with nothing done if the limiter's store cannot
  be read. Each press appends rows that are never pruned, so the bound is the limit.

Errors:

- another org's or an unknown id, and a resend of a pair that has no delivery row: the generic
  `404 not_found`;
- a URL or event type out of form: `400 validation_failed` with `errors: [{ path, message }]`;
- a sixth active endpoint (on creation or when switching on) or a 51st row: `409 too_many_endpoints`
  (`retryable: false`);
- a resend of a delivery that is not `unknown` or `failed`: `409 delivery_not_resendable`;
- a test of a switched-off endpoint: `409 endpoint_inactive`;
- a role below `admin` on a write: `403 insufficient_role`.

## 3. Acceptance cases

A test names the case it covers. Every database, worker or route test uses two orgs and two sites
(rules 2 and 16).

### 3.1 Destination (C1, worker and sender, through a test resolver)

- **AC-N1.** A name that resolves to a private, loopback, link-local, reserved or metadata address at
  delivery is not sent (`blocked_address`), though it was public when saved. A mix of a public and a
  private address is refused. Both are a known failure (`request_sent: false`). A port other than
  443 and an IP-literal host are refused by the sender too.
- **AC-N2.** A `3xx` is not followed and is `failed`. The 64 KiB and 10 s bounds hold. A redirect
  never leads the secret or the body to another host.
- **AC-N3.** In development only the exact hosts of `LEVYRAIL_DEV_PRIVATE_HOSTS` may be private; in
  staging and production the same host is refused.
- **AC-N4.** The application headers are exactly `Content-Type`, `User-Agent`, `Accept` and the three
  `webhook-*`, plus the transport headers `Host`, `Content-Length` and `Connection`; a caller cannot
  add one. No log line, error, row or sender result holds the URL: a marker string is placed in
  **both the path and the query** and searched for in each, and the sender's result type has no
  `url` field.
- **AC-N5.** `request_sent` is `false` for a refused host or address, DNS (a DNS-phase timeout
  included), connect and TLS failures, and `true` from the completed handshake on: a reset after the
  first byte, a timeout after sending and a cut answer.
- **AC-N6.** A `2xx` whose body is over 64 KiB, or is cut after the status line, is `delivered`.

### 3.2 Events and body (C3 contract; C1 for AC-E)

- **AC-B1.** Each type's body has exactly the allowlisted keys and is at most 4 KiB. A test seeds
  payload text, a host, a cost, an agent name, a note and an e-mail address with marker strings and
  finds none of them in any body. `action.approval_requested` has `state: "PENDING"`.
- **AC-B2.** `receipt_url` is built by the worker from configuration, is the dashboard address with
  no userinfo, query or fragment (`http://localhost` only in development), and is not in the stored
  event; a configured value that is not such an address stops the send, never sends a wrong one.
- **AC-B3.** `*`, `webhook.ping`, an unknown type and an empty list in `event_types` are `400`.
- **AC-E1.** An event of org A queues no delivery to org B's endpoints, and an org with no endpoint
  that lists the type stores no outbox event. A global switch reaches org A and org B as two events,
  each in its own org's rows, and only an org with a listening endpoint stores one. A sandbox action
  of org A, a mismatch of one included, stores no outbox event of any of the five action types
  while org A has an endpoint listening to all of them.
- **AC-E2, every writer.** For each way an action's authorization, execution or verification
  changes, the ledger event and the outbox event commit together or not at all (a table-driven test
  over the writers; a writer that is not on the table fails the test that lists them). A kill-switch
  change commits only its `kill_switches` row; its outbox event is written by
  `store_kill_switch_events` (AC-E5).
- **AC-E3.** The same ledger row never gives two outbox events; running the writer twice stores one.
  The ids follow the table of §2.2, and none has a `.` or a space.
- **AC-E4, one receiver, two orgs.** A global kill switch reaching org A and org B, whose
  endpoints have the same URL, gives two deliveries with two distinct `webhook-id`s
  (`kill_switch:<id>:<org A>` and `…:<org B>`); no body or header of one holds the other's org id.
- **AC-E5, the setter stays fast and ordered (amended 18/12, accepted).** A global switch with many orgs that
  have a listening endpoint takes as long to set as with none (the setter writes no outbox row); a
  setter racing `erase_account` on the same org neither deadlocks nor waits for the outbox, and an
  erased org stores nothing; a worker pass interrupted after one batch resumes at the next org and
  stores each org's event once, and two workers never write one row's batch; an org or endpoint
  created after the switch gets no event; the rows that existed before the migration send nothing;
  the unlock that restores a switch gives `off` and `on` distinct ordered times.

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
  TLS, `408`, `429` and `503` with `Retry-After` `retry`; other `4xx` and `3xx` `failed`; a timeout
  after sending, a reset after sending, no status line, and `500`, `502`, `504` and a `503` without
  `Retry-After` `unknown`.
- **AC-D3.** A `claimed` row whose lease has ended becomes `unknown` with `lease_lost` and is never
  claimed again; two workers never send one delivery; a crash after the request leaves one call at
  the receiver double, not two. A worker that returns after the lease and writes its result hits the
  unique key, drops its outcome and neither crashes nor retries; a worker that fails before the
  sender is called closes `retry`.
- **AC-D4.** A resend appends one row with the next `seq`, keeps the `webhook-id`, records the user,
  and is refused (`409`) unless the state is `unknown` or `failed`; a pair with no delivery row is
  `404`; two concurrent resends give one row and one `409`; a user of another org cannot be written
  as the author.
- **AC-D5.** The last retry gives `failed`; a retry is never due more than 24 hours after its event,
  and a `Retry-After` of a week still gives the next step's delay.
- **AC-D6.** Fifty deliveries in a row ending `failed` or `unknown` switch the endpoint off with an
  `auto_deactivated` event; a ping and a delivery closed `endpoint_inactive` do not count; after a
  person switches the endpoint on, one failure does not switch it off.
- **AC-D7.** A delivery whose endpoint was switched off after queueing is closed `failed` with
  `endpoint_inactive` and no request, also when the switch happens between the claim and the send.
- **AC-D8.** One org with 20 claimed deliveries cannot take a 21st, also from two concurrent claims;
  another org's due delivery is still claimed in the same run even when the first org's backlog is
  larger than the page.
- **AC-D9.** The CHECK refuses an `error` outside the closed list on new rows, accepts `erased`, and
  leaves rows written before it readable.
- **AC-D10, erasure.** Erasure of an org with deliveries in each error code succeeds; the tombstoned
  rows pass the CHECK; a delivery pending at erasure closes `endpoint_inactive` and never sends a
  tombstone as a body.
- **AC-D11, the lease.** A delivery that takes the full 10-second deadline and then succeeds ends
  `delivered`, not `unknown`; the lease is a constant of the function and no caller argument
  changes it.

### 3.5 Routes and roles (C2)

- **AC-R1.** A `viewer` and an `approver` cannot create, switch, test or resend
  (`403 insufficient_role`), and see only the scheme and host of a URL. `admin` and `owner` see it in
  full. An agent key is `403 wrong_principal_kind` and a person key `403 session_required`. Without
  the CSRF header, every write and `GET /v1/webhooks/endpoints` is `403 csrf_failed` and nothing is
  read or written.
- **AC-R2.** Another org's id on every route, and a resend of a pair with no delivery, is the generic
  `404`, and the answer is the same as for an id that does not exist.
- **AC-R3.** The sixth active endpoint and the 51st row are `409 too_many_endpoints`; switching a
  sixth endpoint on is `409` too; two concurrent creations at four active endpoints give one `201`
  and one `409`; switching one off lets another be created; a switched-off endpoint stays in the
  list. `webhook_endpoint_events` records the user.
- **AC-R4.** A URL out of form (http, userinfo, fragment, a port other than 443, one label, an IP
  literal, `https://127.1/`, `https://0x7f.1/`, a `.internal` or `.localhost` name, 2049 characters)
  is `400 validation_failed` with an `errors` entry whose `path` is `$.url`, and nothing is stored; the stored value is the serialised `href`.
- **AC-R5.** No route changes a URL, events or secret, and none deletes a row.
- **AC-R6.** ADR-017 §2.2 lists every route, the web's `CSRF_READ` has `GET /v1/webhooks/endpoints`,
  spec §6.1's list names it, and their drift tests pass.
- **AC-R7.** The eleventh `test` or `resend` of an org in a minute is `429` with `Retry-After`;
  another org is not limited. With the limiter's store down: `503`, nothing written.
- **AC-R8.** A test of a switched-off endpoint is `409 endpoint_inactive`; a test queues exactly one
  delivery, for that endpoint, and an endpoint can never be sent another endpoint's ping.
- **AC-R9.** The deliveries list shows `blocked_host`, `blocked_address` and `dns` as
  `destination_refused`, and is paged with `limit` and `cursor`.

### 3.6 The screens (C8)

- **AC-U1, the list.** Each endpoint shows its host, its events, "on" or "off" and, when off, why
  (`person` or "stopped after repeated failures"). A `viewer` sees no path or query of a URL.
- **AC-U2, create.** The form takes a URL and event types from the list of §2.2 (never "all", never
  the test type). The secret is shown once, with a copy control and the line "You will not see it
  again. To change it, add a new endpoint and switch this one off." Leaving the page without
  copying asks first.
- **AC-U3, replace.** "Replace" is a flow of create then switch off, in that order, and says that
  both send until the old one is off.
- **AC-U4, deliveries.** The list shows state and closed error, with the word "unknown" explained as
  "we sent it and did not hear back; we will not send it again by ourselves". `failed` and
  `unknown` offer "Send again". After a press the screen reads the delivery again and never presses
  twice. A `429` shows the wait.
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
  receiver may get a repeat after a known failure (`408`, `429`, `503` with `Retry-After`, or a
  request that never left): the receiver said it did not take the event, and the id is the same.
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
3. **C1, migration and functions (`core`):** §2.5's changes to `outbox_deliveries`, the claim, the
   functions that create and switch endpoints, `webhook_endpoint_events`, `resent_by_user_id`, the
   per-org cap, `kill_switch_events_progress` and `store_kill_switch_events` (AC-E5, the database
   half), with AC-D3, D4, D7 to D11, AC-R3 (the database half) and
   AC-S3. C4 gates it.
4. **C1, the bounded sender (`core`):** §2.5a, with AC-N1 to N5.
5. **C1, the worker and the outbox steps (`core`):** the delivery loop, the endpoint stop, the
   events of §2.2 in the ledger transactions, the worker loop that calls `store_kill_switch_events`
   (AC-E5), with AC-D1, D2, D5, D6, AC-E1 to E3 and AC-S2, S4.
6. **C2, the routes (`core`):** §2.6, the vault secret, the ADR-017 §2.2 rows, the `CSRF_READ` entry,
   with AC-R1 to R6.
7. **C8:** the screens of §3.6 once the routes are on `main`. The endpoints page is last in the cut
   order of the launch scope: if the launch is short, steps 1 and 2 may land and the rest wait,
   because the outbox sends nothing until step 5.
