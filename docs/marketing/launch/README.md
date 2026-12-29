# Launch post drafts

> Drafts — not published. For the founder to post by hand on launch day.

## Dates

Set on 29/12/2026 (ops 8178195422, decision 1). Times are Warsaw time.

| Date                     | What                                                                  | Drafts                               |
| ------------------------ | --------------------------------------------------------------------- | ------------------------------------ |
| Monday 11 January 2027   | The first 10 to 30 invited people get their accounts                  | [agencies.md](agencies.md) (invites) |
| Tuesday 26 January 2027  | Product Hunt, posted at 09:01 Warsaw (00:01 Pacific, the day's start) | [product-hunt.md](product-hunt.md)   |
| Thursday 28 January 2027 | Show HN                                                               | [show-hn.md](show-hn.md)             |

LinkedIn and Reddit go out on or after 26 January, not on the same day as Show HN. Show HN still needs open
sign-up on 28 January (see its own rule); if sign-up is invite-only that day, move it, do not post it.

One file per channel:

| File                               | Channel                                                   |
| ---------------------------------- | --------------------------------------------------------- |
| [product-hunt.md](product-hunt.md) | Product Hunt: tagline, description, maker's first comment |
| [show-hn.md](show-hn.md)           | Hacker News "Show HN": title and text                     |
| [linkedin.md](linkedin.md)         | LinkedIn: founder post                                    |
| [reddit.md](reddit.md)             | Reddit: r/AI_Agents and r/SideProject                     |
| [agencies.md](agencies.md)         | Five short messages to agencies                           |

## Source of the wording

The text comes from the live site, not from new claims:

- `infra/landing/public/index.html`: "Prove your AI agents did the work.", "Levyrail re-checks
  results at the source where it can, and keeps one receipt per action, ready to show your
  client.",
  "Guardrails included", the five steps, the three receipt states, "Free during launch: 100 actions per
  day per account", "Launching January 2027".
- `infra/landing/public/about.html`: the approved founder bio (#278 7557113595) and "How Levyrail
  is built".

If the site's wording changes before launch, change these drafts to match. The site wins.

## Placeholders

Replace each one exactly, then delete it from this list. Never publish a post with a `[...]` left in it.

| Placeholder        | What goes there                                                                    | Where to take it from                       |
| ------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------- |
| `[N]`              | Merged pull requests, rounded down ("more than [N]")                               | GitHub, freeze week                         |
| `[W]`              | Weeks since the first commit                                                       | GitHub, freeze week                         |
| `[DEMO_VIDEO_URL]` | The demo video                                                                     | `docs/marketing/video-scripts.md`, once cut |
| `[BLOG_URL]`       | Where "How I built Levyrail" is published                                          | dev.to or Medium, once posted               |
| `[PYPI_NOTE]`      | Nothing if `pip install levyrail` works on the day; otherwise " (not on PyPI yet)" | PyPI, the day of posting                    |

## Rules for every post

- Only what is true on production on the day the post goes out. Anything not live yet is either left
  out or said as "not live yet". Today that covers: approval channels other than the dashboard,
  Google and GitHub sign-in, SDK packages on npm and PyPI, and connecting agent tools without code
  (the site says "being built for launch"). On the day, also check that the REST API and the MCP
  server answer on production; if one does not, leave it out of the sentence that names it
  ("connect through …"). Check the list in `to-enable.md` (in this folder once its PR merges) in freeze week.
- No invented numbers, customers, logos, quotes or testimonials. Numbers are placeholders until
  they are read from GitHub or production.
- Do not say EuroVN uses Levyrail until EuroVN's pipeline really runs through it.
- "Verified" means Levyrail read the result back from the source and stored what it read. Never use
  it for a success reply from the agent.
- Levyrail holds no customer funds and makes no tax, invoice or compliance claim. Do not imply
  otherwise ("compliant", "audit-ready for regulators", "secure your payments").
- Links point to `https://levyrail.com/` pages that exist. The posts link the home page, whose call
  to action is early access until sign-up is open to everyone; switch it in freeze week (`to-enable.md`, item A).
