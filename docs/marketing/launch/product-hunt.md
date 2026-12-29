# Product Hunt

> Draft — not published. Read the rules in [README.md](README.md) first.

## When

Tuesday 26 January 2027, 09:01 Warsaw time (00:01 Pacific, when the Product Hunt day starts).
See the dates in [README.md](README.md).

## Name

Levyrail

## Tagline (60 characters at most)

First choice:

> Check what your AI agents did, with a signed receipt

Alternatives:

- Check what your AI agents did.

## Description (260 characters at most)

> Levyrail checks what your AI agents did, at the source where it can, and gives a signed receipt
> your client can open. Before an agent acts, it can also ask your rules and a person. Connect over
> MCP, the Python SDK or the REST API. Free during launch.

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
> clear yet, and a person reviews it. When Levyrail reads something else, the check says
> **mismatch** and names what differed. Today it reads a Notion page, or a public page you name,
> such as a published WordPress post.
>
> Receipts are signed with Ed25519, or say why they are not. With a saved copy of Levyrail's public
> keys, you or your client can check one off-line, without asking Levyrail. A signature proves what
> Levyrail recorded, not that it is true. Levyrail never lets an action whose outcome is unknown run again on its own: it tries to settle it by reading the result back, and otherwise leaves it for a person.
>
> The demo shows an agent publishing a post on a WordPress site. Levyrail reads the post back from
> the site and the receipt says verified, with the evidence.
>
> Developers connect through a versioned REST API, a Python SDK[PYPI_NOTE] or an MCP server. Approvals are given
> in the dashboard.
>
> It is free during launch, with a limit of 100 new actions and 20 verifications per day per account. Paid plans come later
> and will be announced on the site before they apply.
>
> I built it as a solo founder directing a team of AI coding agents, under the same rules Levyrail
> enforces: every change reviewed by someone other than its author, and tested by an independent
> tester. I wrote about how that works here: [BLOG_URL]
>
> I would love to hear what your agents do today that you would want a person to approve first.
