# Approve the exact version, not the intent

> Draft, not published. Publish on or about Monday 21 December 2026. Levyrail opens in January
> 2027: describe how it works at launch, never as live today. Check every line against the "Fact
> check" list on the day of posting.

## Article

**Approve the exact version, not the intent**

An AI agent asks: "Can I publish the weekly update to the blog?" You say yes. What did you
approve?

You approved an intent. The text the agent will send does not exist yet, or it exists and you
have not read it. The title may change, a paragraph may be added, the post may go to another
site. Your "yes" covers all of it, because it was never tied to anything specific.

For anything that matters, a person should approve the exact version the agent will send. Not a
description of it.

**What "the exact version" means in Levyrail**

When Levyrail opens in January 2027, an agent asks before it acts. It proposes one action: the
type of action, its target, the content or a summary of the request, an estimated cost and how
long the offer stands. If the agent wants the result checked afterwards, the proposal also says
what to check and what to expect.

Levyrail turns that proposal into a fixed record, called a snapshot, and computes a hash of it: a
fingerprint that changes if any part of the record changes. Your policy then decides: allow it,
refuse it, or ask a person.

When a person has to say yes, they see the exact version that will run and approve it in the
dashboard. The approval carries the hash of what they were shown. If that hash is not the
action's own, no approval is written. Agent keys cannot approve. Only a person can.

So the approval is bound to one version: this content, this target, this estimate, these checks.

**What if the content changes after approval?**

In Levyrail, the snapshot of an action cannot change after the agent proposes it. There is no
"edit" on an approved action. If the agent, or you, want different text, that is a new proposal:
a new action, with its own hash, its own policy decision and, when your policy asks for one, its
own approval. A change needs a new approval. The approval never covers a changed version.

The first action does not quietly turn into the second. It keeps the version that was approved.
Until the agent takes its execution token, it can be cancelled, and if nobody uses it, it ends
when its offer expires.

**The agent still does the work**

Levyrail does not run the action for your agent. Once the action is allowed or approved, the agent
asks for its execution token: one per action, valid for ten minutes at most. The agent does the
work itself, with its own access, and reports the result with that token. Levyrail holds no
customer passwords, tokens or funds.

That raises a fair question: what stops the agent from sending something else? Levyrail cannot
reach into your agent. What it can do is record exactly what was approved, and, where the
proposal declared a check, read the result back at the source and compare it with what was
approved. A result that does not match is not shown as verified. That is the subject of next
week's post.

**Why it matters**

An approval of an intent is hard to explain later. An approval of an exact version is a record:
who approved it, when, and the hash of what they saw. The receipt of each action keeps the rule
that matched, who approved it and when, what ran, what was checked and what it cost.

If your agents act on real systems, you should be able to point at the exact thing a person said
yes to.

Levyrail opens in January 2027, free during launch. Early access: levyrail.com/early-access

## X (thread)

1/ An AI agent asks "can I publish the weekly update?" and you say yes.

What did you approve? An intent. The text does not exist yet, or you have not read it. Your yes
covers whatever comes next.

2/ For anything that matters, a person should approve the exact version the agent will send.

In Levyrail, a proposal becomes a fixed snapshot with a hash. The approver sees that version, and
the approval carries its hash.

3/ The snapshot cannot change after the agent proposes it. Different text is a new proposal, with
its own hash and, when your policy asks, its own approval.

A change needs a new approval.

4/ The agent still does the work, with its own access, using a one-time execution token. Levyrail
records exactly what was approved and, where a check was declared, reads the result back.

Opens January 2027. Early access: levyrail.com/early-access

## LinkedIn

"Can I publish the weekly update?" "Yes."

That yes approved an intent, not a post. The text may not exist yet. The title can change, a
paragraph can appear, the target can move. Nothing ties the approval to what goes out.

For actions that matter, a person should approve the exact version an AI agent will send.

This is how Levyrail works when it opens in January 2027:

→ The agent proposes one action: target, content, estimated cost, and what to check afterwards.
→ Levyrail fixes it as a snapshot and hashes it. Your policy allows it, refuses it, or asks a
person.
→ The person sees that exact version and approves it in the dashboard. The approval carries the
hash of what they saw. Agent keys cannot approve.
→ The snapshot cannot change after proposal. Different text is a new proposal and, when your
policy asks, a new approval.
→ The agent does the work itself, with a one-time execution token, and reports back.

Afterwards, the receipt shows who approved what, and when, down to the hash.

Early access: https://levyrail.com/early-access

## Farcaster

An approval of "publish the weekly update" covers whatever text comes next. In Levyrail (opening
Jan 2027) a person approves the exact version: the proposal is a fixed snapshot with a hash, and
different text is a new proposal. levyrail.com/early-access

