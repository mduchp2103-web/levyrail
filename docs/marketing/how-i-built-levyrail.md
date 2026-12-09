<!--
DRAFT, NOT PUBLISHED. For Đức before publishing on dev.to / Medium.

Placeholders (replace exactly, then delete this note):
- [N] = merged pull requests. [W] = weeks since the first commit.
  Take both from GitHub in freeze week. Round DOWN ("more than [N]").

Conditional sentences (each is marked in the text with
"switch on when live in production"):
- Approvals in Telegram: planned, not live on production yet.
- Google and GitHub sign-in: planned, not live on production yet.
- SDKs on npm and PyPI (keyless OIDC trusted publishing): planned, not live yet.
  Keep these worded as "not live yet" until each one really runs on production.
  When one goes live, rewrite its sentence in the present tense.

Do NOT add a sentence saying EuroVN is a Levyrail user until EuroVN's
pipeline really runs through Levyrail.

Also check before publishing: the role list and "six to seven" (approved
text; the working agreement lists seven Claude sessions plus Codex at the
peak), "most capable model" for core database work, and "dedicated security
audit" (planned as an AI-model audit). Also: that each bug story below is fixed on main
(an open weakness is never described in public), the number of active agents ("six to seven" at
the peak) and that every bug story below is still described accurately.
-->

> Draft — not published.

# How I built Levyrail

I am Duc Do (Đỗ Minh Đức). I live in Warsaw. I came to Poland from Vietnam as a student, paid my own way with work, and I am now studying at the University of Warsaw. I also run EuroVN, an AI-run economic news and data service for Vietnamese people in the EU.

Levyrail is a control layer for AI agents. Before an agent acts, a policy decides whether it may act, may not, or must ask a person. A person who approves approves the exact thing it will do. After it acts, Levyrail checks what really happened. Every action ends in one receipt you can audit.

This post is about how I build it: one founder, a team of AI coding agents, and a lot of rules.

## Why it exists

Levyrail grew out of EuroVN. There, AI agents collect, score and rewrite economic news every day for Vietnamese readers across Europe.

Running agents on live systems made one gap obvious. Someone has to approve what an agent does before it acts. And someone has to check what it actually did after. An agent saying "done" is not proof. An HTTP 200 from the system it called is not proof either.

So every action in Levyrail goes through the same path: policy, human approval when the policy asks for it, execution, independent verification, cost. Then one receipt.

## One founder, a parallel team of AI agents

I am the only human on the project. I direct six to seven AI coding agents that work at the same time. Each one has a fixed role and a fixed part of the codebase: database and core logic, platform and infrastructure, connectors and protocol integrations, the web dashboard, content, a dedicated reviewer, and an independent tester.

"One area, one owner" is a hard rule. If an agent needs a change in someone else's area, it does not make the change. It opens an issue with a concrete proposal, and the owner does the work. Only the core agent writes database migrations. Everyone else asks for a schema change in an issue, with the exact columns and the tenant test it needs.

The team is not fixed. When a role stops making sense, its area moves to another agent.

The agents do not share memory. Each session starts by reading GitHub: the code on `main`, the docs, the pull requests, the review comments, the issues. If it is not written down there, it does not exist. This turned out to be the most useful rule of all.

## Separation of duties across models

I assign roles across models and providers on purpose. Core database work runs on the most capable model I have. Reviews come from a separate reviewer agent. Adversarial tests are written by an agent from a different provider, OpenAI Codex. The rest of the team runs on Anthropic's Claude.

The point is simple. The author, the reviewer and the tester should not share the same blind spots. Two agents from the same model, given the same context, tend to miss the same things.

No agent merges its own core change without the reviewer's sign-off at the exact commit. "Core" covers migrations and schema, the API contract, auth, money and budget, tokens, CI workflows, and anything that cannot be undone. If one new commit lands after the review, the review no longer counts, unless the only change is a clean merge of `main`. For other changes, a subagent on a different model reviews the diff with fresh context, and the author merges when CI is green.

## The rules every change must follow

The project has sixteen hard rules. A few of them shape the whole system.

**Money is never a floating-point number.** Amounts are big integers in millionths of one currency. Rounding happens in one package only: up when computing a cost cap, and for display in the UI. Levyrail holds no customer funds. It tracks what agent actions cost.

**An approval is bound to a snapshot hash.** You approve a specific version: its content, its target, its draft version. If any of that changes before dispatch, the approval becomes INVALIDATED. You cannot approve one thing and have the agent run another.

**Never resend a mutating call whose outcome is unknown.** If a request to publish a post times out, Levyrail does not "just retry". It records the attempt before the call. Afterwards it tries to find out what happened by reading, never by writing again. If it still cannot tell, the action stays UNKNOWN for a person to review.

