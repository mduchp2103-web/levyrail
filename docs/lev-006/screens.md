# LEV-006 auth and membership screens

Follow [LEV-005](../lev-005/dashboard-screens.md) and [ADR-002](../adr/ADR-002-dashboard-stack.md).
Use the React + Vite TypeScript SPA and the same-origin generated OpenAPI client when Claude
publishes the operations. The API owns the secure HTTP-only session cookie, CSRF protection for
writes (including auth entry points), current identity, membership and per-request authorization.
The browser holds no session bearer token. Scope in URLs and selections identifies the requested
resource. The API derives authority from the session and current membership.

For every case below seed organizations A and B, separate clients and WordPress sites A1 and B1.
Give A an additional client or site wherever needed to exercise intra-org boundaries. Include
an org admin, a client-scoped approver and a user with memberships in both organizations.

## Sign-up

- **Purpose and scope.** A signed-out person creates their own account. Any initial organization
  membership is provisioned by the server; joining an existing client uses its invitation.
- **Data and API.** Proposed for Claude: POST /v1/auth/sign-up – email, password, display name
  and optional new organization name; next step and session state.
- **Actions.** Submit once. Explain the next step after creation. This form grants no rights to a
  user-entered organization or client ID.
- **States.** Empty form with field labels; pending submit with form locked; inline validation or
  generic account-setup failure; when enrollment is disallowed, explain that sign-up is unavailable.
- **Test.** A new A account sees no B clients or site B1. A submitted B target grants no membership.

## Sign-in

- **Purpose and scope.** A signed-out account holder starts a session and continues to an
  authorized destination.
- **Data and API.** Proposed for Claude: POST /v1/auth/sign-in – email and password; session and
  next-step status. Session bootstrap is described below.
- **Actions.** Submit credentials and discard the password after submission completes. Honor an
  internal return link only after the API verifies access. No irreversible action.
- **States.** Empty form; busy indicator; generic sign-in error; show an access-denied view for
  a return target the new session cannot open.
- **Test.** Sign in as A after following a B1 link. A1 remains accessible and no B1 data appears.

## Sign-out

- **Purpose and scope.** An authenticated user ends their current browser session from any org
  or client view.
- **Data and API.** Proposed for Claude: POST /v1/auth/sign-out – current session and CSRF context;
  result confirming that the session ended.
- **Actions.** End the server session, clear private queries and pending responses, then return to
  sign-in. Re-authentication is required to recover access. Confirm separately only if an
  unsaved screen edit would be lost.
- **States.** Hidden when signed out; pending while ending the session; retry if revocation is
  unconfirmed; an already expired session clears local state and shows sign-in.
- **Test.** Sign out with requests for A1 and B1 in flight. Browser back and late responses reveal
  neither site's data.

## Session expiry

- **Purpose and scope.** A user whose session expires loses access to private views and can
  sign in again.
- **Data and API.** Proposed for Claude: GET /v1/session – user display name, authorized
  memberships, session expiry or unauthenticated result.
- **Actions.** Clear identity, private data and pending requests on a confirmed unauthenticated
  response. Offer sign-in and retain only a safe internal return route. Never automatically
  resubmit a write after re-authentication.
- **States.** No session opens sign-in; bootstrap loads without showing cached data; a transport
  error offers retry; an active session with insufficient scope shows access denied.
- **Test.** Expire A's session during an approval at A1. Sign in as B and confirm the old approval
  is never replayed, A1 cannot be opened, and B1 loads normally.

## Organization and client switcher

- **Purpose and scope.** Signed-in users navigate only the orgs and clients allowed by their
  current memberships. An invited approver sees their assigned client.
- **Data and API.** Proposed for Claude: GET /v1/me/memberships – org and client IDs and labels,
  membership roles and effective permissions for navigation.
- **Actions.** Selecting a scope clears scoped queries, filters and in-flight writes or reads
  from the visible view. Discard late responses from the previous context even if abort fails.
  An in-flight mutation may still finish on the server in its original scope. No irreversible
  action. Revalidate the selected scope before displaying resources.
- **States.** No memberships shows an empty view; loading hides private data; failed fetch offers
  retry; removed or denied scope clears its selection and data.
- **Test.** Delay A1's receipt while switching to B1 and back. Check cache clearing across org,
  client and identity changes, including an A-only approver opening a second A client's URL.

## Members list

- **Purpose and scope.** An org membership admin sees members in the authorized org. A delegated
  membership admin, if supported, sees only their authorized client. Approval permission alone
  grants no directory access.
- **Data and API.** Proposed for Claude: GET /v1/orgs/{org_id}/members – member IDs, display names,
  roles, client grants, membership status and cursor; optional client filter under server scope.
- **Actions.** Filter and page through the list, then open Invite or Remove if allowed.
- **States.** Empty list offers Invite to eligible admins; loading clears old rows on scope
  change; error offers retry; access denied exposes no rows or counts.
- **Test.** Page A's members while switching to B1, request another org's cursor, and check that
  client A's approver cannot list B's or an unassigned A client's members.

## Invite an approver

- **Purpose and scope.** An authorized membership admin invites a person to approve for exactly
  one client in the current org.
- **Data and API.** Proposed for Claude: POST /v1/orgs/{org_id}/clients/{client_id}/invitations –
  recipient email and approver role; invitation status and expiry.
- **Actions.** Confirm recipient, client and role before sending. Once delivered, the email
  cannot be recalled. Issuing the invitation grants access only after successful acceptance.
- **States.** Empty until the recipient and client are set; submitting disables repeat sends;
  invalid or conflicting invitations show recovery options; denied scope disables submit and
  reveals no recipient membership details.
- **Test.** A admin can invite to the A1 client. Trying the B1 client ID issues no invitation.
  Accepting the A invitation confers approval for its client only.

## Accept an invitation

- **Purpose and scope.** An invited person accepts the specific client and approver role using
  the intended verified identity. A signed-out recipient authenticates before acceptance.
- **Data and API.** Proposed for Claude: POST /v1/invitations/preview – opaque invite token;
  permitted org/client labels, role, validity and authentication requirement.
- **Data and API.** Proposed for Claude: POST /v1/invitations/accept – opaque invite token under
  the verified identity; granted membership or expired/used result.
- **Actions.** Show scope before asking for confirmation. After success consume the invitation,
  refresh memberships and open the newly accessible client. Keep the token out of analytics,
  logs and persistent browser storage, and remove it from the address bar after capture.
- **States.** Missing or expired link offers a replacement through the inviter; loading hides
  details; a failed accept shows retry when safe; a wrong identity or denied invite reveals
  no client details and offers sign-in as the intended account.
- **Test.** Use A's invite while signed in as B, then accept under the intended account and try
  to reuse it. Check A1 approval access and denial for B1 and other A clients.

## Remove a member

- **Purpose and scope.** An authorized admin removes a selected org membership or a specific
  client grant within their authority.
- **Data and API.** Proposed for Claude: DELETE /v1/orgs/{org_id}/members/{member_id} – explicit
  grant scope to revoke and updated membership outcome; effective access and last-owner conflict.
- **Actions.** Confirm the member, exact scope and loss of access before removal. Server revokes
  future access under the affected grant. Restoring it requires a new grant. Prior audit
  history remains. Refresh list and effective permissions after success.
- **States.** No eligible member shows an empty selection; pending locks the confirmation;
  a conflict or failed request refreshes state before retry; permission denial clears member
  details and mutation controls.
- **Test.** Revoke A1 access and verify the former member's open A1 tab and next approval are
  denied. Their separate B1 membership still works. Attempt to remove a B member from A.
