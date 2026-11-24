# LEV-005 dashboard screens

This specification follows ADR-002. Map screens to generated OpenAPI client operations once LEV-002b lands. Keep API responses and credentials out of build-time configuration.

| Screen          | Data and actions                                                                                                                                                        | Scope                                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Work queue      | Pending and recent actions, site, proposed title, requester, expiry and independent status indicators. Filter by site and state and page through results.               | An authenticated user sees only clients and sites they are authorized to read.                                                         |
| Review action   | Site and post ID, exact proposed content, source version, snapshot hash, requester, expiry and prior decision. Approve or reject the displayed snapshot.                | The API checks a current human approver credential, the specific client and the submitted snapshot hash. Render proposal text as text. |
| Private receipt | Workflow ID, action target, decision actor and time, execution attempts, verifier checks, evidence source and timestamp, and metered versus pending or reconciled cost. | Authorized client readers only. Any re-verification control requires its own API permission.                                           |
| History         | Ordered action and receipt events, status changes, actor or source and timestamp. Link to action details.                                                               | Apply the same client and site scope to listing, pagination and direct links.                                                          |
| Public receipt  | Selected article and allowlisted outcome and evidence fields returned by the public projection.                                                                         | Signed-out readers only receive the selected public projection. Never fetch the private receipt for this screen.                       |

## State and tenant boundaries

- Use the selected client and site as navigation state. The server checks resource scope for each request. Clear client-scoped queries on switch and discard responses issued under the previous client.
- Handle loading, denied, missing, expired and conflict states. If an approval conflicts or expires, reload the action and require a fresh review of any updated snapshot.
- Show authorization, execution, verification and cost separately. An unverified publication remains visible as such. Display pending cost as pending, and use server-provided exact amounts for display.
- Keep the LEV-005 human approval credential on the server. Confirm the interim authentication flow against OpenAPI before wiring the screen. LEV-006 adds sign-in, membership and invitations.
- Test two clients and two sites, including a delayed response during tenant switch, a direct cross-client link and an anonymous public receipt. Use fixture data and redact private details from screenshots.
