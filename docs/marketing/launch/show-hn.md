# Show HN

> Draft — not published. Read the rules in [README.md](README.md) first.

**Post only when a visitor can sign up and try Levyrail the same day.** Show HN is for things people
can try now; a landing page or a waiting list is not allowed. If accounts are not open yet, do not post
Show HN, or wait until they are.

HN readers are technical and skeptical of marketing. Keep the text plain, say what it does and what
it does not do, and answer comments yourself. Post the link to the site, with this text as the first
comment.

## When

Thursday 28 January 2027, two days after Product Hunt, and only if the rule above holds that day.
See the dates in [README.md](README.md).

## Title (80 characters at most)

> Show HN: Levyrail – signed receipts of AI agent actions, checked at the source

Short form: "Show HN: Levyrail – signed receipts of what your AI agents did".

## URL

https://levyrail.com/

## Text (first comment)

> Hi HN, I'm Duc. Levyrail is a control layer for AI agents that change real things or spend money:
> publishing a post, sending an email, calling a paid API.
>
> The agent asks Levyrail before it acts. A policy allows the action, refuses it, or asks a person.
> If a person approves, the approval is bound to a hash of the exact content and target, so changing
> either afterwards invalidates it. The action then runs once, with a one-time token, after its cost
> is checked against a budget. After it runs, Levyrail reads the result back, where it can, from the source on its
> own and stores what it read. Everything ends in one receipt.
>
> A few design choices that may interest people here:
>
> - **"Verified" needs evidence.** An HTTP 200 from the executor does not count. If Levyrail could not
>   read the result back, the receipt says "self-reported" or "unknown", never "verified". A check
>   that reads something else says "mismatch" and names what differed.
> - **Receipts you can check without us.** A signed receipt is a compact JWS (Ed25519) over an
>   RFC 8785 canonical payload. The public keys are listed with no sign-in at
>   `/.well-known/levyrail-receipt-keys.json`, retired and revoked keys included, and a verifier never
>   fetches a key from a link inside a receipt. A signature proves what Levyrail recorded, not that it
>   is true.
> - **No blind retries.** Each attempt is recorded. If the outcome is unknown, Levyrail does not let
>   the action run again on its own: it tries to settle it by reading the result back, and otherwise
>   leaves it for a person.
> - **Money is never a float.** Amounts are integers in millionths of one currency. Estimated,
>   reserved, metered and reconciled cost are kept apart, and pending cost is never shown as 0.
> - **Tenant isolation in the database.** PostgreSQL row-level security on tenant data, with
>   adversarial tests that try to read and write across tenants.
> - **Append-only events.** A state change, its event and its job row commit in one transaction.
>
> The demo is an agent publishing to a WordPress site. Levyrail reads the post back from the site's
> API and the receipt says verified, with the evidence stored. On your own site it reads a public HTTPS
> page you name. Agents connect over a REST API, a Python SDK[PYPI_NOTE] or an MCP server, and approvals are given
> in the dashboard.
>
> What it is not: it does not hold money, and it makes no tax, invoice or compliance claim. It records
> and checks what your agents do. It checks only Notion pages and public pages you name today; every
> other system gets a "self-reported" receipt until a check exists.
>
> How it was built may also be of interest: I'm a solo founder, and the code is written by a team of
> AI coding agents with fixed roles, separate reviewers and an independent tester, coordinated through
> GitHub. More than [N] pull requests over [W] weeks. I wrote it up here: [BLOG_URL]
>
> It is free during launch (100 new actions and 20 verifications per day per account). I'd value hard questions,
> especially about the verification model and the cases where it can only say "self-reported".
