# Reddit

> Draft — not published. Read the rules in [README.md](README.md) first.

Before posting, read each subreddit's current rules (self-promotion, flair, link posts, account age)
and follow them; they change. Post from the founder's own account, say plainly that the poster is the founder, and
answer comments himself. Do not post both on the same day. Post on launch day; if accounts are not
open to everyone yet, say "opening for early access" instead of "now launching".

## r/AI_Agents

A discussion post: the problem first, the product second. Use the flair the subreddit asks for
when you mention your own product.

**Title**

> How do you know your agent actually did what it says it did?

**Body**

> I run agents on live systems (an AI-run news service for Vietnamese people in the EU), and that
> made one gap obvious to me. It was not the model. It was the gap around each action:
>
> - Did a person allow this before it ran, or did it just go?
> - Did it stay inside the budget?
> - Did it really happen? The agent says "published". The API returned 200. Neither is proof that
>   the post is live with the right text.
>
> What I ended up building, and now launching, is a control layer called Levyrail (I'm the founder).
> The agent asks it before acting:
>
> 1. A policy allows the action, refuses it, or asks a person.
> 2. The person approves the exact action. The approval is bound to the content and target, so if
>    either changes afterwards, it no longer applies.
> 3. The action runs once, after its cost is checked against a budget.
> 4. Where it can, Levyrail reads the result back from the source on its own and stores what it read.
> 5. One receipt per action: who asked, who approved, what happened, what was checked, what it cost.
>
> The receipt says "verified" only when Levyrail read the result back itself. Otherwise it says
> "self-reported", or "unknown" when the outcome is unclear and a person needs to look. It never lets an action whose outcome is unknown run again on its own: it tries to settle it by reading the result back, and otherwise leaves it for a person.
>
> It connects over a REST API, a Python SDK[PYPI_NOTE] or an MCP server, and approvals are given in the
> dashboard. Free during launch: https://levyrail.com/
>
> I'm curious how others here handle this today. Do you gate actions with a human step, check
> results after the fact, or trust the agent and read the logs?

## r/SideProject

A build story. The subreddit expects the maker to share what they made and how.

**Title**

> I built a control layer for AI agents as a solo founder, with a team of AI coding agents writing the code

**Body**

> Hi r/SideProject, I'm Duc, a founder based in Warsaw. I'm launching Levyrail today.
>
> **What it is:** AI agents can publish posts, send emails and call paid APIs. Levyrail sits in front
> of those actions. Your rules decide what an agent may do, a person approves what matters before it
> runs, and afterwards Levyrail checks the result at the source on its own. Every action ends in one
> receipt. The demo shows an agent publishing to a WordPress site, with Levyrail reading the post back
> and storing the evidence.
>
> **Why:** I also run EuroVN, an AI-run economic news and data service for Vietnamese people in the
> EU. Running agents on live systems every day showed me the gap: someone has to approve what an
> agent does before it acts, and check what it actually did after.
>
> **How it was built:** I'm one person, so the code is written by six to seven AI coding agents from
> Anthropic and OpenAI, working in parallel. Each has a fixed role and a fixed part of the codebase:
> core and database, platform, integrations, the web dashboard, content, a reviewer, and an
> independent tester. Every change is reviewed by someone other than its author, every merge needs the full test suite green on
> the exact commit, and tests written by a different provider's agent try to break tenant isolation.
> They coordinate in the open on GitHub. More than [N] pull requests over [W] weeks so far.
>
> **Stack:** TypeScript, PostgreSQL 17 with row-level security, Render in Frankfurt, Cloudflare
> Pages and Turnstile, Resend for email.
>
> The longer write-up is here: [BLOG_URL]
>
> It's free during launch, with a daily limit on new actions: https://levyrail.com/
>
> Happy to answer anything about the product or about running a team of AI agents.
