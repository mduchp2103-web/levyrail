# ADR-016 — An agent's verified rate

- Status: **Accepted** on 18/12/2026, as written (levyrail-ops #4, 7835113051). Wave 2, agent trust
  score.
- Date: 2026-12-12
- Ticket: wave 2 · hard rules 2, 6, 10 and 16
- Agreed so far, on issue #278:
  - the definition and interface, C1 7622192242;
  - the meaning, plus five points this ADR settles (§2.2 sandbox, §2.3 unchecked actions, §2.5
    org scope, §2.6 wording, §2.4 window), C4 7623001493.
- Amends: nothing. It adds a read and a new meaning shown to users (rule 8). It adds no table,
  migration or receipt field.
- Owners of the code that follows:
  - C1: the query, its tests and `packages/db/src/actions/agent-trust.ts`.
  - C3: the API spec and route.
  - C2 and C5: the route wiring and the dashboard.

## 1. Context

An agency running several agents asks which of them it can trust with less review. Levyrail already
holds the answer, action by action:

- what the policy denied;
- what a person rejected;
- what failed;
- what ended UNKNOWN;
- what was verified by an independent read (rule 6).

This ADR fixes one number built from those states and what the dashboard may call it. It is
descriptive: it does not change policy, approval or the budget. A later ADR may let a policy read
it; v1 does not.

## 2. Decision

### 2.1 One class per action

Each action of the agent is counted in **exactly one** class, from its current state. The classes
are checked in this order and the first match wins:

| #   | Class                 | Condition                                                                                                                                     |
| --- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `denied_by_policy`    | `authorization_status = DENIED` (only the policy's `DENY` produces it, ADR-008 §2.1)                                                          |
| 2   | `rejected`            | `authorization_status = REJECTED` (a person said no)                                                                                          |
| 3   | `invalidated`         | `authorization_status = INVALIDATED` (rule 4)                                                                                                 |
| 4   | `execution_failed`    | `execution_status = FAILED`                                                                                                                   |
| 5   | `unknown`             | `verification_status = UNKNOWN`; or `execution_status = UNKNOWN` with no recent open `reconcile` job (below)                                  |
| 6   | `verification_failed` | `verification_status = FAILED`                                                                                                                |
| 7   | `verified`            | `verification_status = VERIFIED`                                                                                                              |
| 8   | `pending`             | execution `UNKNOWN` with a recent open `reconcile` job; or execution `SUCCEEDED`, verification `NOT_CHECKED`, with a recent open `verify` job |
| 9   | `not_checked`         | execution `SUCCEEDED`, verification `NOT_CHECKED`, and no recent open `verify` job                                                            |
| 10  | `lapsed`              | `authorization_status IN (EXPIRED, CANCELLED)`                                                                                                |
| 11  | `pending`             | everything else: `PENDING`, or `AUTHORIZED` with execution `NOT_STARTED`, `QUEUED` or `DISPATCHING`                                           |

- **A recent open job** is a job of that kind and action, `queued` or `claimed`, created less than
  24 hours before `until` (§2.4). The age is measured from `until`, not `now()`, so the result
  repeats.
  - An UNKNOWN outcome that reconciliation is still reading counts as `pending`, as a success
    still being verified does. Both are treated alike: neither the good nor the bad outcome counts
    before it is settled.
  - The 24 h bound stops an action from staying out of the denominator for ever. Today the worker
    can leave a `verify` job open and claim it again without limit, when the plan is empty or does
    not match (`apps/worker/src/verify/run.ts`, `claim_jobs` of 0039). After 24 h such an action
    counts as `not_checked`, and an execution UNKNOWN counts as `unknown`.
- **The ordering is defensive.** The outcome classes (4–9) come before `lapsed`. The database
  already refuses an expiry, cancellation or invalidation once execution has started (0080
  `apply_action_event`), and verification needs execution `SUCCEEDED` (0028). The order keeps the
  classes exclusive even if those rules change.

`proposed` is the total of the ten classes. A test checks that every combination of the three
status columns that the state machine allows falls into exactly one class.

### 2.2 Sandbox actions (C4 point 1)

Actions with `actions.sandbox = true` (ADR-014) are left out of every class and of the score.

- A sandbox action proves nothing about a real target, and it would let an agent raise its own
  score at no cost.
- They are reported as one separate count, `sandbox`, so the dashboard can say the agent was tried
  in the sandbox.

### 2.3 The score: "verified rate" (C4 point 2)

```
finished = verified + verification_failed + execution_failed + unknown + not_checked
scoreBp  = finished < 5 ? null : floor(10000 * verified / finished)
```

- **Only `VERIFIED` counts as good** (rule 6).
- `not_checked` is **in the denominator**. An action that succeeded with no independent read was
  not verified, and the number is named "verified rate". A type with no verification plan therefore
  lowers it, and the dashboard shows that count beside the rate, so the reason is visible.
- `UNKNOWN` counts against: an outcome nobody could confirm is not a success.
- `denied_by_policy`, `rejected`, `invalidated` and `lapsed` stay **outside** the score. They are
  the control working, not the agent failing. They are shown beside it.
- `pending` is outside the score, and so is `sandbox` (§2.2).
- Below 5 finished actions the score is `null`, shown as "not enough data". The cut-off is not
  configurable in v1.
- Integer arithmetic only, and the score is rounded down. It is a ratio of counts, not money
  (rule 1 does not apply). Counts fit in a JS `number`: an org cannot hold 2^53 actions.

### 2.4 The window (C4 point 5)

- A window is `since` and `until`, passed in by the caller. It counts actions with
  `since <= created_at < until`: inclusive at the start, exclusive at the end.
- The query never reads `now()`, so the same window gives the same counts as long as the states
  have not changed.
- The default window, applied by the caller, is the last 30 days. It is refused (an error, not an
  empty result) when:
  - `since >= until`;
  - it is longer than 366 days.
- A class is read from the action's **current** state. An action created inside the window and
  finished after it is counted as finished. The window selects actions; it is not a snapshot in
  time.

### 2.5 Org scope (C4 point 3; rules 2 and 16)

- The read runs inside `withOrg` for the session's org (RLS on `actions`, `action_agents` and
  `jobs`). Every table read **also** has an explicit `org_id = <session org>` filter.
- An agency org sees only its own agents. A client org's agents are never mixed into the agency's
  list, and the reverse. Switching to the client is a different session (ADR-005 §12).
- The org comes from the credential, never from the request. An `agentId` filter that is not one
  of the org's agents returns an empty list, not an error, so it tells nothing about other orgs. A
  value that is not a UUID is checked in TypeScript before the query and also returns an empty
  list: it never reaches a cast that would raise `22P02`.
- Every agent of the org is listed, also those with no action in the window: zero counts and a
  `null` score.

### 2.6 Wording and where it appears (C4 point 4; rule 10)

- **Name:** "verified rate". Never "trust score", "rating", "certified" or "safe", and never a bare
  percentage. It is always shown with its denominator and window, for example: "42 of 45 finished
  actions verified · last 30 days".
- **Where it appears:** on the private dashboard and in the private API only. It is never shown on:
  - the public receipt or its badge (ADR-010, spec §6.6);
  - the signed receipt payload (ADR-018);
  - anything public.
- It is not a guarantee, a certification or a compliance claim, and the dashboard says so in one
  line beside it.
- Amended by ADR-022 §2.8: the public page may show plain counts of the four outcomes (no rate, no
  percentage, never `verified` alone). The rate itself stays private.

### 2.7 Interface (C1, posted 7622192242; amended by §2.1–§2.3)

```ts
// packages/db/src/actions/agent-trust.ts
export interface AgentVerifiedRate {
  agentId: string;
  agentName: string;
  proposed: number;
  deniedByPolicy: number;
  rejected: number;
  invalidated: number;
  lapsed: number;
  pending: number;
  executionFailed: number;
  unknown: number;
  verificationFailed: number;
  verified: number;
  notChecked: number;
  sandbox: number;
  finished: number;
  scoreBp: number | null; // 0–10000, null when finished < 5
}
/** Inside withOrg; the org is the session's. Throws on an invalid window (§2.4). */
export async function agentVerifiedRates(
  tx: Db,
  w: { since: Date; until: Date; agentId?: string },
): Promise<AgentVerifiedRate[]>;
```

- **Query:** one SQL statement.
  - `action_agents` of the org `LEFT JOIN` the org's actions. The action's org filter and window
    filter sit in the join's `ON` clause, not in `WHERE`, so an agent with no actions still has a
    row.
  - Results are grouped by agent, with one `count(*) FILTER (…)` per class. Sandbox is excluded
    inside each class's `FILTER`, and only `sandbox` counts it.
  - It uses `actions_org_created_idx`.
- **The recent-open-job test** is an `EXISTS` on `jobs`, with the same org filter. The partial
  unique index `jobs_one_open_per_action_kind` (0013) serves it, so no migration is needed.
- **Compared with 7622192242:**
  - the names change: "trust" becomes "verified rate";
  - three fields are added: `lapsed`, `notChecked` and `sandbox`;
  - `finished` is now returned as a field, so the dashboard can show the denominator.

## 3. Tests (PostgreSQL, two orgs, two agents each, two sites)

1. **Classes:**
   - every allowed state combination maps to exactly one class (§2.1);
   - the fixed list of allowed combinations:
     - `DENIED`, `REJECTED`;
     - `INVALIDATED`, `EXPIRED` or `CANCELLED`, each with execution `NOT_STARTED` or `QUEUED`;
     - `PENDING`;
     - `AUTHORIZED` with execution `NOT_STARTED`, `QUEUED`, `DISPATCHING`, `FAILED` or
       `UNKNOWN`;
     - `AUTHORIZED` + `SUCCEEDED` with verification `NOT_CHECKED`, `VERIFIED`, `FAILED` or
       `UNKNOWN`.
   - each of these lands in exactly one class;
   - a `SUCCEEDED` + `NOT_CHECKED` action is `pending` with a recent open `verify` job, and
     `not_checked` with none or with one created 24 h or more before `until`;
   - an execution `UNKNOWN` is `pending` with a recent open `reconcile` job, and `unknown`
     without one.
2. **Score:**
   - `null` at 4 finished actions, a number at 5;
   - UNKNOWN and `not_checked` lower it;
   - a denial, rejection, invalidation or lapse does not change it;
   - rounding down (2 of 3 → 6666).
3. **Sandbox:** sandbox actions change no class and no score; only `sandbox` counts them.
4. **Window:**
   - an action at exactly `since` is counted, and one at exactly `until` is not;
   - exactly 366 days is accepted, while `since >= until` and 367 days are refused;
   - two runs with the same window give the same result.
5. **Tenants:**
   - org B's actions are never counted for org A, even with an agent of the same name;
   - an agency never sees its client's agents, and the reverse;
   - org B's agent id given by org A → empty list.
6. **Agents with no action:** listed with zeros and `null`. Also:
   - an `agentId` that is not a UUID → empty list, no error.

## 4. Rejected

- **Leaving `not_checked` out of the denominator.** The number would then read as a share of
  verified outcomes while ignoring outcomes nobody checked. An agent with only unverifiable actions
  would show no score at all, instead of an honest low rate with its reason.
- **Counting policy denials and human rejections against the agent.** That would punish the
  agent for the control working, and push users to loosen policy to raise the number.
- **Weighting recent actions or decaying old ones.** This is not in v1: it is harder to explain
  next to a plain denominator.
- **Storing the score in a table.** That is not needed: the read is cheap per org and always
  current, and nothing stored can drift from the events (rule 3).

## 5. Plan

- **C1, one `core` PR:** `agent-trust.ts`, its query and the tests of §3. It can start once this
  ADR is merged.
- **C3:** the spec and `GET /v1/agents/verified-rate` (or a field on the agents route), session
  only. An agent key may not read it.
- **C2/C5:** the route wiring and the dashboard, with the §2.6 wording.
