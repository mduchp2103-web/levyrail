# Product Hunt

> Draft — not published. Read the rules in [README.md](README.md) first.

## Name

Levyrail

## Tagline (60 characters at most)

First choice:

> Approve AI agent actions before they run. Verify after.

Alternatives:

- Trust your AI agents. Verify their work.
- Human approval and proof for every AI agent action

## Description (260 characters at most)

> Levyrail is a control layer for AI agents. Your rules decide what an agent may do, a person
> approves what matters before it runs, and Levyrail checks the result at the source after. Every
> action ends in one receipt. Free during launch.

## Topics

Artificial Intelligence · Developer Tools · Productivity

## Links

- Website: https://levyrail.com/
- Demo video: [DEMO_VIDEO_URL]

## Maker's first comment

> Hi Product Hunt, I'm Duc, the founder of Levyrail.
>
> I run EuroVN, an AI-run economic news and data service for Vietnamese people in the EU. Running agents on
> live systems made one gap obvious to me. Someone has to approve what an agent does before it acts.
> And someone has to check what it actually did after. An agent saying "done" is not proof.
>
> Levyrail sits between your agent and the systems it touches. Each action goes through five steps:
>
> 1. **Policy:** your rules allow it, refuse it, or ask a person.
> 2. **Approval:** a person approves the exact action, in one click, before it runs. If the content
>    changes after approval, the approval no longer applies.
> 3. **Execution:** the action runs once, with its cost checked against your budget first.
> 4. **Verification:** where it can, Levyrail reads the result back from the source and stores what
>    it read.
> 5. **Receipt:** who asked, who approved, what happened, what was checked and what it cost, in one
>    place.
>
> Receipts are honest about what was checked. **Verified** means Levyrail read the result back
> itself. **Self-reported** means it only has the agent's (or a person's) word. **Unknown** means the outcome is not
> clear yet, and a person reviews it. Levyrail never lets an action whose outcome is unknown run again on its own: it tries to settle it by reading the result back, and otherwise leaves it for a person.
>
> The demo shows an agent publishing a post on a WordPress site. Levyrail reads the post back from
> the site and the receipt says verified, with the evidence.
>
> Developers connect through a versioned REST API, a Python SDK[PYPI_NOTE] or an MCP server. Approvals are given
> in the dashboard.
>
> It is free during launch, with a limit of 100 new actions per day per account. Paid plans come later
> and will be announced on the site before they apply.
>
> I built it as a solo founder directing a team of AI coding agents, under the same rules Levyrail
> enforces: every change reviewed by someone other than its author, and tested by an independent
> tester. I wrote about how that works here: [BLOG_URL]
>
> I would love to hear what your agents do today that you would want a person to approve first.
