# A budget that holds before the agent spends

> Draft, not published. Publish on or about Monday 4 January 2027. Levyrail opens in January 2027:
> describe how it works at launch, never as live today. Check every line against the "Fact check"
> list on the day of posting.

## Article

**A budget that holds before the agent spends**

An AI agent is about to call a paid API. The budget for the month is nearly used up. When does
anyone find out?

If the budget is only checked afterwards, the answer is the next morning, in a report. By then the
money is spent. A budget you read the next morning is a report, not a limit.

**The hold comes first**

In Levyrail, the agent proposes before it acts. The proposal carries an estimate of what the action
will cost. An estimate of "0" is allowed, and it is explicit.

The budget is checked at that moment, before any approval and before the agent gets permission to
execute. If the estimate fits, Levyrail places a hold for that amount. The hold is written in the
same step as the action and its policy decision. The estimate is part of what the approver approves.

If the hold does not fit, the proposal is refused and nothing is written. A blocked budget refuses
it too. An action that the policy refuses takes no hold at all.

**At the limit, only one gets through**

Two agents may propose at the same moment, with room left for only one. Levyrail grants a hold only
if what was spent, plus what is already held, plus the new estimate stays within the limit. Holds at
the limit are taken one at a time, so at most one is granted. Holds never add up to more than the
limit.

An agent can also ask what is left. The budget check returns the limit, what was spent, what is
held, what is available, and whether the budget is blocked. Spent and held round up, available
rounds down, so an agent never believes it has more than it has. The check holds nothing and
promises nothing. Only a proposal reserves.

**Four values, never merged**

The receipt keeps four cost values apart:

- **Estimated**: what the action was expected to cost, before it ran.
- **Reserved**: the hold against the budget. While both are known, it equals the estimate.
- **Metered**: what was recorded after the action. When the agent ran the action itself, this is the
  cost it reported, labelled "self-reported by the customer".
- **Reconciled**: a settled figure from the provider's own records. An action the agent ran itself
  has no such source, so this value is marked not applicable. It is never made up from the other
  numbers.

While a cost is still open, the receipt shows it as pending, never as 0. A line that holds money
says how much it holds.

**When the report says more**

After the work, the agent reports the cost, one item per provider request. If it cannot say, it
reports the cost as unknown. The hold then stays in place and the receipt shows pending.

Each provider request ID is counted once. If the agent reports the same request again, in a later
report or twice in the same one, it is listed as a duplicate and not counted again.

A reported cost above the hold never passes silently. The full amount is recorded, the difference is
recorded as an overage, and the budget is blocked. New proposals and new execution tokens are
refused until an operator clears it.

**Released exactly once**

Not every hold turns into spend. If a person rejects the action, the agent cancels it, or the offer
expires, the hold is released in the same step. It is released exactly once, even when two releases
are attempted at the same time.

**Why it matters**

A budget only limits spending if it is checked before the spending. When someone asks "what did the
agent cost?", the answer should show what was estimated, what was held, what was reported, and what
is still pending. Not a zero that means "we do not know yet".

Levyrail holds no customer funds and makes no tax, invoice or compliance claim. Levyrail opens in
January 2027, free during launch. Early access: levyrail.com/early-access

## X (thread)

1/ An AI agent is about to call a paid API. The budget is nearly used up.

If the budget is only checked afterwards, you find out the next morning. A budget you read the next
morning is a report, not a limit.

2/ In Levyrail the agent proposes first, with an estimate.

The budget is checked then, before approval and before the agent may execute. If it fits, a hold is
placed. If not, the proposal is refused and nothing is written. At the limit, only one hold is
granted.

3/ The receipt keeps four cost values apart: estimated, reserved, metered and reconciled.

Pending cost is never shown as 0. Each provider request ID is counted once.

4/ A reported cost above the hold never passes silently: it is recorded in full, the overage noted,
the budget blocked until an operator clears it.

A hold is released exactly once.

Opens January 2027. Early access: levyrail.com/early-access

## LinkedIn

A budget you read the next morning is a report, not a limit.

When Levyrail opens in January 2027, an AI agent proposes before it acts, with an estimate of the
cost. The budget is checked at that moment, before approval and before execution.

→ If the estimate fits, a hold is placed. If not, the proposal is refused and nothing is written.

→ Requests at the limit are taken one at a time: at most one gets the hold, so holds never add up to
more than the limit.

→ The receipt keeps four values apart: estimated, reserved, metered and reconciled. Pending cost is
never shown as zero.

→ Each provider request ID is counted once. A repeat is listed as a duplicate.

→ A reported cost above the hold is recorded in full, the overage noted, and the budget blocked
until an operator clears it. It never passes silently.

→ A hold that is not used is released exactly once.

Levyrail holds no customer funds. Free during launch.

Early access: https://levyrail.com/early-access

## Farcaster

In Levyrail (opening Jan 2027) an AI agent's budget is held at proposal, before approval and
execution. At the limit only one hold is granted. Estimated, reserved, metered and reconciled cost
stay apart; pending is never 0. levyrail.com/early-access

## Fact check

Checked against `origin/main` at `458f3556` (16 December 2026). Before posting, check that each file
still says the same.

