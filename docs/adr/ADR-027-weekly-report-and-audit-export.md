# ADR-027 — The weekly report e-mail and the audit export

- Status: **Accepted** on 18/12/2026, as written (levyrail-ops #4, 7835787166). Wave 2, weekly report and audit export.
- Amendment of 25/12/2026, approved by the maintainer (levyrail-ops #5, comment 8062655440): §2.8 and §2.2 add the invisible
  characters `U+200B`, `U+2060` and `U+FEFF` to what the CSV cells and the e-mail's name clean
  (review finding T19). Name validation (spec §4.12a) is not changed. The code change updates
  spec §4.12b's list of replaced characters in the same PR.
- Amendment A2 (§7, the report's approval and verification states; findings F8-1 and F8-2):
  **Accepted** (maintainer approval of 26/12/2026, levyrail-ops #5 8093545582).
- Date: 2026-12-16
- Ticket: wave 2 · hard rules 1, 2, 3, 5, 7, 8, 10 and 16
- Follows:
  - spec §4.12 (`GET /v1/report`, the month counted by the database in one snapshot);
  - `docs/debut/f3-whitelabel-report-spec.md` (the report page; §8 item 3: the PDF is the
    browser's "Save as PDF");
  - spec §4.15 (notification destinations, the e-mail check and the delivery queue of
    `chat_deliveries`, migrations 0077, 0078, 0100 and 0102);
  - ADR-017 (roles).
- Changes:
  - one event, `weekly_report`, for `email` notification destinations (§2.1);
  - one new route, `GET /v1/report/export` (§2.7), and one new problem code, `422 export_too_large`;
  - one new kind in the existing delivery queue, a fourth value of the destination `events`, an
    e-mail sender for the queue's worker, and one new append-only table for export events
    (§2.3, §2.4, §2.5, §2.7), written by C1 and C2.
  - `GET /v1/report` is **not changed**. Neither `/v1/report/*` nor `/v1/notifications/*` is in the
    v1 freeze, so a new route and a new event value pass the freeze check.
  - No receipt meaning. Neither the e-mail nor the file is a receipt, an invoice or a signed
    record.
- Owners of the code that follows (§6): C3 (spec and contract), C1 (the reads, the migration, the
  worker job), C2 (the route, the mail template, the rate limit, the role row), C8 (the screens).

## 1. Context

Two asks of wave 2:

- **A weekly e-mail** that says what the agents did last week, so a person need not open the
  dashboard to notice a problem.
- **An audit export**: the month's actions as a file a person can keep or give to an accountant or
  a client. A PDF is already possible: the report page prints (F3 §8 item 3).

The test matrix (`docs/lev-001/test-matrix.md`, wave 2) rates both High:

- the e-mail: "disclosure to an unintended recipient"; what it needs is recipient authorization,
  tenant scope and isolation on retries;
- the export: "disclosure or unsafe exported content"; what it needs is tenant scope, safe
  spreadsheet cells and file names, and bounded exports.

## 2. Decision

### 2.1 Who gets the weekly e-mail

- The recipients are the org's **`email` notification destinations** (spec §4.15) that are
  `enabled` and whose `events` include the new event **`weekly_report`**. Nothing else: no address
  typed for the report alone, no user list, no agency client.
  - An address reaches that list only through the existing e-mail check: its mailbox opened the
    link and a person pressed the button.
  - Then an `admin` or an `owner` put it in the settings (ADR-017 §2.2, `PUT /v1/notifications/settings`).
    Every change is already recorded as a settings event.
- `weekly_report` is accepted on `email` destinations only. On a `telegram` or `slack` destination
  it is `400 validation_failed`, the same answer as for any destination out of form.
- It is **off** until a person turns it on. No org gets it by default, and an org made by sign-up
  has no e-mail destination.
- **An org is its own recipient list.** A client org of an agency has its own destinations, and its
  e-mail reports on that client only. The agency org never receives its clients' counts.
- **The e-mail names the org.** An address may be a destination of several client orgs, and the
  e-mail's link opens whichever client the reader has chosen (spec §6.3a). The body therefore has
  one line "Workspace: <name>" (§2.2), the same label for every org, an agency
  or a client. Without it two e-mails of one address could not be told apart.
- **The recipients are read again when the e-mail is claimed for sending** (§2.3). An address
  removed or disabled by then, or a destination that no longer has the event, gets nothing.

### 2.2 What the e-mail says

Only counts and money, a link and the client's name. It holds no row, no payload text, no agent
name, no host or URL, no person's name or address, and no settle note.

- **The client.** One body line with the same `name` the report page shows (spec §4.12a), with
  control, bidirectional and tag characters and §2.8's invisible characters (`U+200B`, `U+2060`,
  `U+FEFF`) each replaced by a space (runs of spaces collapse and the ends are trimmed, so two words
  never join; unlike a CSV cell, which shows `U+FFFD`), and at most 80 characters. On main,
  `U+FEFF` already becomes a space (a JavaScript `\s`); `U+200B` and `U+2060` are the change. It
  is in the body only, never in the subject or in a header. The name is the one piece of tenant
  text in the message.
- **The period.** The UTC week from Monday 00:00 to the next Monday 00:00; an action belongs to the
  week of its `created_at`. The e-mail names the dates, for example "2026-12-07 to 2026-12-13
  (UTC)".
- **The counts**, with the words of spec §4.12's `totals`: proposed; approved by a person; refused
  by a person or by policy; ended `SUCCEEDED`, `FAILED` and `UNKNOWN` (never merged); still in
  progress. Of those that succeeded, how many are `verified`, `observed` and `self_reported`.
  - They come from one database snapshot, by the same function that counts a month, called with the
    week as its window (§2.6). They are not computed again in the mail code.
- **The cost** per currency, from the same function as §4.12's `cost`:
  - the metered amount, the self-reported part of it, and the reconciled amount, as decimal text
    for reading, formatted by `packages/money` and rounded only for display (rule 1);
  - the number of actions whose cost is pending, as a count with the word "pending", never `0`
    (rule 7). An amount that is not known is never written as `0`.
  - x402 payments are not in the amounts: they are self-reported in the asset's own units (spec
    §4.12), and the e-mail gives only their count.
- **A link** to the dashboard's report page, built from the configured dashboard origin, never from
  data. It needs a sign-in, so the link alone shows nothing.
- **A week with no action** still gets the e-mail, saying "no actions". A missing e-mail must never
  read as a quiet week.
- **Plain text only.** No image, no remote content and no tracking link or pixel.
- No word says "verified", "audited" or "compliant" beyond the receipt's evidence words (rule 10).
  The footer names the setting that sends it and says where to turn it off in the dashboard.

### 2.3 Sending once, never twice (rules 3 and 5)

The delivery queue of the chat alerts already does what this needs (`chat_deliveries`, 0077): a
claim is the record of the attempt, a claimed row reads `unknown` until it is finished, nothing
claims it again, and the claim checks the destination again. The weekly e-mail uses it with a new
kind; it does not add a second queue. If C1 shows that the queue cannot carry it, a separate table
must give every guarantee below, and the change goes back through this ADR.

- **A new kind `weekly_report`** (C1, one migration, as 0102 did for `chat_linked`): the kind
  check, the claim function and the queueing function know it. The channel is `email`.
- **One e-mail per address per week.** `source_id` is a deterministic UUID derived by the database
  from the org id and the week's Monday (for example from a SHA-256 of both, shaped as a UUID), so the queue's unique
  key `(kind, source_id, channel, destination)` allows one row for a given org, week and address.
  Queueing the same week twice, from two workers or two runs, inserts nothing new.
- **Queueing.** The worker's periodic loop lists the orgs that have at least one enabled `email`
  destination with the event (a read by a `SECURITY DEFINER` function that returns org ids only),
  then calls `queue_weekly_report(org)` once per org. The call takes the org only: the function reads
  the week from the database clock at the call (the latest closed week, as the claim does), so no
  caller names a week and a worker with a wrong clock cannot queue the wrong one. Each call is its own
  transaction (rule 3), so one org's failure delays no other, and each call is idempotent.
  - A row is due from Monday 07:00 UTC and **expires** on Wednesday 07:00 UTC. A row not sent by
    then is closed `failed`, never sent late.
  - After downtime the function queues only the **latest** closed week, never a backlog.
- **Sending** follows the queue's rules:
  1. the claim sets the attempt and commits **before** the mail provider is called (rule 5);
  2. on the provider's acceptance: `sent`, with its message id;
  3. on a definite refusal that the provider says did not send: `retry` within the queue's cap,
     then `failed`;
  4. on a timeout, a lost answer or a `5xx`: `unknown`.
- **An `unknown` is never resent automatically,** since a second e-mail is a second disclosure.
  If the provider accepts an idempotency key, the row's id is sent as one, but the rule holds
  either way. In v1 no dashboard route shows an `unknown` delivery; the operator sees it. A route
  for it is a later ADR, and this ADR does not claim that a person is told.
- **The text is built when the row is claimed,** from a fresh read of the week, so a pending cost
  that was settled in between shows as settled. It is built from the org id of the row, never from
  a value that a retry could carry from another org.
- **Which week.** `source_id` is a one-way value, so the claim cannot give the week back. A row
  lives only from Monday 07:00 to Wednesday 07:00 UTC, so the week of a claimed row is **the latest
  week closed at the moment of the claim**. The claim function needs no new column for it. A row
  claimed on a Tuesday reports the week that ended on the Sunday.
- **An address added in the middle.** An address that is added between Monday 07:00 and Wednesday
  07:00 is queued on the next run and still gets the closed week, once. After that, one e-mail
  every Monday.

### 2.4 Where `weekly_report` is accepted

The value is refused today at four levels, and all of them change, in this order (C3 and C1, one
deploy order: the contract and the web first, so no client sees a value it cannot read):

1. the contract: `AlertEvent` (`packages/contracts/src/api/chat.ts`) gains `weekly_report`, its
   maximum list length is 4, a refinement refuses it on a `telegram` or `slack` destination, and the
   OpenAPI document and the web's generated types follow;
2. the setting function `set_notification_settings` (0075), whose list of three values and length of
   1 to 3 become four values and 1 to 4, and which refuses `weekly_report` unless the channel is
   `email`;
3. the table check `notification_destinations_shape`, which becomes: cardinality 1 to 4, the four
   values, and `(channel = 'email' OR NOT 'weekly_report' = ANY(events))`;
4. `ALERT_EVENTS` (`packages/db/src/schema.ts`) and the queue's `chat_deliveries_kind_known`.

The claim function needs no change for the kind: its generic branch already compares the row's kind
with the destination's `events`. A row of the kind for a destination that no longer holds it is
closed `failed`.

### 2.5 The e-mail sender of the queue

The queue has no e-mail sender today. The worker closes every non-Telegram row as
`failed / channel_not_available` (`apps/worker/src/chat-send.ts`), `chat_linked` e-mails included,
and `classifyDelivery` knows only `telegram` and `slack` (`packages/notify/src/delivery.ts`). The
e-mail sender of sign-in (`apps/api/src/auth`) returns nothing and throws, so it cannot say whether
the provider took the message. This ADR therefore needs, and C1 and C2 write:

- an e-mail `DeliveryAttempt` and a `classifyDelivery` branch for `email`, in `packages/notify`:
  - no connection made: `retry`; a `429`: `retry`, with the provider's wait;
  - a `4xx` refusal that says the message was not accepted: `failed`;
  - a `5xx`, a timeout, a cut answer or an unreadable answer: `unknown`;
  - a `2xx` with the provider's message id: `sent`;
- a provider reference that fits the queue's own check (1 to 64 printable ASCII characters,
  `finish_chat_delivery`, 0078); a longer or odd one is recorded as `unknown`, never cut;
- the worker's `email` branch calling it (owner of the worker: C1; owner of the provider call: C2).

That also closes the `chat_linked` e-mails, which are `channel_not_available` today. Whether to turn
them on is not decided here: it is a separate change with its own tests.

### 2.6 The week read

`GET /v1/report` is `readMonthlyReport` (`packages/db/src/actions/monthly-report.ts`): TypeScript
that runs SQL, taking a month and a row limit of 1 to 1000. C1 gives it a window, `{ from, to,
limit }` (`from` inclusive, `to` exclusive, both UTC, at most 31 days), and the month becomes one
call of it. The weekly e-mail is another call, and the export a third, with a limit of 50 001 (one
more than the maximum, to see an overflow). `budget` stays month-only. There is one counting path,
so the e-mail, the page and the file cannot disagree. Each figure is rounded on its own (spec
§4.12), so the weeks of a month do not add up exactly to the month; the e-mail does not claim that
they do. A window that is not a whole week or a whole month is only for the tests.

### 2.7 The audit export

`GET /v1/report/export?month=YYYY-MM` returns the month's actions as one CSV file.

- **Who.** A **session** of a person of the org with the role **`admin` or above**. A key is
  `403 session_required`; a `viewer` or an `approver` is `403 insufficient_role`. The report page stays
  readable by a `viewer`; the export is a bulk copy of the rows, so it takes the higher role. This
  is the one read gated above `viewer`, so two texts change (C3 and C2): spec §6.3b ("every member
  reads everything of the org") names it as the exception, and ADR-017 §2.2 lists
  `GET /v1/report/export` in the `admin` row and in the `except` clause of the `viewer` row, as for
  the two callbacks. The drift test classifies by path and fails closed without it.
- **What.**
  - The client is the one the session is bound to (spec §6.3a), never one from the query (rule 2).
  - The query is closed: `month` only (`YYYY-MM`), else `400 validation_failed`. A valid month with
    no action gives the header row only.
- **The rows are §4.12's `rows`, all of them** (not 500), from one database snapshot
  (`withOrgSnapshot`), newest first. The count and the rows are read in the same snapshot. The
  columns:
  - `action_id`, `created_at`, `type`, `target`, `agent_name`;
  - `policy_decision`, `approval`, `outcome`, `evidence_level`, `settled_by_customer`;
  - `cost_state`, `cost_amount_micros`, `cost_self_reported_micros`, `cost_currency`;
  - `policy_version` and `matched_rules` (the rule ids joined by a space), which the receipt already
    shows (spec §4.9). They are a new read of columns of `actions` (C1).
  - The settle note is not exported, as it is not shown (spec §4.12).
- **Money stays an integer.** Amounts are the micro-unit integer strings of the API, never decimals
  (rule 1). An unknown cost is an empty amount with `cost_state` `pending`, never `0` (rule 7).
  Times are RFC 3339 in UTC with milliseconds.
- **Bounded.**
  - At most 50 000 rows and at most 32 MiB of file. A month over either is
    `422 export_too_large` `{ "rows": <n> }`, and nothing is sent and nothing recorded.
  - A length cap on every text field (the API's own caps) bounds the size of a row.
  - Rate limit: 10 requests per org per hour that pass the CSRF, role and query checks (a `422`
    counts), then `429 rate_limited` with `Retry-After` (C2). If the limiter's store cannot be
    read, the answer is `503`, nothing is recorded and nothing is sent (fail closed, as spec §6.3a).
  - `export_too_large` is `422`, `retryable: false`, with `rows` as a problem member (spec §1.7).
- **Recorded before it is sent (rules 3 and 5).** The file is built in memory from the snapshot.
  Then one transaction inserts a row in a new append-only table `report_export_events`: `id`,
  `org_id`, `user_id` (a user of the same org, checked in the database), `month`, `rows` (the
  number of rows in the file), `created_at`. It has row-level security and a two-tenant test, and no
  update or delete. **The first byte is sent only after that commit.** If the insert fails, the
  answer is the generic `500` and no data leaves. A lost response leaves an event for a file that
  was not received, which is the safe direction. The file itself is not stored. In v1 no route reads
  the table; a view for the org is a later ADR. Account erasure deletes the org's rows of it, as it
  deletes `chat_deliveries` (`erasure_apply`), and the erasure test lists it.
- **A read with a record, so CSRF.** Like the other session reads that name a client or hold
  tenant data (spec §6.1: `GET /v1/api-keys`, `/v1/clients`, `/v1/members`; §4.15: the Slack
  installation), the route asks for `X-CSRF-Token`; missing or wrong is `403 csrf_failed` before
  anything is read or recorded, and does not count against the rate limit. So the page does not use
  a plain link: it fetches the file with the header and saves the answer as a download, which also
  lets it read the `422` body and the `Retry-After` of a `429`. The route joins the web's list of
  CSRF reads (`CSRF_READ`, enforced by `csrf-read-drift.test.ts`).
- **Headers.**
  - `Content-Type: text/csv; charset=utf-8`;
  - `Content-Disposition: attachment; filename="levyrail-actions-YYYY-MM.csv"`, a fixed name
    with no text from the org;
  - `Cache-Control: no-store`;
  - `X-Content-Type-Options: nosniff`.

### 2.8 Safe cells (CSV)

- **The format.** RFC 4180: every field in double quotes, a `"` doubled, `CRLF` between rows, a
  header row of the column names above. UTF-8 with a byte order mark, so a spreadsheet reads it as
  UTF-8.
- **No hidden text and no line break inside a cell.** These characters become `U+FFFD`:
  - every control character, `U+0000`–`U+001F` except tab and `U+007F`–`U+009F` (a line feed and a
    carriage return included);
  - the bidirectional controls and marks `U+061C`, `U+200E`, `U+200F`, `U+202A`–`U+202E` and
    `U+2066`–`U+2069`;
  - the line and paragraph separators `U+2028` and `U+2029`;
  - the tag characters `U+E0000`–`U+E007F` (spec §4.12a already refuses them in a name);
  - the invisible characters `U+200B` (zero width space), `U+2060` (word joiner) and `U+FEFF`
    (zero width no-break space) inside a cell. They show nothing, so they could hide text, and they
    only affect line breaking, which a cell does not need. It is a trade-off: text that puts
    `U+200B` between words (Thai, Khmer, Lao, Myanmar) shows `U+FFFD` there. `U+200C` and `U+200D`
    (zero width non-joiner and joiner) stay, because emoji sequences and some scripts (Persian and
    other Arabic-script languages, the Indic scripts) need them to read right. Other invisible
    characters (for example `U+00AD`, `U+2061`–`U+2064`, `U+180E`, the fillers, variation selectors)
    are left out on purpose:
    they are not part of this decision.

  The one byte order mark that starts the file is written by the writer after this step and is not
  a cell character; a `U+FEFF` inside any cell, the first header cell included, is replaced.

  A cell therefore never shows other text than it holds, and a row is always one line. This step
  comes **first**.

- **No formula runs.** After that step, look at the first character that is not a space (`U+0020`,
  `U+00A0`, `U+3000`) or a tab, because some importers trim them. If it is `=`, `+`, `-`, `@` or the
  full-width `＝`, `＋`, `－`, `＠`, the field gets a single quote `'` as its **first** character
  (before any leading space). A field that starts with a tab gets the quote too. This applies to
  every column. No amount, count or time can start with one of these, so they never change; the
  tests check that. This holds because every amount column of the export (the row cost amounts of spec
  §4.12) is non-negative: spec §1.5 lets an answer amount be negative only where its field says
  so, and none of these does. A signed column added later needs this rule reviewed first.
- **Empty and typed values.** `null` is an empty field, a boolean is `true` or `false`, and
  `cost_currency` is empty exactly when the amount is empty. A number is the integer string of the
  API, never an exponent.
- The CSV writer is one function with its own tests (§3). No library writes the file.

## 3. Acceptance cases

A test names the case it covers. Every database, worker or route test uses two orgs and two sites
(rules 2 and 16).

### 3.1 The weekly e-mail (C1 and C2)

- **AC-W1.** Only `enabled` `email` destinations with `weekly_report` of **that** org receive it.
  A destination of org B, a disabled one, one without the event and a chat destination get nothing.
- **AC-W2.** `weekly_report` on a `telegram` or `slack` destination is `400 validation_failed`
  and nothing is stored. Without it, an org has no weekly e-mail (off by default).
- **AC-W3.** An address removed, disabled or stripped of the event between queueing and claiming
  gets nothing, and its row is closed `failed` with no provider call.
- **AC-W4.** The counts and costs equal the output of the counting function for the same window,
  and for a window equal to a month they equal `GET /v1/report`'s `totals` and `cost` for that
  month (§2.6).
- **AC-W5.** A pending cost is a count with the word "pending", never `0`; an amount is never built
  from a JS number (rule 1).
- **AC-W6.** A week with no action sends an e-mail that says "no actions".
- **AC-W7, nothing else.** The text holds no host, agent name, row, other address or payload text.
  A test seeds marker strings in each of those, on both orgs, and searches the whole rendered
  message for them: the subject, the body and every header, where the only address allowed is the
  recipient's in `To`. The client's name is allowed in the body only (AC-W10). The link is the
  configured dashboard origin.
- **AC-W8, the week.** An action created at `Sunday 23:59:59.999` belongs to the week that ends,
  one at `Monday 00:00:00.000` to the next. A week across two months and a week across a year end
  are counted whole.
- **AC-W9, agency.** An address that is a destination of two client orgs of one agency gets two
  e-mails, each with its own client's counts; the agency org's own destinations receive nothing
  about its clients.
- **AC-W10, the name.** The body has one line "Workspace: <name>" with the org's name; a name holding
  control, bidirectional, tag or §2.8's invisible characters, or 200 characters, is cleaned and
  cut to 80 as §2.2 says (`a<U+200B>b` reads `a b`); the subject and the headers never hold it.

### 3.2 Delivery (C1, worker)

- **AC-D1.** Queueing the same week twice, from two concurrent runs, leaves one row per address,
  and a second run sends nothing new.
- **AC-D2.** After downtime of three weeks, only the latest closed week is queued.
- **AC-D3.** A row not sent by Wednesday 07:00 UTC is closed `failed` and not sent.
- **AC-D4.** The attempt is committed before the provider is called (a provider double that checks
  the row's state when it is called).
- **AC-D5.** A timeout, a lost answer or a `5xx` leaves `unknown`; no run claims it again; the
  provider double sees one call for it.
- **AC-D6.** Org A's queueing or sending failing delays no other org and never reads org B's
  destinations or rows; a retry of A's row builds A's text only.
- **AC-D7.** The queue's other kinds (`approval_pending`, the alerts, `chat_linked`) behave as
  before; their existing tests pass unedited.
- **AC-D8, the week.** A row claimed on a Tuesday reports the week that ended on the Sunday before.
- **AC-D9, an address added late.** An address added on Tuesday gets the closed week once and the
  next week's e-mail on the next Monday, never two for one week.
- **AC-D10, the e-mail classes.** The provider double gives: no connection → `retry`; `429` with a
  wait → `retry` honouring it; a `4xx` refusal → `failed`; `5xx`, timeout, cut answer, unreadable
  answer → `unknown`; `2xx` with an id → `sent`; an id of 65 characters or with a space → `unknown`.
  Each is a test of `classifyDelivery` and of the worker's `email` branch.
- **AC-D11, the event.** The database refuses `weekly_report` on a `telegram` or `slack` row even
  when the API is bypassed (`notification_destinations_shape`), and `set_notification_settings`
  refuses it too. A destination with four events passes; five fail.

### 3.3 The export (C2, route; C1, reads)

- **AC-X1.** Org B's session never gets org A's rows, and a month is read for the session's client
  only. A `client` or `org` parameter is `400`.
- **AC-X2.** A key is `403 session_required`; a `viewer` and an `approver` are
  `403 insufficient_role`; an `admin` and an `owner` get the file.
- **AC-X2b, CSRF.** A session without or with a wrong `X-CSRF-Token` is `403 csrf_failed`: no read,
  no event, not counted by the rate limit. The route is on the web's `CSRF_READ` list.
- **AC-X3.** More than 50 000 rows, or more than 32 MiB, is `422 export_too_large` with the number
  of rows in the problem, no file, and no event row.
- **AC-X4.** A successful export writes exactly one `report_export_events` row with the user, the
  month and the number of rows of the file, committed before the first byte is sent. A failed
  insert gives `500` and no byte (a double that fails the insert).
- **AC-X5.** The eleventh request in an hour of one org is `429` with `Retry-After`; another org
  is not limited. With the limiter's store down: `503`, no event, no byte.
- **AC-X6.** The headers are exact (§2.7) and the file name holds no text from the org.
- **AC-X7.** The rows and amounts equal the output of `GET /v1/report` for the same month, field by
  field, plus the two extra columns; no amount is computed by the export. Rows beyond the 500 that
  the report page lists are in the file.
- **AC-X8.** A month with no action gives the header row only; a month that is not `YYYY-MM` is
  `400`.
- **AC-X9, two tenants.** `report_export_events` of org A are not visible to org B, a user of
  another org cannot be written as the author, and the table refuses update and delete.
- **AC-X10, erasure.** Account erasure deletes the org's rows of `report_export_events` and no
  other org's; the existing erasure tests list the table.
- **AC-X11, the roles.** The drift test of ADR-017 §2.2 sees the route in the `admin` row and not
  in the `viewer` row.

### 3.4 Safe cells (C2, the writer)

- **AC-F1.** Each starting character of §2.8, ASCII and full-width, gets the quote, also after
  leading `U+0020`, `U+00A0` or `U+3000` (the quote goes first), and a field that starts with a tab
  gets it. A field that starts with a carriage return or a line feed starts with `U+FFFD` and is
  not quoted twice.
- **AC-F2.** Every character of §2.8's replacement list becomes `U+FFFD`; that includes `U+061C`,
  `U+200E`, `U+200F`, `U+2028`, `U+2029`, `U+200B`, `U+2060`, `U+FEFF` and the tag range. A line
  feed inside a field never produces a second line. `U+200C` and `U+200D` stay as they are, and the
  file still starts with exactly one `U+FEFF`.
- **AC-F6.** `null` is an empty field, booleans are `true` and `false`, and `cost_currency` is empty
  exactly when the amount is.
- **AC-F3.** Quotes and commas stay inside one field; a round trip through an RFC 4180 parser gives
  back the cells, apart from the replacements above.
- **AC-F4.** Amounts, counts and times are never prefixed with `'`.
- **AC-F5.** A field of the maximum length, and a field of only control characters, produce a
  well-formed file.

### 3.5 The screens (C8)

- **AC-S1, the toggle.** On an `email` destination of the notification settings, a control "Weekly
  report" with the line "Counts and costs of the previous week, sent every Monday, with the name of
  this client. No agent names, hosts or rows." It is off for a new destination. On a chat
  destination it is not offered. Turning it off when it is the destination's only event would leave
  none (a `400`): the screen then asks the person to turn the destination off or to keep another
  event, and never sends an empty list.
- **AC-S2, who sees it.** The toggle is saved with the existing settings `PUT`. A `403` or `400` is
  shown as given and the toggle returns to its saved value.
- **AC-S3, the export button.** On the report page, a button "Download CSV for this month". It is
  shown to an `admin` and an `owner` and not to a `viewer` or an `approver`; a server refusal
  (`403 insufficient_role`) is still shown as given if the page was stale.
- **AC-S4, the answers.** The page fetches the file with the CSRF header (§2.7) and saves it.
  `422 export_too_large`: "This month has N rows; the limit is 50,000" (no file). `429`: the wait
  from `Retry-After`. `503` and `500`: "Nothing was downloaded." A `403 csrf_failed` asks the person
  to reload. A success is the saved file; the page does not claim that anyone received it.
- **AC-S5, no claim.** No text calls the file or the e-mail "audited", "certified" or "compliant";
  the page says that the CSV is an extract of the report and amounts are in micro-units (millionths).
- **AC-S6, no hidden failure.** The page says nothing about e-mail delivery state (v1 has no route
  for it), and does not show "sent" for a report.

## 4. Rejected

- **A new table for deliveries.** `chat_deliveries` already holds the claim-as-attempt rule, the
  expiry and the destination re-check, and 0102 shows the way to a new kind.
- **Sending the e-mail to any typed address, or to every member.** Typed addresses skip the mailbox
  check. Members did not ask for it. The verified destination, set by an admin, already exists.
- **Rows or names in the e-mail.** A forwarded e-mail would carry them. The link is enough.
- **A server-side PDF.** F3 §8 item 3 decided the browser's print, and a PDF renderer on the server
  adds a dependency and an attack surface for no new information.
- **Resending an `unknown` e-mail.** Rule 5, and a second copy is a second disclosure.
- **A backlog of missed weeks.** One e-mail per week is the promise; a flood after downtime is
  noise and several disclosures at once.
- **Exports as files kept on the server for later download.** A stored file is one more copy of
  tenant data with its own retention and erasure. The route builds it on request.
- **Decimal amounts in the CSV.** A spreadsheet reads them as floating point (rule 1). A person can
  divide by 1 000 000 in their own sheet.
- **Export for a `viewer`.** A viewer can read the page already, 500 rows at a time. A full copy
  of the month is a different act, and the record of it is the reason to limit who does it.
- **Streaming the file while it is recorded.** The record must exist before data leaves (§2.7).

## 5. Consequences

- A person learns of last week's `UNKNOWN`s and pending costs without opening the dashboard.
- Each weekly e-mail is a small disclosure of counts to a mailbox the org chose. It holds nothing
  that names a site, an agent or a person.
- The export is the one way to take the month's rows out in bulk; each one is recorded before it
  leaves.
- One migration for two small changes (a queue kind and a table). The counting function is shared,
  so a later change to the report changes the e-mail too, and the tests of AC-W4 pin it.
- A failed e-mail is invisible to the customer in v1. That is stated, not hidden (AC-S6).
- The queue gets its first e-mail sender. It is written for the weekly report and tested as such;
  the other kinds that name `email` stay closed until their own change.

## 6. Plan

- **C3, spec PR (docs) and contract:** spec §4.12b (the export), the `weekly_report` event in §4.15
  and the exception in §6.3b, all `planned`; the OpenAPI entries; the `export_too_large` problem;
  the contract change of §2.4 item 1, which ships before the API returns the value. This ADR's
  acceptance comes first.
- **C1 (`core`, a migration, so C4 is the gate for it):** the migration (the `weekly_report` kind,
  §2.4 items 2 to 4, the queueing functions, `report_export_events`, its erasure); the windowed
  `readMonthlyReport`; the two extra export columns; the worker job and its `email` branch; AC-W3 to W9 and AC-D1 to D7, AC-X9. Split as the
  working agreement asks: migration and functions, then the worker.
- **C2 (`core`):** the export route, the CSV writer, the mail template and the sender call, the rate
  limit, the ADR-017 §2.2 row, the e-mail provider call of §2.5, with AC-W1, W2, W7, AC-W10, AC-X1 to X8, AC-X11, AC-F1 to F6 and
  AC-D10 (with C1).
- **C8:** the screens of §3.5.

## 7. Amendment A2 (accepted 26/12/2026): the report's approval and verification states

- Status: **Accepted**. The maintainer approved both points: the report says plainly when
  Levyrail's own check did not match, and when an approval lost its validity, and counts each apart
  (levyrail-ops #5 8093545582). Beyond the two points, this text decides three details: an `ALLOW`
  action that ends `INVALIDATED` or `EXPIRED` is `null`; a request withdrawn before any decision is
  `null`; one approved and then withdrawn stays `approved`. Raised by the Fable audit, round 2, area 18
  (findings F8-1 and F8-2, levyrail-ops #2 8093284053).
- Changes: `GET /v1/report` (spec §4.12): one row field gains two values, one row field and three
  totals are new. The export (§2.7) and the e-mail (§2.2) carry them. This is a change of the
  report's meaning, so it comes here first (hard rule 8). No receipt, no signature and no public
  page changes.

### 7.1 Why

- **F8-1.** A success that Levyrail's own independent read contradicted (execution `SUCCEEDED`,
  verification `FAILED`) reads in the report exactly like an unchecked success:
  - the row says `outcome SUCCEEDED` with the evidence level of where the outcome came from;
  - the totals count it as succeeded;
  - neither the CSV nor the e-mail says the read failed.
- **F8-2.** The row's `approval` reads only the person's decision:
  - an approval that was later `INVALIDATED` (hard rule 4) reads `approved`, with no outcome, and is
    counted in `approved_by_person`;
  - a `REQUIRE_APPROVAL` action that expired with no decision reads `null`, which the spec defines
    as "no person was needed".

### 7.2 Decision

1. **`approval`** is `approved`, `refused`, `waiting`, `invalidated`, `expired` or `null`. The
   authorization's end state is read first, then the decision.
   - `invalidated`: a person was needed or decided, and the authorization ended `INVALIDATED`
     (hard rule 4), whether or not a person had approved.
   - `expired`: a person was needed or decided, and the authorization ended `EXPIRED`, decided or
     not. This covers an approval offer that expired before dispatch.
   - `null`: no person was needed, so an `ALLOW` action that ends `INVALIDATED` or `EXPIRED`
     (an authorization that expired before dispatch) is `null`. A
     request withdrawn (`CANCELLED`) before any decision is also `null`. A request approved and then
     withdrawn stays `approved`.
   - The words of every surface (the page, the CSV, the e-mail) say the action did not run on this
     approval; they do not say whether a person answered. `invalidated` also covers a request still
     waiting, and `expired` an approved offer that ran out before dispatch.
2. **`verification`** is new on every row: `VERIFIED`, `FAILED`, `UNKNOWN` or `NOT_CHECKED`. It is
   the action's verification state at the report's snapshot, in the receipt's words. It is never
   null, since every action has one.
   - A success whose read failed is `outcome SUCCEEDED` with `verification FAILED`, never merged into
     one word.
   - `evidence_level` keeps its meaning: where the outcome came from.
3. **Totals:**
   - `approved_by_person` counts only rows whose `approval` is `approved`;
   - new `invalidated` and `expired` count those rows;
   - new `verification_failed` counts the month's actions whose verification is `FAILED`. It is a
     part of `succeeded`, not next to it: only a `SUCCEEDED` action has a verification state other than
     `NOT_CHECKED` (`actions_verification_needs_execution`, migration 0028).
   - The other totals are unchanged.
4. **Export (§2.7).** The CSV adds one column, `verification`, after `evidence_level`. `approval`
   cells may hold the two new values. The safe-cell rules of §2.8 apply unchanged.
5. **E-mail (§2.2).** The e-mail has figures, not rows. The three new totals are added when they are
   not zero. `verification_failed` is a line right under "Ended SUCCEEDED": "of these, Levyrail's
   read did not match".
6. **One count, three outputs.** The counting function stays shared: the page, the CSV and the
   e-mail read the same values (AC-W4).

### 7.3 Compatibility and order

- `MonthlyReport` is strict, and the API checks its own answer with it
  (`apps/api/src/routes/report.ts`). So in C3's contract PR the new row field and the three totals
  are **optional** (absent, never `null` in their place), as `public_id` still is. They become required in
  the PR that fills them (C1's count with C2's route).

- `/v1/report` and its export are session routes for the dashboard. They are not in the v1 freeze,
  and no SDK reads them.
- A client that rejects an unknown `approval` value must update, so the dashboard ships with the
  route (C8, C5).
- Older months are counted again at each read, so no stored row is rewritten (rule 3).

### 7.4 Acceptance tests (red before, green after)

Real PostgreSQL, two orgs, two sites.

1. A dispatched success whose independent read failed: `outcome SUCCEEDED`,
   `verification FAILED`, and counted in `verification_failed`. The CSV row and the e-mail say so.
2. An approval later invalidated: `approval invalidated`, counted in `invalidated`, not in
   `approved_by_person`.
3. A `REQUIRE_APPROVAL` action expired undecided, and one approved whose offer expired before
   dispatch: both `approval expired`, counted in `expired`, not in `approved_by_person`.
4. An `ALLOW` action: `approval null`, also when it ends `INVALIDATED` or `EXPIRED`. A request withdrawn before
   any decision: `null`.
5. The other org's actions change none of the figures.

### 7.5 Owners and gates

- **C3** (gate C14): this text, spec §4.12 and §4.12b (`planned` lines), the contract (`ReportRow`, `ReportTotals`).
- **C1** (gate C14): the counting function and its tests (the red test of F8-1 and F8-2 is in the
  finding).
- **C2** (gate C14): the CSV column and the e-mail lines.
- **C8 and C5:** the report page.
