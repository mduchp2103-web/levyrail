# LEV-012 spec: reading a generic (delegated) action

Status: for review (C4). Owner: C1. No migration, no contract change: `ActionStatusV1` and
`ActionReceiptV1` already have one shape for a CMS and a generic target
(docs/api-spec-v1.md §3.1, §3.2, §4.9; ADR-007 §2.2).

## 1. What changes

`GET /v1/actions/{id}` and `GET /v1/actions/{id}/receipt` answered the generic 404 for an action
whose target is `generic`, "until the delegated routes ship". They have shipped (propose, token,
result: §4.1 to §4.3), so a customer who proposes a delegated action could not read its state or
its receipt. From this change both routes serve a generic action exactly as they serve a CMS one.

## 2. Rules

1. Visibility is unchanged (§1.4): an agent key sees the actions of its own agent, a human key
   every action of its org. Another tenant's key, another agent's key and a malformed id get the
   **same generic 404** as an id that does not exist, byte for byte. Tenant scope comes from the
   key only (hard rule 2).
2. The status of a generic action has `workflow_id`, `site_id` and `post_id` `null`, the three
   axes, `snapshot_hash`, and `evidence_level` as stored: `null` before a result,
   `self_reported` after the customer's report, `verified` only after an independent read
   passed (hard rule 6). The route computes nothing.
3. The receipt has `target: { "kind": "generic" }`, the stored snapshot, the approval (if any),
   no publish attempts, the event history, the verification section and the sections of items
   4 to 6. All of it is read in one read-only REPEATABLE READ snapshot, with the ownership check.
4. `execution.token`: `null` before a token; else `issued_at`, `expires_at` and `state`:
   `redeemed` when a report consumed it (on time or late), else `revoked` when a kill switch
   revoked it, else `expired` when `expires_at` has passed on the **database clock** (the clock
   the database itself judges expiry by, migration 0053), else `live`. The token string and its
   hash are never read.
5. `execution.report`: `null` before a report; else `outcome`, `late`, `external_action_id` and
   `reported_at` of the one stored report.
6. Cost (hard rule 7): one line of kind `action`, from the action's own `action` operation, in
   **the currency of that operation** (a delegated action has no workflow, so the receipt has
   no other line and takes that currency). The estimate and the hold are labelled
   `customer_estimate`.
   - `RESERVED` / `PENDING`: `amount` is pending and names the held figure; the total is
     pending. Nothing held is shown as 0.
   - `METERED`: `amount` = `metered` = the exact sum of the metered entries (one per reported
     item; an empty report meters 0), labelled `customer_reported`, or `operator_decision` when
     an operator settled an unknown outcome. An `overage` entry is the excess of the same money
     and is not added.
   - `RELEASED`: nothing was spent; `amount` is not applicable.
   - `reconciled` is always not applicable: an action has no billing source. An adjustment or a
     reconciled entry on an action operation, or any other status, is `500 internal`: no line
     is made up.
   - An action row from before the hold was recorded (no operation) keeps the line
     `NOT_APPLICABLE` / `action_hold_not_recorded`.
   - A proposal the policy denied never held anything (ADR-007 §2.6): `NOT_APPLICABLE` /
     `denied_nothing_held`.
   - Not in this change: the `duplicates` list of the line. The stored report keeps the id of a
     duplicate item but not its amount, and the contract needs the amount; it needs a column
     (migration) and comes after the debut.
7. The receipt is checked against `ActionReceiptV1` before it is sent; a row the contract cannot
   express is `500 internal`, never a partial receipt (unchanged).

## 3. Tests (red before the code)

`apps/api/test/actions-read-generic.test.ts`, tenants A and B, two agents in A:

1. Proposed and allowed (both tenants): status and receipt are `200` for the agent and for a
   human of the org; both parse with the contract; the target is generic; no token, no report;
   the line is `RESERVED` with the held figure and the total is pending.
2. Token, then result: with the token the receipt shows `DISPATCHING`, a `live` token and a
   `PENDING` line; after the report `SUCCEEDED`, `evidence_level: "self_reported"`, not
   `VERIFIED`, the token `redeemed`, the report, and the line `METERED` at the exact sum of the
   two items; B's receipt has none of A's figures.
3. Waiting for approval: the receipt shows `PENDING` and no approval; after the decision it
   shows the approval bound to the snapshot hash. A cancelled action shows a `RELEASED` line and
   a total of 0.
4. Not yours: B's agent and human, and A's other agent, get the 404 of a missing id on both
   routes, with the same body; a key without the scope gets `403 forbidden_scope`.

## 4. Merged tests this changes (hard rule 9)

Two merged tests pin the old 404 and go red with this change. They are not edited without
approval:

- `apps/api/test/actions-read-v1.test.ts`, the last assertion of "null workflow, site and
  post; a generic target …" (`expect(res.status).toBe(404)`): becomes `200`.
- `tests/critical/generic-actions.test.ts` (C4's area), "its own agent gets the generic 404 of
  a missing id on status and receipt": C4 rewrites it; the cross-tenant case stays as it is.
