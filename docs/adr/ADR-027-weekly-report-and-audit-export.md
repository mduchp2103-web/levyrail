# ADR-027 — The weekly report e-mail and the audit export

- Status: **Proposed** (wave 2, weekly report and audit export)
- Date: 2026-12-16
- Ticket: wave 2 · hard rules 1, 2, 3, 5, 7, 8, 10 and 16
- Follows:
  - spec §4.12 (`GET /v1/report`, the month counted by the database in one snapshot);
  - `docs/debut/f3-whitelabel-report-spec.md` (the report page; §8 item 3: the PDF is the
    browser's "Save as PDF");
  - spec §4.15 (notification destinations and the e-mail check);
  - ADR-017 (roles).
- Changes:
  - one event, `weekly_report`, for `email` notification destinations (§2.1);
  - one route, `GET /v1/report/export` (§2.4);
  - one problem code, `422 export_too_large`;
  - two tables, written by C1 (§2.3, §2.5).
  - No receipt meaning. Neither the e-mail nor the file is a receipt, an invoice or a signed
    record.
- Owners of the code that follows (§5): C3 (spec and contract), C1 (the reads, the tables, the
  worker job), C2 (the route, the mail sender and its template, rate limits), C5 (the dashboard).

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

- The recipients are the org's **`email` notification destinations** (spec §4.15) whose `events`
  include the new event **`weekly_report`** and which are `enabled`. Nothing else: no address typed
  for the report alone, no user list, no agency client.
  - An address reaches that list only through the existing e-mail check: its mailbox opened the
    link and a person pressed the button.
  - Then an `admin` or `owner` put it in the settings (ADR-017 §2.2, `PUT /v1/notifications/settings`).
    Every change is already recorded as a settings event.
- `weekly_report` is accepted on `email` destinations only. On a `telegram` or `slack` destination
  it is `400 validation_failed`, as today for any destination out of form.
- It is **off** until a person turns it on. No org gets it by default.
- **The recipients are read again when the e-mail is sent**, in the send job's transaction. An
  address removed, disabled or no longer `verified` by then gets nothing, and the delivery is
  recorded `skipped`.

### 2.2 What the e-mail says

Only counts and money, and a link. It holds no row, no payload text, no agent name, no host or
URL, no person's name or address, and no settle note.

- **The period.** The UTC week from Monday 00:00 to the next Monday 00:00. It is sent on the
  Monday after.
- **The counts** of spec §4.12's `totals` for that week, from one database snapshot, with the same
  words: proposed; approved by a person; refused by a person or by policy; ended `SUCCEEDED`,
  `FAILED` and `UNKNOWN` (never merged); still in progress. Of those that succeeded, how many are
  `verified`, `observed` and `self_reported`.
- **The cost** per currency:
  - metered and reconciled amounts, as decimal text for reading, rounded only for display (rule 1);
  - the number of actions whose cost is pending, as a count with the word "pending", never `0`
    (rule 7).
  - x402 payments are not in it: they are self-reported in the asset's own units (spec §4.12).
- **A link** to the dashboard's report page. It needs a sign-in, so the link alone shows
  nothing.
- **A week with no action** still gets the e-mail, saying "no actions". A missing e-mail must never
  read as a quiet week.
- No word says "verified", "audited" or "compliant" beyond the receipt's evidence words (rule 10).
  The footer names the setting that sends it, with the path to turn it off in the dashboard.

### 2.3 Sending once, never twice (rules 3 and 5)

- **A table `weekly_report_deliveries`** (C1): `org_id`, `destination_id` (same org, checked in
  the database), `week_start`, `state`, `attempted_at`, `provider_message_id`.
  - `state` is `queued`, `sending`, `sent`, `failed`, `skipped` or `unknown`.
  - Unique `(org_id, destination_id, week_start)`, so there is at most one e-mail per address per
    week.
  - RLS on; two-tenant test (rule 2).
- **The job.** A worker job queues the week's rows on Monday, in one transaction per org with its
  outbox row (rule 3). The sender then:
  1. sets the row `sending` and commits **before** calling the mail provider (rule 5);
  2. on the provider's acceptance: `sent`, with its message id;
  3. on a definite refusal: `failed`;
  4. on a timeout, a lost answer or a `5xx`: `unknown`.
- **An `unknown` is never resent automatically,** since a second e-mail is a second disclosure.
  It is shown to the org's `admin` in the settings; next week's e-mail does not depend on it. If
  the provider accepts an idempotency key, the row's id is sent as one, but the rule above holds
  either way.
- Each org is its own job: one org's failure delays no other org, and a retry of org A's job
  never reads org B's destinations (two-tenant test).

### 2.4 The audit export

`GET /v1/report/export?month=YYYY-MM` returns the month's actions as one CSV file.

- **Who.** A **session** of a person of the org with role `viewer` or above, the same as
  `GET /v1/report`. A key is `403 session_required`.
- **What.**
  - The client is the one the session is bound to (spec §6.3a), never one from the query (rule 2).
  - The query is closed: `month` only, else `400 validation_failed`.
- **The rows are §4.12's `rows`, all of them** (not 500), from one database snapshot, newest
  first. They have the same fields, flattened into these columns:
  - `action_id`, `created_at`, `type`, `target`, `agent_name`;
  - `policy_decision`, `approval`, `outcome`, `evidence_level`, `settled_by_customer`;
  - `cost_state`, `cost_amount_micros`, `cost_self_reported_micros`, `cost_currency`.
  - Two more columns: `policy_version` and `matched_rules` (the rule ids joined by a space), which
    the receipt already shows (spec §4.9).
  - The settle note is not exported, as it is not shown (spec §4.12).
- **Money stays an integer.** Amounts are the micro-unit integer strings of the API, never decimals
  (rule 1). An unknown cost is an empty amount with `cost_state` `pending`, never `0` (rule 7).
  Times are RFC 3339 in UTC with milliseconds.
- **Bounded.**
  - At most 50 000 rows. A month with more is `422 export_too_large` `{ "rows": <n> }`, and
    nothing is sent.
  - A length cap on every text field (the API's own caps) bounds the file's size.
  - Rate limit: 10 exports per org per hour (C2), then `429` with `Retry-After`.
- **Recorded.** Each export is an event of the org in the same transaction as its read (rule 3):
  who, when, which month and how many rows (C1 names the table), so a later reader can see that
  the data left. The file itself is not stored.
- **Headers.**
  - `Content-Type: text/csv; charset=utf-8`;
  - `Content-Disposition: attachment; filename="levyrail-actions-YYYY-MM.csv"`, a fixed name
    with no text from the org;
  - `Cache-Control: no-store`.

### 2.5 Safe cells (CSV)

- **The format.** RFC 4180: every field in double quotes, a `"` doubled, `CRLF` between rows, a
  header row of the column names above. UTF-8 with a byte order mark, so a spreadsheet reads it as
  UTF-8.
- **No formula runs.** A field whose first character is `=`, `+`, `-`, `@`, a tab or a carriage
  return gets a single quote `'` before it. So does a field starting with the full-width `＝`, `＋`,
  `－` or `＠`. This applies to every column. No amount, count or time can start with one of these,
  so they never change; the tests check that.
- **No hidden text.** Any other control character (`U+0000`–`U+001F` except tab, `U+007F`–`U+009F`)
  and the bidirectional controls (`U+202A`–`U+202E`, `U+2066`–`U+2069`) become `U+FFFD`. A cell
  therefore never shows other text than it holds.
- The CSV writer is one function with its own tests (§2.6). No library writes the file.

### 2.6 Tests

1. **The weekly e-mail** (C1 and C2, with two tenants and two sites, rule 16):
   - only `enabled` `email` destinations with `weekly_report` and a `verified` address of that org
     receive it;
   - an address removed or disabled between queueing and sending gets nothing (`skipped`);
   - `weekly_report` on a chat destination is `400`;
   - the counts equal `GET /v1/report`'s totals over the same window;
   - a pending cost is a count, never `0`;
   - a week with no action sends "no actions";
   - the e-mail's text holds no host, agent name, row or address (a test seeds those with marker
     strings and searches the rendered text for them).
2. **Delivery** (C1, worker):
   - a second run of the job for the same week sends nothing new;
   - a timeout leaves `unknown` and is not resent;
   - org A's job failing delays no other org and never reads org B's destinations;
   - the row is `sending` and committed before the provider is called.
3. **The export route** (C2, two tenants):
   - org B's session never gets org A's rows;
   - a key is `403`;
   - a month with more than 50 000 rows is `422` and sends no body;
   - the export is recorded;
   - the rate limit holds;
   - the headers are exact.
4. **Safe cells** (C2, the writer):
   - each starting character of §2.5, ASCII and full-width, gets the quote;
   - control and bidirectional characters become `U+FFFD`;
   - quotes, commas and line breaks stay inside one field;
   - a round trip through an RFC 4180 parser gives back the cells;
   - amounts and times are never quoted with `'`.
5. **Money** (C2): amounts are integer strings equal to the route's, and no row's amount is
   computed by the export.

## 3. Consequences

- A person learns of last week's `UNKNOWN`s and pending costs without opening the dashboard.
- Each weekly e-mail is a small disclosure of counts to a mailbox the org chose. It holds nothing
  that names a site, an agent or a person.
- The export is the one way to take the month's rows out in bulk; each export is recorded.

## 4. Rejected

- **Sending the e-mail to any typed address, or to every member.** Typed addresses skip the mailbox
  check. Members did not ask for it. The verified destination, set by an admin, already exists.
- **Rows or names in the e-mail.** A forwarded e-mail would carry them. The link is enough.
- **A server-side PDF.** F3 §8 item 3 decided the browser's print, and a PDF renderer on the server
  adds a dependency and an attack surface for no new information.
- **Resending an `unknown` e-mail.** Rule 5, and a second copy is a second disclosure.
- **Exports as files kept on the server for later download.** A stored file is one more copy of
  tenant data with its own retention and erasure. The route builds it on request.
- **Decimal amounts in the CSV.** A spreadsheet reads them as floating point (rule 1). A person can
  divide by 1 000 000 in their own sheet.

## 5. Plan

- **C3, spec PR (docs):** spec §4.12a (the export) and the `weekly_report` event in §4.15, both
  `planned`; the OpenAPI entries. This ADR's acceptance comes first.
- **C1 (`core`):**
  - the migration (the deliveries table, the event value, the export event);
  - the week read and the export read;
  - the worker job with tests 1 and 2.
- **C2 (`core`):** the export route, the CSV writer, the mail template and sender call, the rate
  limit, with tests 1, 3, 4 and 5.
- **C5:** the `weekly_report` toggle on an `email` destination; the export button on the report page.
