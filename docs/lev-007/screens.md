# LEV-007 connect WordPress screens

Follow the [LEV-005 screen conventions](../lev-005/dashboard-screens.md) and
[ADR-002](../adr/ADR-002-dashboard-stack.md). Use the React + Vite TypeScript SPA, generated
OpenAPI client and same-origin secure HTTP-only session cookies with CSRF on writes. The API
checks effective org, client, site and operation permissions on every request. Scope changes
clear cached private data and discard late responses. Site management is for an authorized
org admin or delegated client site manager. Connection and pool status can be shown separately
to client readers with explicit site-read permission.

For each case seed two tenants and two sites, A/A1 and B/B1, with distinct technical users,
Application Passwords, drafts and authorized site managers.

## Add a site

- **Purpose and scope.** A site manager connects a WordPress site to the selected client.
- **Data and API.** Proposed for Claude: POST /v1/clients/{client_id}/sites – display label,
  HTTPS base URL, technical username and Application Password; site ID, onboarding state and
  credential set date. Secrets are write-only from the browser and stored server-side encrypted
  behind a credential reference.
- **Actions.** Confirm the client and URL before saving. Onboarding can start a connection
  check and automatic pool setup. Save does not publish a post. Require HTTPS everywhere. A
  local site uses the development HTTPS proxy and trusted dev CA under
  [ADR-001b](../adr/ADR-001b-local-https-sites.md); there is no UI bypass for HTTPS or address checks.
- **States.** Empty form; saving prevents duplicate submission; show safe URL or connection
  validation messages and preserve only nonsecret input; denial hides saved site details.
- **Test.** Add A1 under A, reject HTTP and invalid HTTPS, and verify the ADR-001b local HTTPS
  case only in development. An A manager submitting B's client cannot add or validate a site there.

## Technical account and credential rotation

- **Purpose and scope.** A site manager supplies or replaces the technical username and
  Application Password. The initial pair is entered once. When saved, the page shows only
  “set on <date>” and the Rotate action.
- **Data and API.** Proposed for Claude: GET /v1/clients/{client_id}/sites/{site_id} – label,
  base URL, onboarding state and credential presence/set date only.
- **Data and API.** Proposed for Claude: POST /v1/clients/{client_id}/sites/{site_id}/credentials/rotate –
  replacement technical username and Application Password; set date and rotation status.
- **Actions.** Confirm the exact site and that future checks and writes will use the replacement.
  Clear the secret inputs when a submission ends or the user leaves the form. Keep secrets and
  references out of responses, browser storage, shared state, telemetry and errors. If replacement
  is rejected, show whether the old credential remains active. Revoking a previous password at
  WordPress is a separate operation, and the screen indicates when it remains necessary.
- **States.** No credential shows a setup action; loading never shows stale metadata; safe failure
  offers re-entry; denied users see neither credential metadata nor rotation controls.
- **Test.** Rotate A1 and verify B1 still uses its own credential. Check that subsequent reloads,
  failed rotation and a delayed response during an A to B switch reveal no username or password.

## Connection check

- **Purpose and scope.** Site managers run checks. Authorized site readers see the latest
  timestamped result for their client/site.
- **Data and API.** Proposed for Claude: POST /v1/clients/{client_id}/sites/{site_id}/connection-checks –
  site target and check run ID/state.
- **Data and API.** Proposed for Claude: GET /v1/clients/{client_id}/sites/{site_id}/connection-checks/latest –
  check time and pass/fail/not checked for secure HTTPS, WordPress sign-in, publish permission
  and REST API reachability, with sanitized reason codes.
- **Actions.** Run or refresh the check. Say “Secure connection works”, “WordPress accepted the
  credentials”, “The account can publish posts” and “The WordPress REST API responds”, with
  failure or unchecked equivalents. Capability is checked without publishing a production post.
  An unchecked capability stays unchecked when evidence is unavailable.
- **States.** No check yet; running with individual pending rows; partial failure explains which
  check failed without raw HTTP bodies or headers; permission denial hides results.
- **Test.** Give A1 a failed auth check and B1 a passing check. Scope limits results and rechecks,
  delayed A1 responses cannot replace B1 status, and the publish count remains zero.

## Draft pool status

- **Purpose and scope.** Authorized site readers see whether their client has drafts available.
  A site manager can address setup problems.
- **Data and API.** Proposed for Claude: GET /v1/clients/{client_id}/sites/{site_id}/draft-pool –
  provisioning state, available and allocated counts, last update and sanitized failure reason.
- **Actions.** Refresh status. Initial connection provisions the pool automatically. A failed or
  exhausted pool shows what needs attention, with no blind retry of an ambiguous WordPress write.
  A read or refresh changes no draft.
- **States.** Distinguish no drafts from setup pending or failed. Loading never substitutes
  zero. A failure keeps the last known snapshot visibly dated, if available. Denial hides counts.
- **Test.** Deplete A1 while B1 has drafts. Counts stay site-specific and cannot be fetched with
  A's session for B1. Polling setup adds no duplicate drafts.

## Disconnect site

- **Purpose and scope.** A site manager disconnects one site from the selected client.
- **Data and API.** Proposed for Claude: POST /v1/clients/{client_id}/sites/{site_id}/disconnect –
  site target, connection outcome and any outstanding-work or reconciliation status.
- **Actions.** Confirm client, name and URL. Disconnect prevents new work and disables future
  use of the stored credential. Preserve history and existing WordPress posts. Explain the API's
  disposition of queued work and active or uncertain writes before confirmation. A write already
  sent can still complete. Reconnection requires credential setup again.
- **States.** No connected site shows an empty view; pending disables repeated confirmation;
  errors show whether disconnection is unconfirmed or blocked by active work; denied users see no
  site information or action.
- **Test.** Disconnect A1 while B1 remains connected. Check new work on A1 is refused, B1 continues,
  old A1 receipts remain scoped and an in-flight A1 write is never automatically resent.
