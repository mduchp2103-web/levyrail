# Debut feature 5: sandbox and replay

Status: **founder decisions recorded (§8, 5 Dec 2026).** Owner: C2 (web, and the API
route if C3 agrees). The decision function is C1's (`packages/actions-core`), the route contract
is C3's. No code before this spec is agreed and not before the staging check of 7 Dec (founder,
#278 7425398621), hard rule 8.

"Replay" is used in the API for an idempotent resend (api-spec §1.6). This feature is **not that**:
here it means _re-deciding past actions under a different policy_.

## 1. What this is (decided, §8 item 1)

Two things a new customer needs before they trust a policy with a real agent:

- **Replay (policy preview).** A person edits a draft policy and asks: "what would this policy have
  done to the actions of the last 7 / 30 days?" Levyrail reads the stored snapshots, evaluates the
  **draft** with the same function that decides a proposal (`evaluatePolicy`), and shows, per
  action, the decision then and the decision under the draft, and how many change
  (ALLOW → REQUIRE_APPROVAL, REQUIRE_APPROVAL → DENY, …). **Read-only: nothing is written, no
  action changes, no approval is invalidated, no budget moves.**
- **Sandbox (a place to try).** A way to run the whole flow (propose, approve, token, report,
  receipt) without real effect: a **sandbox key** whose actions are marked `sandbox`, never touch
  the customer's real Levyrail budget, never reach a real managed target (managed mode uses the
  WordPress fake `packages/wordpress-fake`), and appear in the dashboard under a clear "SANDBOX"
  label. **What sandbox promises:** no Levyrail budget and no managed side effect. It does **not**
  stop a delegated customer from making a real call: in delegated mode the customer executes
  (ADR-007), and Levyrail only issues the token and records the report. What the token and
  report flow do for a sandbox action (for example: a token is issued, the report is accepted, the
  receipt says `sandbox`) is an open point for C1/C3 and the ADR of §3. The onboarding sample
  (ADR-005 §2.2) is **not** a sandbox: it proposes a real `http.request` against the real sample
  budget. `lr_test_` keys (ADR-005 §2.9) only mean "not production"; the sandbox flag is a
  separate property, and the two must not be conflated in the UI or the docs.

## 2. Replay: rules (version 1)

- Inputs: a draft policy document (the same JSON the publish screen sends, validated by the same
  contract) and a period (last 7 or 30 days). Actions of the org only, newest first, at most 500
  (a visible "more actions exist" line beyond).
- Per action the function gets a `PolicyInput` **rebuilt from the stored rows, per adapter**: a
  generic action's snapshot holds the action type, target and estimate; a managed
  `cms.publish_post` snapshot holds site, post, draft, title and content only, and its live
  input was built at propose time (`estimate: not_applicable`, `target` from the site's base URL,
  `propose.ts` `siteTarget`). The rebuild must therefore be **one shared function in actions-core**
  (`policyInputFor(action)`, C1) used by both the propose path and the preview, so the two cannot
  drift. Known approximation: a site's base URL may have changed since the action was proposed.
- The clock `now`: the live policy reads the database's `clock_timestamp()` inside the decision
  savepoint, which can differ slightly from `actions.created_at`. The preview uses `created_at`
  (a `time_utc` window edge can therefore flip an action by a few milliseconds). Stated in the
  preview text; if C1 prefers exactness it stores the evaluation time on the action.
- The answer lists: action id, type, decision recorded then, decision under the draft, matched
  rule ids; and totals by (then → now), which also give the net change in `REQUIRE_APPROVAL` (count under the draft minus count then; §8, decision 4). An action whose snapshot cannot be read by the draft's
  contract is reported as `unreadable` (the live rule, ADR-008 §2.3, would `DENY`), never skipped.
- A cost the policy cannot read (`estimate` unknown) is `unknown` for a cost condition and is
  decided as the policy engine decides it (ADR-008 §2.3), the same function, not a copy.
  An undo that the draft would allow is `REQUIRE_APPROVAL` here too (ADR-020 §2.4).
- The result states plainly: "A preview. It changes nothing and does not predict what agents will
  propose next."

## 3. Sandbox: rules (version 1)

- Needs a migration (C1) for a `sandbox` flag on keys and actions and a guard that a sandbox key
  cannot create a budget hold on a real budget (a separate sandbox budget row or no hold, C1
  decides); a real key cannot act on sandbox rows and the reverse; every table gets RLS and the
  two-tenant test as always. **This is the larger half**: if the debut date is tight, §2 ships
  first and §3 moves to after the debut (§8, decision 3).
- A sandbox action's receipt says `sandbox` in a new field and the web page labels it. The
  contract change is an ADR-level change (hard rule 8): ADR first, C3 owns the contract.

## 4. Web (C2)

`/policy/preview`: a textarea or the current draft from the publish screen, a period choice, a
"Run preview" button, then totals and a table. The screen never publishes; "Publish" stays on
the publish screen. Light and dark, phone width, no external requests.

## 5. API (proposal, C3 decides)

`POST /v1/policy/preview` (a **session**, human, scope `policies:write`, CSRF; like the other dashboard write routes of api-spec §4.5): body
`{ document, period_days: 7 | 30 }`; `200 { data: [...], totals, more: boolean }`. A read: it
takes no `Idempotency-Key`, writes nothing to tenant tables or events and runs in one read-only
transaction (a rate-limit bucket row is the only write, as for any POST). A new route is an API
change: it needs an amendment of `docs/api-spec-v1.md` and its contract, by C3, before code
(hard rule 8).

## 6. Tests (written first)

Pure (actions-core): the preview over a fixture ledger equals `evaluatePolicy` over
`policyInputFor(action)` with the recorded `created_at`, for a generic and for a managed action; an unreadable snapshot is reported, not skipped. API (two
tenants A and B, two keys each): A previews only A's actions; B's action ids never appear; an
agent key is `403 wrong_principal_kind`; nothing is written to tenant tables or events (row counts of those unchanged; the rate-limit bucket is the one allowed write);
a draft that fails the contract is `422 invalid_policy`. The net `REQUIRE_APPROVAL` change is right for a fixture where some actions move into `REQUIRE_APPROVAL` and others move out of it. Web: the changed counts render; "then"
and "under the draft" are never swapped; a late response for an old period does not replace the
new one.

## 7. Open points for other owners

C1: reading the stored snapshots for a period (one read, REPEATABLE READ), the sandbox columns.
C3: the preview route's contract and OpenAPI, the `sandbox` field in the receipt (ADR first).

## 8. Founder decisions (#278 comment 7434341657, 5 Dec 2026, 08:42 Warsaw)

1. **Meaning: yes.** Replay = preview a policy on past actions; sandbox = a safe key to try the
   flow.
2. **Window: enough.** 7 or 30 days, at most 500 actions.
3. **Order: yes.** If time is short, ship the preview first; the sandbox key moves to after the
   debut. (C2 note: §3 still needs its migration and ADR agreed by C1 and C3 before code, hard
   rule 8.)
4. **Totals: yes.** The preview shows how many more or fewer actions would need approval
   (REQUIRE_APPROVAL then vs now) in the totals.

Next steps, in order: C1 and C3 agree to §7 (snapshot read, `policyInputFor`, preview route
contract, api-spec amendment); then the tests of §6 first; code only after the staging check of
7 Dec. Cut-off for starting: 10 Jan 2027 (#278 7434341810); later means after the debut.
