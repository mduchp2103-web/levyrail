# Debut feature 5: sandbox and replay

Status: **proposal, for review and four founder questions (§8).** Owner: C2 (web, and the API
route if C3 agrees). The decision function is C1's (`packages/actions-core`), the route contract
is C3's. No code before this spec is agreed and not before the staging check of 7 Dec (founder,
#278 7425398621), hard rule 8.

"Replay" is used in the API for an idempotent resend (api-spec §1.6). This feature is **not that**:
here it means _re-deciding past actions under a different policy_.

## 1. What this is (assumption: confirm in §8, Q1)

Two things a new customer needs before they trust a policy with a real agent:

- **Replay (policy preview).** A person edits a draft policy and asks: "what would this policy have
  done to the actions of the last 7 / 30 days?" Levyrail reads the stored snapshots, evaluates the
  **draft** with the same function that decides a proposal (`evaluatePolicy`), and shows, per
  action, the decision then and the decision under the draft, and how many change
  (ALLOW → REQUIRE_APPROVAL, REQUIRE_APPROVAL → DENY, …). **Read-only: nothing is written, no
  action changes, no approval is invalidated, no budget moves.**
- **Sandbox (a place to try).** A way to run the whole flow (propose, approve, token, report,
  receipt) without real effect: a **sandbox key** whose actions are marked `sandbox`, never touch
  the customer's real budget, never reach a real target (managed mode uses the WordPress fake
  `packages/wordpress-fake`; delegated mode has no effect by construction because the customer
  executes), and appear in the dashboard under a clear "SANDBOX" label. The onboarding sample
  (ADR-005 §2.2) already behaves this way informally; this makes it explicit and safe.

## 2. Replay: rules (version 1)

- Inputs: a draft policy document (the same JSON the publish screen sends, validated by the same
  contract) and a period (last 7 or 30 days). Actions of the org only, newest first, at most 500
  (a visible "more actions exist" line beyond).
- Per action the function gets the **stored snapshot** (action type, target, estimate) and
  the stored `created_at` as `now`, so a time-window rule judges the moment the action was
  proposed, not the moment of the preview.
- The answer lists: action id, type, decision recorded then, decision under the draft, matched
  rule ids; and totals by (then → now). An action whose snapshot cannot be read by the draft's
  contract is reported as `unreadable` (the live rule, ADR-008 §2.3, would `DENY`), never skipped.
- A cost the policy cannot read (`estimate` unknown) is `unknown` for a cost condition and is
  decided as the policy engine decides it (ADR-008 §2.3), the same function, not a copy.
- The result states plainly: "A preview. It changes nothing and does not predict what agents will
  propose next."

## 3. Sandbox: rules (version 1)

- Needs a migration (C1) for a `sandbox` flag on keys and actions and a guard that a sandbox key
  cannot create a budget hold on a real budget (a separate sandbox budget row or no hold, C1
  decides); a real key cannot act on sandbox rows and the reverse; every table gets RLS and the
  two-tenant test as always. **This is the larger half**: if the debut date is tight, §2 ships
  first and §3 is cut (§8, Q3).
- A sandbox action's receipt says `sandbox` in a new field and the web page labels it. The
  contract change is an ADR-level change (hard rule 8): ADR first, C3 owns the contract.

## 4. Web (C2)

`/policy/preview`: a textarea or the current draft from the publish screen, a period choice, a
"Run preview" button, then totals and a table. The screen never publishes; "Publish" stays on
the publish screen. Light and dark, phone width, no external requests.

## 5. API (proposal, C3 decides)

`POST /v1/policy/preview` (human key, scope `policies:write`, CSRF for a session): body
`{ document, period_days: 7 | 30 }`; `200 { data: [...], totals, more: boolean }`. A read: it
takes no `Idempotency-Key`, writes nothing and runs in one read-only transaction.

## 6. Tests (written first)

Pure (actions-core): the preview over a fixture ledger equals evaluating each stored snapshot
with the recorded `created_at`; an unreadable snapshot is reported, not skipped. API (two
tenants A and B, two keys each): A previews only A's actions; B's action ids never appear; an
agent key is `403 wrong_principal_kind`; nothing is written (row counts and events unchanged);
a draft that fails the contract is `422 invalid_policy`. Web: the changed counts render; "then"
and "under the draft" are never swapped; a late response for an old period does not replace the
new one.

## 7. Open points for other owners

C1: reading the stored snapshots for a period (one read, REPEATABLE READ), the sandbox columns.
C3: the preview route's contract and OpenAPI, the `sandbox` field in the receipt (ADR first).

## 8. Questions for the founder (short)

1. "Replay" = preview a policy on past actions, "sandbox" = a safe key to try the flow. Right?
2. Is a 7 / 30 day preview of at most 500 actions enough for the debut?
3. If time is short: ship the preview first and move the sandbox key to after the debut?
4. Should the preview also show how much _more or less_ a person would be asked to approve
   (count of REQUIRE_APPROVAL then vs now)? (In the draft: yes, in the totals.)