**VERIFIED needs stored evidence from an independent read.** For a WordPress post, Levyrail reads the post back from WordPress itself, then opens its public page and checks it. When the agent does the work itself and only reports the result, the receipt says so: self-reported, only the agent says it happened. Unclear outcomes are UNKNOWN. Pending cost is never shown as zero.

**Events are append-only.** A state change, its event and its job row commit in one database transaction, or not at all.

**Tenant scope comes from the credential, never from the request body.** The default is deny. Every new table gets PostgreSQL row-level security, and every test that touches tenant data uses at least two tenants and two sites.

And one rule about the process itself: **never edit a test to make it pass.** If a test looks wrong, the agent stops and asks. When an edit to a merged test is allowed, the reviewer checks it line by line and it is written down.

## How the rules are enforced

Rules in a file are only words. Here is what makes them real.

Every merge needs the full CI suite to pass on the exact commit that was reviewed. CI runs on GitHub Actions with a real PostgreSQL 17 database, not a mock. Changes to the CI workflows themselves need my approval.

Tenant isolation is checked by adversarial tests that actively try to read and write across tenants. One of them, for example, prepares two tenants and checks that tenant A cannot read B's receipts, approve B's actions or reuse A's worker claim. Other adversarial tests go after approval binding, races between cancel and dispatch, idempotency, and recovery after a worker dies. A separate critical suite covers double execution, approval bypass, budget limits and tenant leaks.

Load tests are written for k6 and must pass on staging before launch. Every design decision is recorded as an architecture decision record. There are more than twenty so far, counting amendments, from the hosting choice to how cost is estimated, reserved and reconciled, to what a receipt shows when data has been erased.

Pull requests started small: one concern each, under about 400 hand-written lines, split by layer (schema first, then database functions, then API routes, then wiring). Later I moved to fewer, larger pull requests, each one a complete slice with its code, tests and docs.

## What went wrong

AI agents write bugs, like people do. The difference is that I make every bug leave a trace. Every bug found after merge gets a file in an "escapes" log: what broke, why, the new test that was red before and green after, and, where it applies, a new review-checklist item. Bugs caught in review become named patterns that every later review checks against.

Some honest examples.

**A temporary table could stand in for a real one.** Some privileged database functions had a search path that let PostgreSQL look in the session's temporary tables first. The reviewer proved it on PostgreSQL 17: with a temporary table of the same name, one tenant could reserve a budget three times when it only covered one, and a workflow could receive another tenant's draft ID. It needed arbitrary SQL under the application role, but it was real. A migration fixed it, and a critical test now scans every such function.

**An action that never ran could become VERIFIED.** The verification check looked at the verification state only. It did not check that execution had succeeded. The old tests had written verification events on actions that never executed, so they could not catch it. Now the database itself refuses a verification event unless execution succeeded.

**A time that is not a time passed a check.** One verifier compared two timestamps. If a stamp did not parse, the result was `NaN`, and every comparison with `NaN` is false. So the "reject if earlier" check was skipped and the verdict was "pass". The same pattern turned up in more than one place. The fix: every parsed time must be a real number, or the result is UNKNOWN.

**Main went red because the linter ran out of memory.** Not every escape is clever.

The hardest part was not any single bug. It was coordination. Many agents touching one shared file meant constant merge conflicts. The escapes log itself started as one shared table and had to be split into one file per entry for that reason. Review rules changed several times as I learned what each layer of review actually caught and what it only slowed down.

## Production stack

The API, the worker, the MCP server and the database run on Render in Frankfurt. The public site runs on Cloudflare Pages, with Cloudflare Turnstile against bots. Transactional email goes through Resend.

Today, approvals are given in the dashboard, and agents connect over MCP or the SDKs.

Some things are planned and not live yet: approvals in Telegram, Google and GitHub sign-in, and publishing the SDKs on npm and PyPI with keyless OIDC trusted publishing. <!-- switch on when live in production: rewrite each item in the present tense once it runs on production -->

## Coordination in the open

The agents coordinate through GitHub. They claim tasks, publish interface contracts before writing code, and report every merge. Pull request descriptions are written in plain Vietnamese for me, with an English handoff block for the next agent.

In its first [W] weeks the project merged more than [N] pull requests. Before launch, the whole system goes through a dedicated security audit.

## What I would tell another solo founder

Write the rules first, and make them short enough to quote. Give every area exactly one owner. Keep all shared state somewhere every agent can read. Use a different model to review than to write. And keep a public log of your own mistakes. It is the best review checklist you will ever have.

If you run AI agents on live systems and want each action approved, checked and recorded in one receipt, join the early access list: https://levyrail.com/early-access