## Fact check

Checked against `origin/main` at `f30ae21c`, re-read at `c93f018c` (15 December 2026). Before posting, check that each
file still says the same.

| Claim                                                                                                      | Backed by                                                                                                                                                                                           | True at publish date if                                                                                                     |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Levyrail opens in January 2027, free during launch; no public service before                               | `infra/landing/public/index.html:92`, `early-access.html:9,42`, `status.html:42`                                                                                                                    | The site still says "Launching January 2027" and the post does not say it is live                                           |
| The agent proposes type, target, content or summary, estimated cost, how long the offer stands             | `docs/api-spec-v1.md` §4.1 (`type`, `payload`, `estimate`, `expires_at`); `docs/lev-013/spec.md` §4 (`summary`, target `{host, url}`); `how-it-works.html:425-427`                                  | §4.1 unchanged                                                                                                              |
| The proposal can declare what to check and what to expect; it is part of the snapshot                      | `docs/adr/ADR-006-generic-action-and-adapter-contract.md` §2.6; `docs/api-spec-v1.md` §4.1 ("If the payload declares a verification check, it is part of the snapshot")                             | ADR-006 §2.6 unchanged                                                                                                      |
| Snapshot and hash (fingerprint over the record)                                                            | ADR-006 §2.8 (`levyrail.action.v1`, SHA-256 of the RFC 8785 form); api-spec §4.1 (`snapshot_hash`)                                                                                                  | —                                                                                                                           |
| Policy: allow, refuse or ask a person                                                                      | api-spec §4.1 (`ALLOW`, `DENY`, `REQUIRE_APPROVAL`); `how-it-works.html` step 2                                                                                                                     | —                                                                                                                           |
| The approver sees the exact version and approves in the dashboard                                          | `infra/landing/public/how-it-works.html:435`                                                                                                                                                        | Approvals are still dashboard-only at launch (Slack/Telegram approvals are listed "not available", `integrations.html:114`) |
| The approval carries the hash; a wrong hash writes no approval                                             | api-spec §3.4 (`snapshot_hash`, `409 snapshot_mismatch`: "no approval is written")                                                                                                                  | —                                                                                                                           |
| Agent keys cannot approve                                                                                  | api-spec §1.2 ("Agent keys never hold `approvals:decide`"); `how-it-works.html:439`                                                                                                                 | —                                                                                                                           |
| The approval binds content, target, estimate and checks                                                    | api-spec §4.1 (estimate "is part of what the approver approves"); ADR-006 §2.8 snapshot shape (payload, target, estimate)                                                                           | —                                                                                                                           |
| The snapshot cannot change after proposal; different text is a new proposal with its own hash and approval | ADR-006 §2.6, §2.7 (`guard_actions` refuses updates); `docs/marketing/claims-audit.md` Summary ("A changed version is a new proposal with its own hash")                                            | Customers still get delegated mode only (`docs/BETA_SCOPE.md` §1.3)                                                         |
| "A change needs a new approval"; "the approval never covers a changed version"                             | `claims-audit.md` Summary and row approve-ai-agent-actions.html 9/17/36 (TRUE), fixes F1, F2                                                                                                        | —                                                                                                                           |
| The first action keeps its version; can be cancelled before the token; otherwise ends at expiry            | `claims-audit.md` Summary ("the old action stays `AUTHORIZED` until it expires or is cancelled"); api-spec §3.3, and §3.2 transition rules (`AUTHORIZED → CANCELLED / EXPIRED` while `NOT_STARTED`) | —                                                                                                                           |
| Levyrail does not run the action; one token per action, ten minutes at most; agent uses its own access     | ADR-007 §2.2, §2.3; api-spec §4.2 ("One token per action, ever", TTL ≤ 600 s); `how-it-works.html:443`                                                                                              | —                                                                                                                           |
| Levyrail holds no customer passwords, tokens or funds                                                      | `docs/BETA_SCOPE.md` §1.3                                                                                                                                                                           | —                                                                                                                           |
| Where a check was declared, Levyrail reads the result back; a mismatch is not shown as verified            | ADR-006 §2.6; `docs/lev-013/spec.md` §5 (`fail` on a declared check that does not match; `VERIFIED` only on `pass`)                                                                                 | —                                                                                                                           |
| Receipt: rule that matched, who approved and when, what ran, what was checked, what it cost                | `how-it-works.html:463-464`; api-spec §4.9 (`policy.matched_rules`)                                                                                                                                 | —                                                                                                                           |
| LinkedIn: the receipt shows who approved what and when, "down to the hash"                                 | api-spec §3.2 rules 5–6 (approver identity, `approval.snapshot_hash` equals `snapshot.hash`)                                                                                                        | —                                                                                                                           |