| Claim                                                                                                   | Backed by                                                                                                                                                                                                                                                                          | True at publish date if                                                           |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Levyrail opens in January 2027, free during launch; early access page                                   | `infra/landing/public/index.html:93,106,483`, `early-access.html:9,45,48`                                                                                                                                                                                                          | The site still says "Launching January 2027" and the post does not say it is live |
| "A budget you read the next morning is a report, not a limit"; checked before the action runs           | `infra/landing/public/ai-agent-spending-limits.html:107`; `index.html:162-163`                                                                                                                                                                                                     | —                                                                                 |
| The agent proposes first with an estimate; "0" is allowed and explicit                                  | `docs/api-spec-v1.md:632` (§4.1 `estimate`); ADR-007 §2.6 ("Hold"); `how-it-works.html:428`                                                                                                                                                                                        | —                                                                                 |
| The hold is placed at proposal, before approval and before execution                                    | ADR-007 §2.2 step 1 ("Budget hold for the estimate"); api-spec §4 flow (`propose → (policy decision, budget hold) → approval …`); `docs/BETA_SCOPE.md:10-11`                                                                                                                       | —                                                                                 |
| The hold is written with the action and its policy decision; the estimate sizes it and is approved      | api-spec:632 ("sizes the budget hold and is part of what the approver approves"); ADR-006:207 ("an approver approves the cost figure too"), §4.1 ("One transaction writes the action, its snapshot, the policy decision, the hold")                                                | —                                                                                 |
| Hold does not fit or budget blocked → refused, nothing written                                          | ADR-007 §2.2 step 1 ("Over budget or blocked → `409`, nothing written"); api-spec §4.1 status table (`budget_exceeded`, `budget_blocked`: "nothing written, no hold")                                                                                                              | —                                                                                 |
| A policy refusal takes no hold                                                                          | api-spec:650 ("A `DENY` never takes a hold"); ADR-008 §2.2 table                                                                                                                                                                                                                   | —                                                                                 |
| Granted only if spent + held + estimate ≤ limit; at the limit at most one; holds never exceed the limit | ADR-007 §5 test 11 ("two concurrent proposals whose estimates fit only once → one hold"); `docs/lev-004/spec.md` §3 "Reserve" (line 76: "at the limit, at most one is granted"); ADR-004a §2 ("Reserve in the database"); `docs/BETA_SCOPE.md:82` ("the budget is never exceeded") | —                                                                                 |
| Budget check: limit, spent, held, available, blocked; rounding; holds nothing; only propose holds       | api-spec §4.4 (lines 785-792); ADR-007 §2.7                                                                                                                                                                                                                                        | —                                                                                 |
| Four values estimated, reserved, metered, reconciled, kept separately                                   | api-spec §4.9 cost lines (lines 1014-1019); ADR-004 Decision 1; `docs/lev-004/spec.md` §5; CLAUDE.md hard rule 7                                                                                                                                                                   | —                                                                                 |
| Reserved equals the estimate while both are known                                                       | api-spec §4.9 ("the hold is the estimate: while both are known they have the same `amount_micros`")                                                                                                                                                                                | —                                                                                 |
| Metered of an agent-run action is its report, labelled "self-reported by the customer"                  | api-spec:1018 (`customer_reported`); ADR-007 §2.6 ("Receipt")                                                                                                                                                                                                                      | —                                                                                 |
| Reconciled only from the provider's records; not applicable for an agent-run action; never made up      | `docs/lev-004/spec.md` §4 item 5 ("Never invented from metered numbers"); api-spec:1019 ("`reconciled` is `not_applicable`, there is no billing source")                                                                                                                           | —                                                                                 |
| Pending never shown as 0; a line that holds money says how much                                         | api-spec:1039-1040 (§4.9 "A hold is spelled one way"); `docs/lev-004/spec.md:127`; `how-it-works.html:434`                                                                                                                                                                         | —                                                                                 |
| Cost reported per provider request; "unknown" keeps the hold and shows pending                          | api-spec:736 (§4.3 `cost`); ADR-007 §2.6 ("Report")                                                                                                                                                                                                                                | —                                                                                 |
| Each provider request ID counted once; repeats, same report included, listed as duplicate               | api-spec:745-748 (§4.3, "including an earlier item of the same report"), §4.9 `duplicates`; ADR-007 §2.6 ("Once per provider request id")                                                                                                                                          | —                                                                                 |
| Above the hold: recorded in full, overage, budget blocked; proposals and tokens refused; never silent   | api-spec:759-761 (§4.3); ADR-007 §2.6 ("Above the reservation", "It never passes silently"); `docs/BETA_SCOPE.md:91`                                                                                                                                                               | —                                                                                 |
| Reject, cancel, expiry release the hold in the same step, exactly once, also under two releases         | api-spec:674-675 (§4.1); ADR-007 §2.2 step 2, §5 test 12; `docs/lev-004/spec.md` §3 "Lifecycle", §7.1, §9 ("two concurrent releases → one event"); `docs/BETA_SCOPE.md:82`                                                                                                         | —                                                                                 |
| Levyrail holds no customer funds and makes no tax, invoice or compliance claim                          | `infra/landing/public/index.html:530,601`; `docs/BETA_SCOPE.md:14` (funds)                                                                                                                                                                                                         | —                                                                                 |
