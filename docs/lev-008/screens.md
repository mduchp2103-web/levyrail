> **Superseded (Brief 40, 3/12/2026).** Thiết kế đề xuất này (`/v1/customers/{id}/quota`) không còn khớp với bản đã giao: hạn mức theo ngày đọc qua `GET /v1/usage`, màn hình ở `apps/web` (`/usage`). Giữ để tham khảo; không làm theo.

# LEV-008 quota and usage screens

Follow the [LEV-005 screen conventions](../lev-005/dashboard-screens.md) and
[ADR-002](../adr/ADR-002-dashboard-stack.md). Use the React + Vite TypeScript SPA, generated
OpenAPI client, same-origin secure HTTP-only session cookies and CSRF on writes. The API checks
each request against the current credential and its customer, client and site scope. The
customer quota scope is a server-owned allocation. Filtering usage by client or site does
not change that quota. Clear cached results and discard late responses on scope or identity changes.

Amounts are integer micro-unit strings with currency. Parse with BigInt or the existing exact
money formatter, including when formatting large or negative amounts. No JS number conversion
or arithmetic. A known zero may display zero. Pending amounts display “đang chờ” or “pending”.
If the API supplies a reservation, label it separately from accrued cost. All usage totals and
rows come from the cost ledger and can be compared using the same currency, window, scope and
ledger snapshot. The browser does not derive usage or remaining quota from tables or receipts.

Every case uses two customers in separate tenants (A and B) and two sites (A1 and B1), distinct
quota grants, at least one settled ledger line and at least one pending operation.

## Customer quota overview

- **Purpose and scope.** An authorized customer admin or quota reader sees that customer's
  quota, usage and headroom. An approver with client-only access receives no customer-wide
  figures unless granted explicit authority.
- **Data and API.** Proposed for Claude: GET /v1/customers/{customer_id}/quota – quota window,
  reset time, currency, limit and ledger-backed usage so far, pending state, optional
  reserved amount, remaining allowance and as-of snapshot.
- **Actions.** Refresh or open Usage for the same window. Free beta has no purchase, upgrade or
  quota override on this screen. Read actions are reversible.
- **States.** A confirmed empty ledger can show zero for known usage; initial load shows a
  placeholder; stale/error displays last successful as-of time and retry; a denied scope exposes
  no balance, limit or tenant data. A pending amount remains pending alongside any known amount.
- **Test.** Use exact micro-unit strings above Number.MAX_SAFE_INTEGER and pending usage for A1.
  Compare the displayed values with A's ledger and prove B1's costs never appear even when
  a delayed A response arrives after switching to B.

## Usage by action

- **Purpose and scope.** Authorized customer or client usage readers see actions within their
  authorized customer and optionally selected clients/sites. Receipt navigation has its own
  authorization check.
- **Data and API.** Proposed for Claude: GET /v1/customers/{customer_id}/usage/actions – authorized
  client/site and date filters, pagination cursor; action IDs, permitted labels, ledger-backed
  amounts and cost states, currency, totals and snapshot.
- **Data and API.** Proposed for Claude: GET /v1/actions/{action_id}/receipt – private receipt
  destination for users authorized to read it; coordinate with the LEV-002b route.
- **Actions.** Filter, page and open an authorized private receipt. Keep the snapshot fixed
  across pages or refresh into a new one. No irreversible action.
- **States.** Empty window shows no usage entries; loading shows no stale tenant rows;
  failure offers retry; denied queries or receipt deep links reveal no private records.
  Pending rows show pending separately from settled values.
- **Test.** Compare A1 and B1 rows, their receipt cost states and totals against the ledger at the
  same snapshot. Check late settlement and duplicate provider usage change the ledger and UI
  once. An A user following a B1 receipt link or reusing B's pagination cursor sees no B data.

## Over quota

- **Purpose and scope.** The action requester sees why their generation request was blocked
  within the active customer scope. Quota figures appear only for principals allowed to see them.
- **Data and API.** Proposed for Claude: POST /v1/workflows – agent's site and generation inputs;
  typed quota refusal, reset or next eligible time if available, and a link to authorized quota
  information. Coordinate the existing workflow route and LEV-004 generation entry point.
- **Actions.** Reflect the API's admission result before any model call. Show “Quota reached”
  and when to try again if known. Keep attempted input for a user-initiated retry in the same scope.
  Never silently replay the request. The refusal produces no model charge or metered usage.
- **States.** No quota banner before a decision; while checking show submitting without implying
  that generation started; network errors and rate limits have distinct feedback; scope denial
  omits quota details. Only a confirmed quota refusal shows this state.
- **Test.** Race two requests at A's last available unit and assert the rejected request makes
  zero model calls and adds no usage. Keep B1 eligible, confirm its usage independently and check
  an unauthorized A request involving B1 reveals no quota.
