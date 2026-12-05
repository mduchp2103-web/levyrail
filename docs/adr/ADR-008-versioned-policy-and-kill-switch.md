# ADR-008 — Versioned policy and the kill switch

- Status: **Accepted** (Brief 34 A0, founder approval of 29/11/2026)
- Date: 2026-11-29
- Ticket: LEV-012 (policy), LEV-009 (kill switch) · F-IDs: F01, F04, F05, F06
- Amends: ADR-001 §3 (who may move authorization to `AUTHORIZED` and `DENIED`), ADR-001 §10
  (two new API key scopes), ADR-001a §1 (evidence for `AUTHORIZED`), blueprint §4.2 ("the worker
  re-checks the applicable policy" — made precise in §2.4), `docs/lev-002/api-spec.md` §2–§4 (new
  routes, one Problem type, receipt fields; public shapes belong to C3, LEV-014)
- Read with: ADR-006 (generic actions), ADR-007 (execution modes, tokens)

## 1. Context

Today every action waits for a human: authorization leaves `PENDING` only through an approval
row (ADR-001a §1). `DENIED` exists in the state machine but nothing produces it. Blueprint §4.2
names a policy decision without defining one.

An open beta needs two more things:

- a customer must be able to say in advance which actions need no approval, which always need
  one and which are never allowed, and a receipt must show **which rules decided**;
- the operator, and each customer, must be able to **stop execution at once**.

## 2. Decision

### 2.1 Policy: one document per org, in immutable versions

- A policy belongs to one org (the client org, ADR-001 §2). Table `policies`, append-only:
  `id`, `org_id`, `version` (1, 2, 3 … per org, assigned by the database under a lock),
  `document`, `document_hash` (JCS + SHA-256), `created_by_user_id`, `created_at`. Unique
  `(org_id, version)`.
- **A version never changes and is never deleted.** Changing the policy is publishing the next
  version. The active policy of an org is its highest version. To withdraw a policy, publish a
  version with no rules.
- A policy is written only by a **user of that org** (human API key or dashboard session with
  the new scope `policies:write`; never an agent key). A user of the parent agency cannot write
  a client's policy in the beta (the rule of operator decisions, ADR-001c §1 and ADR-004b §3;
  approvals differ: ADR-001 §2 lets an agency user approve for its client). No inheritance
  between orgs.
- **No policy → `REQUIRE_APPROVAL`** for every action. This is today's behaviour, so nothing
  changes for existing tenants and tests.

### 2.2 Decision and where it is recorded

- The result is one of **`ALLOW`**, **`DENY`**, **`REQUIRE_APPROVAL`**.
- It is computed **once, at propose**, inside the propose transaction, from the snapshot the
  approver would see (ADR-006 §2.8) and the active version at that moment.
