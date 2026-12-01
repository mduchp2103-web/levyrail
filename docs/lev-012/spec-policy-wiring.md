# LEV-012 A6.2 — the policy decision in the propose transaction

Spec and tests before code (hard rule 8). Sources: ADR-008 §2.2 and §2.4, §5 tests 1–3, 5–7;
migration 0031 (`policies`, `actions.policy_version` / `policy_decision` and their triggers);
`docs/lev-012/spec-policy-evaluator.md` (A6.1, `evaluatePolicy`). This slice wires the evaluator
into the **managed** propose path that exists today (`proposeAction`, `cms.publish_post`). The
delegated propose path (A5) calls the same helper when it arrives. The publish route for
policies, the receipt fields and the kill switch are other slices.

Why now: since 0031, an org that has a policy cannot propose at all, because a new action must
name the org's current policy version and nothing writes it yet. Until this slice no route can
publish a policy either, so nothing is broken today; this slice must land before that route.

## 1. What happens at propose

Inside the transaction (savepoint) that inserts the action, in this order:

1. The daily quota (ADR-005 §2.10, #289) — unchanged, first.
2. **Read the active policy:** `latestPolicyVersion(tx, orgId)` (the org of the credential; a
   parent agency's policy is never read for its client and vice versa, ADR-008 §2.1).
3. **Decide:** `evaluatePolicy(version?.document ?? null, input)` with the input of §2. The
   function is pure and never throws; an unreadable document is `DENY` / `policy_unreadable`.
4. **Insert the action** with `policy_version = version?.version ?? null` and
   `policy_decision = result.decision`, and its snapshot row, as today.
5. **Apply the decision** in the same transaction (hard rule 3; ADR-008 §2.2):

| Decision           | Rows written in the propose transaction                                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REQUIRE_APPROVAL` | nothing more: the action stays `PENDING`, exactly as today                                                                                                                                                                            |
| `ALLOW`            | event `authorization PENDING → AUTHORIZED`, actor `system`, source `policy`; event `execution NOT_STARTED → QUEUED`, same actor and source; one `dispatch` job due now — the same three rows an approval writes, with no approval row |
| `DENY`             | event `authorization PENDING → DENIED`, actor `system`, source `policy`; the action is closed; no job                                                                                                                                 |

The first authorization event of an `ALLOW` or `DENY` carries
`data = { policy_version, decision, matched_rules, reason }` (ADR-008 §2.2 item 2). A
`REQUIRE_APPROVAL` action has no event at propose (as today); its version, decision and matched
rules are on the action row and, later, on the receipt.

The database already refuses every inconsistent combination at commit (0031): a `policy`
`AUTHORIZED` without `ALLOW`, an `ALLOW` left `PENDING`, a `DENY` not `DENIED`, an approval for an
action that is not `REQUIRE_APPROVAL`, a version that is not the org's current one.

## 2. The evaluator's input for `cms.publish_post`

- `action_type`: `"cms.publish_post"`.
- `estimate`: `{ state: "not_applicable", note: "no_per_publish_fee" }` (the adapter's answer,
  §6.1 of the LEV-013 spec). An `estimated_cost` condition therefore cannot be evaluated for
  this type and is read against the caller.
- `now`: **the database clock at the decision** (`clock_timestamp()`, read as a number so the
  session's DateStyle and TimeZone cannot change it), not the API server's clock and not a
  request field. Not `now()`: that is the start of the request's transaction, which begins
  before the CMS read and can lag by its latency.
- `target`: `{ host, url }` of the **stored site's base URL** (`cms_sites.base_url` of the
  workflow's site, which the snapshot names by `site_id`). See §6, interpretation 1. A base URL
  the evaluator cannot use is "cannot evaluate" there (against the caller), never an error here.
  This is safe because a site row cannot change after a proposal: `cms_sites` is append-only
  (0013) and the runtime role has no UPDATE on it, so a host-based `ALLOW` cannot be laundered
  by editing the site. **If sites ever become editable, an edit of the base URL must
  invalidate that site's actions that are not yet dispatched**, as hard rule 4 does for a
  changed target (C4, review of #456).

## 3. The answer to the agent

`proposeAction` returns, as today, `{ actionId, snapshotHash, created }`, plus
`decision: "ALLOW" | "DENY" | "REQUIRE_APPROVAL"`. A `DENY` is **not an error**: the action
exists, is `DENIED` and closed, and has a receipt. The route answers `201` as for any created
action; the action's status shows `DENIED`. A replay (same idempotency key and input) returns
the stored action and its **stored** decision: it is never decided again, also when a newer
policy version exists (ADR-008 §2.4).

How the public status and receipt show the policy fields is C3's contract (spec §3.1, §3.2) and
the read routes of issue #351; this slice only stores them.

## 4. A policy published during a propose

`check_action_policy_current` (0031) refuses an insert that names a version which is no longer
the org's newest at that moment (SQLSTATE `23514`). The propose code then **re-reads the policy
and decides again, once**, in a fresh savepoint; a second refusal is answered
`409 policy_changed` (retryable). Never a silent fallback to the older version, and never an
insert without a version.

"Current" is measured at the insert: a publish that has not committed when the insert's check
reads the head does not count, so an action may commit with version N a moment after N+1 has
committed. The action names the version that decided it either way (ADR-008 §2.4).

## 5. Tests

`packages/db/test/propose-policy.pg.test.ts` (real PostgreSQL, tenants A and B with two sites
each, an agency parent P with client C):

1. **No policy** → `REQUIRE_APPROVAL`, `policy_version` null, no event, nothing queued; every
   existing LEV-002/LEV-003 test passes unedited (ADR-008 §5.1).
2. **`ALLOW`**: the action is `AUTHORIZED` and `QUEUED` with one dispatch job, both events have
   source `policy` and actor `system`, no approval row exists; approving it afterwards is
   refused; the worker dispatches it (one write) with no person involved (ADR-008 §5.2).
3. **`DENY`**: `DENIED`, closed, no job, no hold; approving is refused; a second proposal with a
   new idempotency key is decided anew (ADR-008 §5.3).
4. **Event data**: `policy_version`, `decision`, `matched_rules` (all matching rules, document
   order) and `reason` on the first authorization event.
5. **Versions** (ADR-008 §5.5): an action decided under v1 keeps `policy_version = 1` after v2
   is published, on the row and its event; a new action gets 2; a replay of the v1 action
   returns the v1 decision.
6. **Unreadable active version** (a stored document the schema refuses, inserted by the owner)
   → `DENY` with reason `policy_unreadable`; never `ALLOW`, never the older version (§5.6).
7. **Tenant** (§5.7): B's policy never decides A's action (A with no policy stays
   `REQUIRE_APPROVAL` while B has an `ALLOW`-all policy, and the reverse); the agency's policy
   does not decide its client's action, nor the client's the agency's.
8. **Target**: an `ALLOW` rule on the host of A's first site allows a proposal for that site
   and not for A's second site (which falls to the default); a `DENY` rule on a URL prefix of
   the site's base URL denies.
9. **Time**: the window is read on the database clock (a rule whose window excludes the
   database's current UTC minute does not match, whatever `now` the caller passes).
10. **Race** (§4): a policy published between the read and the insert → the action carries the
    new version and its decision; with a publisher that always wins, the propose ends as
    `policy_changed` and writes nothing. Concurrent proposals under one version all carry it.
11. **Quota and idempotency are unchanged**: a denied action still counts one against the daily
    quota (it was created); a replay costs nothing.

`apps/api/test/actions-policy.test.ts`: `201` with the decision for the three outcomes;
`409 policy_changed` is a problem document and retryable; no policy field of another tenant in
any answer.

## 6. Interpretations (for C3 and C4 to confirm or correct before the code PR)

1. **Target of a `cms.publish_post` action = the stored site's base URL.** ADR-008 §2.3 says the
   target is "taken from the snapshot's `target`, which the adapter produced — never from a
   separate request field". The CMS snapshot has no `target` field; it has `site_id`, which is
   approved with it, and the site's base URL is stored on the server under that id (never sent
   by the agent). Using it lets a customer write "allow publishing to site X" — the natural
   policy for the WordPress demo. The alternative (`target: null`) makes every target condition
   read against the caller for this type. If C3/C4 prefer the alternative, only §2 changes.
2. **A `DENY` answers `201`, not an error** (§3): ADR-008 §2.2 calls it a final state of an
   action that exists and has a receipt.
3. **A denied action counts against the daily quota** (test 11): the quota counts created
   actions (ADR-005 §2.10).
4. **`409 policy_changed`** is a new problem code (C3's list, with the OpenAPI change of #287).
