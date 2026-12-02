# Dashboard: cancel an action from the action page

Ticket: LEV-005 (dashboard) over LEV-002 (`POST /v1/actions/{id}/cancel`, api-spec §3.3, status
`implemented`). Owner: C5, `apps/web`. Written before the code (hard rule 8).

## Why

A person who sees an action they no longer want (a wrong proposal, an agent gone wrong) has only
Reject, and Reject exists only while the action is `PENDING`. An `AUTHORIZED` action that has not
started can be stopped by cancel, and today only curl can do it. This is the safe direction: it
never lets anything run.

## Behaviour (action page `/actions/{id}`)

- **Offered only** when the page was given `cancelAction` (the prop is optional, so a caller that
  cannot cancel gets no button), when the two answers of the page agree (`consistent`, as for a decision), the
  authorization is `PENDING` or `AUTHORIZED` and the execution is `NOT_STARTED` or `QUEUED`
  (api-spec §3.3: before a worker holds the dispatch claim). Not offered otherwise, and never
  while loading.
- **Two steps.** "Cancel this action" is replaced by a confirmation ("Cancel this action? It will not
  run. This cannot be undone.") with "Confirm: cancel" and "Keep the action"; focus goes to "Keep the
  action", the safe default. Approve and Reject stay disabled while the confirmation is open. A
  double click on the first button cannot confirm, and two clicks on Confirm send one request (the
  latch of a decision).
- **One request per confirmation:** `POST /v1/actions/{id}/cancel`, no body (the optional `reason`
  is not asked in this PR). The session carries the tenant and the CSRF token (hard rule 2); the
  page sends no org, client or agent id. The page never sends it a second time by itself.
- **After the answer, accepted or refused, the action is loaded again**; the screen shows the state
  the server has, not the state the page expects.

## What the page says (each text says only what the API said)

| Answer                                                                 | Text                                                                                                                                               |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`                                                                  | "Cancelled." then the reloaded state (an already cancelled action also answers `200`, same body)                                                   |
| `409 too_late`                                                         | "Too late to cancel: the action already started or ended (too_late). Its current state is shown below."                                            |
| `404 not_found`                                                        | The reload follows; the API's 404 for the action is shown as "Not found" (there is no action left to show the notice on), and no cancel is offered |
| any other definite refusal (`isDefiniteRefusal`: 4xx with an API code) | "Cancel was refused (<code>) and did not take effect."                                                                                             |
| anything else (no answer, `5xx`, a proxy's page, `4xx` without a code) | "Your cancel could not be confirmed. The current state of the action is shown below." (never "not cancelled": hard rule 5)                         |

## Tests (`apps/web/test/cancel-action.test.tsx`), two tenants and two sites

1. Offered for `PENDING` and for `AUTHORIZED` + `QUEUED`; not for `DISPATCHING`, `SUCCEEDED`,
   `REJECTED`, `CANCELLED`, an inconsistent pair of answers, or while loading.
2. First click only opens the confirmation and sends nothing; "Keep the action" closes it with no
   request; Approve and Reject are disabled while it is open.
3. Confirm sends exactly one `cancelAction(id)` for the id on the screen, then reloads; the page
   then shows `CANCELLED` and the buttons are gone; a double click on Confirm sends one request.
4. Each row of the table above, with the exact text; after a `409 too_late` the reloaded state is
   shown; after an unconfirmed answer nothing says "not cancelled".
5. Org B's action id typed under org A's session: the API's 404 (fake), shown as "Not found".