- It is recorded in three places:
  1. **the action**: `policy_version` (integer, null when the org had no policy) and
     `policy_decision`; both immutable (`guard_actions`). The pair `(org_id, policy_version)`
     must exist in `policies` (same-org check in the database);
  2. **the event**: the first authorization event of the action carries `policy_version`,
     the decision and the ids of the rules that matched in its `data`; source `policy`;
  3. **the receipt**: `policy: { version, decision, matched_rules, document_hash }`
     (`version: null` and reason `no_policy` when none existed).

  _(Amended 1/12, issue #526.)_ A `REQUIRE_APPROVAL` action stays `PENDING`, so propose writes
  no authorization event for it and place 2 holds nothing: its first authorization event is the
  later approval, which cannot say which rules matched at propose (the receipt would show
  `matched_rules: []` while a rule decided). Therefore **place 1 also carries the matched rule
  ids**: `actions.policy_matched_rules` (`text[]`, not null, default empty), set in the same
  insert as `policy_version` and `policy_decision`, immutable (`guard_actions`). It holds the ids
  in the order the evaluation returned them, for every decision; for `ALLOW` and `DENY` the
  event of place 2 carries the same ids. The receipt reads the column. A row written before the
  column existed has an empty array; for it the receipt falls back to `matched_rules` of its
  `policy` event (an old `REQUIRE_APPROVAL` row stays `[]`: the ids were never stored). The
  column is no input to any decision: nothing reads it to authorize, deny or execute.

- Effects on the authorization axis:

| Decision           | Authorization                                                                                   | Budget hold (ADR-007 §2.2) |
| ------------------ | ----------------------------------------------------------------------------------------------- | -------------------------- |
| `ALLOW`            | `PENDING → AUTHORIZED` in the propose transaction, actor `system`, source `policy`              | kept                       |
| `REQUIRE_APPROVAL` | stays `PENDING`; a user approves or rejects the displayed snapshot hash, as today               | kept while pending         |
| `DENY`             | `PENDING → DENIED` in the propose transaction, source `policy`. **Final**; the action is closed | never taken                |

- **`DENY` is the end.** No approval, operator decision or later policy version reopens a denied
  action. A new proposal is a new action and is decided again.
- **Evidence in the database (amends ADR-001a §1).** At commit, `AUTHORIZED` requires either an
  `approve` row on the action's snapshot hash, **or** source `policy` with the action's
  `policy_decision = 'ALLOW'`. `DENIED` requires `policy_decision = 'DENY'`. An approval row is
  accepted only for an action whose `policy_decision` is `REQUIRE_APPROVAL`. The approval step
  therefore cannot be skipped by any path that does not carry a recorded `ALLOW`.
- The database checks that the recorded decision is consistent; the evaluation itself is code
  (`packages/actions-core`), covered by the tests of §5.

### 2.3 The policy document (`levyrail.policy.v1`)

```jsonc
{
  "schema": "levyrail.policy.v1",
  "default": "REQUIRE_APPROVAL", // or "DENY"; never "ALLOW"
  "rules": [
    {
      "id": "small-http",
      "effect": "ALLOW", // ALLOW | DENY | REQUIRE_APPROVAL
      "when": {
        "action_type": ["http.request", "cms.*"], // exact, or "<domain>.*"
        "estimated_cost": { "currency": "USD", "lte_micros": "500000" }, // and/or gte_micros
        "target": { "hosts": ["api.example.com", "*.example.org"] }, // and/or url_prefixes
        "time_utc": { "days": ["mon", "tue", "wed", "thu", "fri"], "from": "08:00", "to": "18:00" },
      },
    },
  ],
}
```

- Minimum conditions of the beta: **action type**, **estimated cost**, **target** (host or URL
  prefix, taken from the snapshot's `target`, which the adapter produced — never from a separate
  request field), **time** (the server clock at propose, UTC; a window may wrap midnight).
  Conditions inside a rule are ANDed; a list inside a condition is ORed; an absent condition
  matches anything.
- **The most restrictive matching rule wins, whatever the order:** any matching `DENY` → `DENY`;
  otherwise any matching `REQUIRE_APPROVAL` → `REQUIRE_APPROVAL`; otherwise any matching
  `ALLOW` → `ALLOW`; otherwise `default`.
- **A condition that cannot be evaluated is read against the caller:** no estimate, another
  currency, or no target makes an `ALLOW` rule **not** match and a `DENY` or `REQUIRE_APPROVAL`
  rule **match**.
- An `ALLOW` rule must name at least `action_type`. `default` cannot be `ALLOW`: allowing
  everything takes an explicit rule that a reader can see.
- Host patterns: lower case, exact or `*.suffix` on a label boundary (`*.example.org` does not
  match `example.org` or `badexample.org`). URL prefixes compare scheme, host and path of the
  normalised URL, on a path-segment boundary.
- Limits: at most 100 rules, 64 KiB canonical size, strict schema (an unknown key is refused
  at write).
- **Fail closed.** If the stored active version cannot be read or evaluated by the running code
  (unknown schema, invalid document), the decision is `DENY` with reason `policy_unreadable`.
  Never `ALLOW`, and never a silent fallback to another version.
- Money in a policy is an integer micro-unit string (rule 1).

### 2.4 Old actions keep their version

- An action is decided once. Publishing version N+1 does not re-decide actions decided under
  N: an action waiting for approval stays waiting, an allowed one stays allowed, a denied one
  stays denied, and each receipt keeps showing version N.
- This makes blueprint §4.2 precise: what the worker (managed) and the token step (delegated)
  re-check before execution is the **recorded** decision, the approval, the snapshot hash and
  the expiry — and the kill switch. To stop actions that were already allowed, use the kill
  switch or cancel them; a new policy version is not a stop.

### 2.5 Kill switch

- **Three scopes:** `global` (the whole system), `org` (one client org), `api_key` (one key).
  A switch is on or off; a request is covered when **any** switch that applies to it is on.
- **Every change is an append-only row** of `kill_switches`: `id`, `seq`, `scope`, `org_id`
  (null for `global`), `api_key_id` (for `api_key`), `state` (`on` | `off`), `actor_kind`
  (`user` | `operator`), `actor_user_id` (a user of that org) or `actor_label` (operator),
  `reason` (non-blank), `occurred_at`. The state of a switch is its latest row. Nothing is
  updated or deleted.
- **Who.** `org` and `api_key`: a user of that org (scope `kill_switch:write`, human key or
  session), through a guarded `SECURITY DEFINER` function that takes the tenant from
  `app.org_id`. `global`: only the operator database role, through a function that the runtime
  role cannot execute (an operations command; no public route).
- **What a tenant can read.** Its own org and key rows. For `global`, only "on, scope global"
  through a function: never the operator's reason or label.

**Effect of switching on:**

| Path                                       | Effect                                                                                                                                                                                                                           |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Propose                                    | Refused at once with the Problem `kill_switch_active` (HTTP `403`, with the scope only). Nothing is written.                                                                                                                     |
| Execution token (delegated)                | Refused at once, same Problem. Nothing is written.                                                                                                                                                                               |
| Tokens already issued                      | **Revoked** in the switch's own transaction (`revoked_at`), and their `token_expiry` jobs made due now. Within one poll the worker moves each action that has no report to `UNKNOWN` (`token_revoked`, ADR-007 §2.4).            |
| Managed dispatch                           | **Stops within one worker poll**: `claim_jobs` does not claim `dispatch` jobs under a switch, and the attempt row cannot be inserted under one. The action stays `QUEUED`; when the switch is off it resumes if still unexpired. |
| Result report                              | **Still accepted** (ADR-007 §2.5): the ledger must stay right. A report against a revoked token is a late report.                                                                                                                |
| Approve, reject, cancel                    | Still accepted. An approval under a switch executes nothing while the switch is on.                                                                                                                                              |
| Reads, receipts, verification, observation | Unchanged: they only read.                                                                                                                                                                                                       |

- `api_key` scope covers: requests made with that key, tokens issued to it, and managed
  dispatch of actions proposed with it (`actions.api_key_id`, set from the credential at
  propose; null on rows from before 0024, which only the `org` and `global` scopes cover).
- **Enforced in the database, not only in routes.** The insert of a token row and the insert of
  an attempt row check the switches themselves. Switching on takes an exclusive **row lock**
  per scope, on a row of a lock table that no runtime role has any privilege on; token and
  attempt inserts take the same rows shared (through `SECURITY DEFINER` functions only). So
  when "switch on" has committed: every token issued before it is revoked, and no token or
  attempt can be created after it.
  _(Amended 30/11, founder decision on issue #278 point 2. The first text said "advisory
  lock". An advisory lock can be taken by any database role with any key, so a tenant session
  could have held the "exclusive" key and stalled every dispatch and token insert, or held
  the "shared" key and kept a switch from ever turning on — the lesson of migration 0027 and
  of `policy_heads` in 0031. A row in a table nobody but the owner's functions can reach
  cannot be locked from outside.)_
  _(Added 1/12, founder decision on issue #278, 30/11 23:40; the meaning above is unchanged.)_
  Each scope has two such rows, a gate and a hold: PostgreSQL grants a new shared row lock
  while an exclusive request is waiting, so with one row "switch on" could be starved by
  overlapping inserts. An insert passes the gate (exclusive, released at once) before it takes
  the hold row shared; a switch keeps the gate to commit. From the moment a switch is asked
  for, no new token or attempt insert of its scope gets through, and the switch waits only for
  the inserts already under way (docs/lev-012/spec.md §5.1).
- **Revocation does not claim that nothing ran.** A revoked token's action goes to `UNKNOWN`,
  not to `FAILED`: the customer may have executed already (rule 5).
- **Switching off** restores nothing by itself: revoked tokens stay revoked (one token per
  action, ever), `UNKNOWN` actions leave only as ADR-007 §2.4 says, queued managed dispatches
  resume.
- "Within one poll" means: after the switch-on commit, no worker starts a new dispatch later
  than one poll interval (`LEVYRAIL_WORKER_POLL_MS`), and a write already in flight is not
  interrupted (its outcome is recorded as usual).

### 2.5a The automatic switch (in force: founder decision of 5/12, issue #278 comment 7434341065)

- `actor_kind` gains a third value, `system`: a switch Levyrail turned on by itself because a
  fixed, countable rule was met (`docs/debut/f4-anomaly-kill-switch-spec.md` §2). Such a row
  has `actor_label = 'anomaly'`, no user, state `on`, scope `org` or `api_key`, and the reason
  `anomaly:<rule>`. It is written in one transaction with the append-only alert row that names
  it, through the same locks as a person's switch, and has exactly the effect of §2.5.
- By default only the `failure_burst` rule (scope `api_key`) switches. The `spend_rate` rule
  (scope `org`) only alerts until a person of the org opts in.
- The system never turns a switch off and never sets the `global` scope. A person of the org
  turns it off by the existing route.
- A tenant does not read the `system` rows themselves (the restrictive policy of migration
  0042 stays as it is); it reads who set each of its switches (`person`, `system`, `operator`)
  through `kill_switch_set_by`, and the alert that names the switch.
- The account lock (ADR-005 §2.4) is written also over an automatic `org` switch, and an unlock
  puts that switch back on: the operator's unlock never stands in for the person of the org.

## 3. Rejected

- **Mutable policy rows** (edit in place): a receipt could not say which rules decided.
- **First matching rule wins:** the result depends on order, and a broad `ALLOW` placed first
  hides a `DENY`.
- **Default `ALLOW` when no policy exists:** a new tenant would execute with no human and no
  rule; it would also change today's behaviour.
- **Re-evaluate at execution time against the newest version:** an approved action could be
  executed under rules its approver never saw, or denied after approval with no clear record;
  the kill switch is the tool for stopping.
- **Kill switch as an environment variable or a cache flag:** needs a deploy or loses the
  audit trail, and cannot be per org or per key.
- **Kill switch that also closes the result endpoint:** executions that already happened could
  not be recorded, and costs would be lost.
- **Revoked token → `FAILED`:** a guess (rule 5).
- **Policy inheritance from the agency to its clients:** needs cross-org reads and a precedence
  rule; not needed for the beta.

## 4. Effect on the hard rules

| Rule                 | Effect                                                                                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 (money)            | Cost thresholds are integer micro-unit strings, compared as `bigint`.                                                                                                                    |
| 2, 16 (tenant)       | Policies and switches are per org; the org comes from the credential. RLS, same-org checks and two-tenant tests on both tables. Default deny: no policy → approval; unreadable → `DENY`. |
| 3 (events)           | The policy decision, the action, its first event and its hold commit together. Every switch change is an append-only row with an actor.                                                  |
| 4 (approval binding) | The decision is taken on the same snapshot that is hashed; `ALLOW` is recorded evidence, checked at commit like an approval. Approval cannot be skipped without a recorded `ALLOW`.      |
| 5 (no resend)        | A revoked token ends in `UNKNOWN`, never in a new token.                                                                                                                                 |
| 6, 7                 | Unchanged.                                                                                                                                                                               |
| 8                    | This ADR; public shapes follow in C3's API spec before code.                                                                                                                             |

## 5. Acceptance tests

Real PostgreSQL, two tenants and two sites; the kill-switch timing test runs the real worker.

1. No policy → `REQUIRE_APPROVAL`; all LEV-002/003 tests pass unchanged.
2. `ALLOW` → `AUTHORIZED` in the propose transaction with source `policy`; the hold exists; no
   approval row. An `AUTHORIZED` event with source `policy` for an action whose decision is not
   `ALLOW` is refused at commit; so is an approval for an action decided `ALLOW` or `DENY`.
3. `DENY` → `DENIED`, closed, no hold; approving it is refused; a second proposal is decided
   anew.
4. Evaluation table: each condition alone and combined; `DENY` beats `REQUIRE_APPROVAL` beats
   `ALLOW` in every order; missing estimate, other currency and missing target fail against the
   caller; host wildcard and URL-prefix boundaries; time window edges and a window across
   midnight; default `ALLOW` and an `ALLOW` rule without `action_type` refused at write.
5. Versions: publishing v2 leaves an action decided under v1 with `policy_version = 1` on the
   action, its event and its receipt; a new action gets 2. Two concurrent publishes → versions
   N+1 and N+2, never the same number. Update and delete of a policy row are refused.
6. Unreadable active version → `DENY` (`policy_unreadable`).
7. Tenant: A cannot read, write or be decided by B's policy; a user of the parent agency cannot
   write the client's policy; an agent key cannot write a policy.
8. Kill switch on (each scope): propose and token request refused at once; tokens issued before
   are revoked and their actions reach `UNKNOWN` within one poll; a managed `QUEUED` action is
   not dispatched after one poll (fake CMS write counter stays 0) and is dispatched after the
   switch is off; the result endpoint still accepts a report and records its cost.
9. Race: token requests running while the switch is turned on → after "on" has committed there
   is no unrevoked live token in scope, and none can be created.
10. Scope: a switch on org A, or on one key of A, changes nothing for org B or A's other key;
    a tenant cannot set a `global` switch or read its reason.
11. Every on and off is one append-only row with actor and reason; update and delete are refused.

## 6. Expected migration (0024, shared with ADR-006 and ADR-007)

- `policies` (append-only; RLS; same-org check on `created_by_user_id`; version assigned by
  trigger under a per-org lock; two-tenant tests).
- `kill_switches` (append-only; RLS for `org` and `api_key` rows, `global` rows invisible to the
  runtime role; same-org checks on `api_key_id` and `actor_user_id`; functions
  `set_kill_switch`, `set_global_kill_switch` (operator role only) and
  `kill_switch_covers(org, api_key)`; two-tenant tests).
- `actions`: `policy_version` (nullable), `policy_decision` (constant default
  `REQUIRE_APPROVAL` for existing rows), `api_key_id` (nullable); `guard_actions` keeps them
  immutable.
- `check_action_event_evidence` and `check_approval`: the rules of §2.2.
- `claim_jobs` and the attempt and token insert triggers: the checks of §2.5.
- `api_keys_scopes_known`: add `policies:write` and `kill_switch:write` (both need a user, like
  `approvals:decide`). The key routes belong to C2.
- Forward-only.
