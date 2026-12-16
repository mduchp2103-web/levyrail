# ADR-027 — The weekly report e-mail and the audit export

- Status: **Proposed** (wave 2, weekly report and audit export)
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
  - one new route, `GET /v1/report/export` (§2.4), and one new problem code, `422 export_too_large`;
  - one new kind in the existing delivery queue, and one new append-only table for export events
    (§2.3, §2.4), written by C1.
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
- **The recipients are read again when the e-mail is claimed for sending** (§2.3). An address
  removed or disabled by then, or a destination that no longer has the event, gets nothing.

### 2.2 What the e-mail says

Only counts and money, and a link. It holds no row, no payload text, no agent name, no host or
URL, no person's name or address, and no settle note.

- **The period.** The UTC week from Monday 00:00 to the next Monday 00:00; an action belongs to the
  week of its `created_at`. The e-mail names the dates, for example "2026-12-07 to 2026-12-13
  (UTC)".
- **The counts**, with the words of spec §4.12's `totals`: proposed; approved by a person; refused
  by a person or by policy; ended `SUCCEEDED`, `FAILED` and `UNKNOWN` (never merged); still in
  progress. Of those that succeeded, how many are `verified`, `observed` and `self_reported`.
  - They come from one database snapshot, by the same function that counts a month, called with the
    week as its window (§2.3a). They are not computed again in the mail code.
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
- **Queueing.** The worker's periodic loop calls one function that queues the week just closed, for
  each org that has at least one enabled `email` destination with the event. It is idempotent, and
  each org is queued in its own transaction (rule 3), so one org's failure delays no other.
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

### 2.3a The week read

`GET /v1/report` counts a month by a database function. C1 gives that function a window (`from`
inclusive, `to` exclusive, both UTC), and the month becomes one call of it. The weekly e-mail is
another call. There is one counting function, so the e-mail and the page cannot disagree. A window
is at most 31 days, and a window that is not a whole week or a whole month is only for the tests.

### 2.4 The audit export

`GET /v1/report/export?month=YYYY-MM` returns the month's actions as one CSV file.

- **Who.** A **session** of a person of the org with the role **`admin` or above**. A key is
  `403 session_required`; a `viewer` or an `approver` is `403 insufficient_role`. ADR-017 §2.2 gets
  one line for this route (C2), and its drift test fails closed without it. The report page stays
  readable by a `viewer`; the export is a bulk copy of the rows, so it takes the higher role.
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
  - Rate limit: 10 requests per org per hour that pass the role and the query checks (a `422`
    counts), then `429 rate_limited` with `Retry-After` (C2).
- **Recorded before it is sent (rules 3 and 5).** The file is built in memory from the snapshot.
  Then one transaction inserts a row in a new append-only table `report_export_events`: `id`,
  `org_id`, `user_id` (a user of the same org, checked in the database), `month`, `rows` (the
  number of rows in the file), `created_at`. It has row-level security and a two-tenant test, and no
  update or delete. **The first byte is sent only after that commit.** If the insert fails, the
  answer is the generic `500` and no data leaves. A lost response leaves an event for a file that
  was not received, which is the safe direction. The file itself is not stored. In v1 no route reads
  the table; a view for the org is a later ADR.
- **A read with a record.** The route is a `GET` that a browser opens as a download link, so it
  carries no CSRF header, as every session `GET` of the dashboard. Nothing it returns can be read
  by another origin, and the rate limit bounds the number of events a forged link could cause.
- **Headers.**
  - `Content-Type: text/csv; charset=utf-8`;
  - `Content-Disposition: attachment; filename="levyrail-actions-YYYY-MM.csv"`, a fixed name
    with no text from the org;
  - `Cache-Control: no-store`;
  - `X-Content-Type-Options: nosniff`.

### 2.5 Safe cells (CSV)

- **The format.** RFC 4180: every field in double quotes, a `"` doubled, `CRLF` between rows, a
  header row of the column names above. UTF-8 with a byte order mark, so a spreadsheet reads it as
  UTF-8.
- **No formula runs.** A field whose first character is `=`, `+`, `-`, `@`, a tab or a carriage
  return gets a single quote `'` before it. So does a field starting with the full-width `＝`, `＋`,
  `－` or `＠`. This applies to every column. No amount, count or time can start with one of these,
  so they never change; the tests check that.
- **No hidden text and no line break inside a cell.** Every control character (`U+0000`–`U+001F`
  except tab, `U+007F`–`U+009F`, a line feed and a carriage return included) and the bidirectional
  controls (`U+202A`–`U+202E`, `U+2066`–`U+2069`) become `U+FFFD`. A cell therefore never shows other
  text than it holds, and a row is always one line. The rule is checked **before** the formula
  rule, so a field that starts with a carriage return starts with `U+FFFD` and is not quoted twice.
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
  month (§2.3a).
- **AC-W5.** A pending cost is a count with the word "pending", never `0`; an amount is never built
  from a JS number (rule 1).
