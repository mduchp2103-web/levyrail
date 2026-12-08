# C2: the remote MCP service (`levyrail-mcp`) on staging, 8 Dec 2026

Run by C2 at 00:27Z on 8 Dec 2026 against `https://mcp.levyrail.com/mcp` (service `levyrail-mcp`, Free
plan for now) and the staging API. Service from `docs/runbook/mcp-service.md`; the check it names under
"What C2 checks after that". A throw-away account (`c2-mcp-…@example.com`) made through the
magic-link flow, with the agent key created like the dashboard does (`POST /v1/api-keys`, `kind` agent); the dashboard steps were done with that account's session and CSRF token, the agent
only had its key. No key, cookie or e-mail address of a real person is written here.

## 1. The `custom.hello` journey: PASS

| Step                                                                          | Result                                                                                                                                                                                 |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize`, `tools/list` with the agent key as Bearer                       | 200; three tools: `propose_action`, `check_budget`, `get_receipt` (`report_result` is on `main`, not yet deployed)                                                                     |
| `propose_action` `custom.hello`, payload `"Hello from my agent"`, estimate 0  | 200; `policy.decision` = `REQUIRE_APPROVAL`; the note says "A proposal is not permission"                                                                                              |
| `get_receipt` before approval                                                 | the receipt exists, `execution.status` = `NOT_STARTED`                                                                                                                                 |
| Approve in the dashboard (`POST /v1/approvals/{id}/decision`, session + hash) | 201; approver = the signed-in user                                                                                                                                                     |
| `get_receipt` after approval                                                  | `authorization.status` = `AUTHORIZED`, one event `PENDING → AUTHORIZED` by that user; `verification.status` = `NOT_CHECKED`; cost `pending` on the receipt (reserved 0, not a spent 0) |
| `check_budget`                                                                | limit 5 USD (`5000000` micro-units), spent 0, available 5000000, `blocked: false`                                                                                                      |

The agent key alone could not approve: there is no approval tool, and the decision needed the person's
session. No `custom.hello` result report was made (no execution is part of this action).

Without a key, and with a wrong key, `tools/call` answers 401.

## 2. The kill switch (steps 1–6 of `docs/runbook/staging-verification.md` §4), through the MCP: PASS

Same account, org scope. This repeats the first steps of §4 with the MCP in the path. It is **not**
step 4.7 (see §3).

1. Propose by REST: 201.
2. Switch on from the person's session (with CSRF): 201.
3. Propose by REST with the switch on: **403 `kill_switch_active`**.
4. Propose through the MCP with the switch on: tool error `kill_switch_active`, status 403,
   `retryable: false`, `outcome_unknown: false` (a refusal before anything was created is not an
   unknown outcome).
5. The agent key tries to switch it off: **403 `forbidden_scope`**.
6. Switch off from the session: 201. Propose by REST again: 201.

## 3. Not checked

- **Step 4.7 (the switch survives a restart of `levyrail-api`)**: not done. It needs _Restart_ in
  the Render dashboard with the switch on, then step 3 again. Still ⏸ in
  `docs/progress/2026-12-07-staging-evidence.md`.
- **The key must not appear in the logs of `levyrail-mcp`.** Render logs need the founder. The test
  ran from 00:26:59Z to 00:27:45Z (UTC) with the agent key whose public prefix is `lr_test_c7n96fb2`
  (the key is a throw-away of a staging account; its full value is not written here). To do: the
  founder searches the _Logs_ of `levyrail-mcp` from 00:26 to 00:28 UTC for `lr_test_c7n96fb2` and pastes what is
  found (or "nothing"), and C2 records it here. Until then this check is **not done**.
- `LEVYRAIL_MCP_TRUSTED_PROXY_HOPS` of `levyrail-mcp`: no route or log shows the addresses, so there is
  nothing to measure yet (needs C3).
- The two-minute measurement of the install path: needs the Starter plan first (the Free plan sleeps).