- **AC-W6.** A week with no action sends an e-mail that says "no actions".
- **AC-W7, nothing else.** The text holds no host, agent name, row, address or payload text. A
  test seeds marker strings in each of those, on both orgs, and searches the whole rendered message
  (subject, plain text, headers) for them. The link is the configured dashboard origin.
- **AC-W8, the week.** An action created at `Sunday 23:59:59.999` belongs to the week that ends,
  one at `Monday 00:00:00.000` to the next. A week across two months and a week across a year end
  are counted whole.
- **AC-W9, agency.** A session bound to a client org: the e-mail of the client org reports that
  client only, and the agency org's destinations receive nothing about its clients.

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

### 3.3 The export (C2, route; C1, reads)

- **AC-X1.** Org B's session never gets org A's rows, and a month is read for the session's client
  only. A `client` or `org` parameter is `400`.
- **AC-X2.** A key is `403 session_required`; a `viewer` and an `approver` are
  `403 insufficient_role`; an `admin` and an `owner` get the file.
- **AC-X3.** More than 50 000 rows, or more than 32 MiB, is `422 export_too_large` with the number
  of rows, no body, and no event row.
- **AC-X4.** A successful export writes exactly one `report_export_events` row with the user, the
  month and the number of rows of the file, committed before the first byte is sent. A failed
  insert gives `500` and no byte (a double that fails the insert).
- **AC-X5.** The eleventh request in an hour of one org is `429` with `Retry-After`; another org
  is not limited.
- **AC-X6.** The headers are exact (§2.4) and the file name holds no text from the org.
- **AC-X7.** The rows and amounts equal the output of `GET /v1/report` for the same month, field by
  field, plus the two extra columns; no amount is computed by the export. Rows beyond the 500 that
  the report page lists are in the file.
- **AC-X8.** A month with no action gives the header row only; a month that is not `YYYY-MM` is
  `400`.
- **AC-X9, two tenants.** `report_export_events` of org A are not visible to org B, a user of
  another org cannot be written as the author, and the table refuses update and delete.

### 3.4 Safe cells (C2, the writer)

- **AC-F1.** Each starting character of §2.5, ASCII and full-width, gets the quote. A field that
  starts with a carriage return, a line feed or a tab is handled as §2.5 says.
- **AC-F2.** Control and bidirectional characters become `U+FFFD`; a line feed inside a field never
  produces a second line.
- **AC-F3.** Quotes and commas stay inside one field; a round trip through an RFC 4180 parser gives
  back the cells, apart from the replacements above.
- **AC-F4.** Amounts, counts and times are never prefixed with `'`.
- **AC-F5.** A field of the maximum length, and a field of only control characters, produce a
  well-formed file.

### 3.5 The screens (C8)

- **AC-S1, the toggle.** On an `email` destination of the notification settings, a control "Weekly
  report" with the line "Counts and costs of the previous week, sent every Monday. No names, hosts
  or rows." It is off for a new destination. On a chat destination it is not offered.
- **AC-S2, who sees it.** The toggle is saved with the existing settings `PUT`. A `403` or `400` is
  shown as given and the toggle returns to its saved value.
- **AC-S3, the export button.** On the report page, a button "Download CSV for this month". It is
  shown to an `admin` and an `owner` and not to a `viewer` or an `approver`; a server refusal
  (`403 insufficient_role`) is still shown as given if the page was stale.
- **AC-S4, the answers.** `422 export_too_large`: "This month has N rows; the limit is 50,000" (no
  file). `429`: the wait from `Retry-After`. `500`: "Nothing was downloaded." A success is the
  browser's download; the page does not claim that the file was received.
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
- **Streaming the file while it is recorded.** The record must exist before data leaves (§2.4).

## 5. Consequences

- A person learns of last week's `UNKNOWN`s and pending costs without opening the dashboard.
- Each weekly e-mail is a small disclosure of counts to a mailbox the org chose. It holds nothing
  that names a site, an agent or a person.
- The export is the one way to take the month's rows out in bulk; each one is recorded before it
  leaves.
- One migration for two small changes (a queue kind and a table). The counting function is shared,
  so a later change to the report changes the e-mail too, and the tests of AC-W4 pin it.
- A failed e-mail is invisible to the customer in v1. That is stated, not hidden (AC-S6).

## 6. Plan

- **C3, spec PR (docs):** spec §4.12b (the export) and the `weekly_report` event in §4.15, both
  `planned`; the OpenAPI entries; the `export_too_large` problem. This ADR's acceptance comes first.
- **C1 (`core`, a migration, so C4 is the gate for it):** the migration (the `weekly_report` kind,
  the claim and queueing functions, `report_export_events`); the windowed counting function; the
  two extra export columns; the worker job; AC-W3 to W9 and AC-D1 to D7, AC-X9. Split as the
  working agreement asks: migration and functions, then the worker.
- **C2 (`core`):** the export route, the CSV writer, the mail template and the sender call, the rate
  limit, the ADR-017 §2.2 row, with AC-W1, W2, W7, AC-X1 to X8 and AC-F1 to F5.
- **C8:** the screens of §3.5.
