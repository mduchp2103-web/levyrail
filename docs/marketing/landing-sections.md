# Landing sections: outline for the redesign

Status: draft for C12 (design lead) and the maintainer. Owner: C6 (text and structure); C12 owns the
visuals, tokens and components (`docs/design/README.md`). Scope: `infra/landing/public/index.html`,
redesign window 23–28/12, desktop first (1280–1440 px), phone still good. Every section is one short
heading, one line and at most one visual; only sections 1, 3 and 4 move. The current page has 11
sections and about 900 words in `<main>`; the target is 8 sections and under 250 words of visible
body text.

## Positioning

Lead with proof, not control (coordinator decision of 17/12, ops #4 7821784484): verification at the
source, receipts a reader can check without Levyrail, then the approval step. Audience: agencies,
small businesses and no-code teams in the EU, with a public Free plan. "Control plane" is never a
headline phrase, and no competitor is named. "Control layer" in the README, `faq.html`, `about.html`
and `index.html` is reworded with the redesign, under a rule 9 OK for the merged tests that pin
those sentences (`landing.test.ts:491`, `landing-about-founder.test.ts:25`).

## Rules every section follows

- Each sentence is true on production on the day it is published (CLAUDE.md rule 10;
  `docs/marketing/differentiators.md` "General rules for every theme"; `claims-audit.md`).
- A section, tile or logo whose gate is not met is **not in the HTML at all**: not hidden, not
  greyed out, not "coming soon".
- Visuals show the product with sample data and say so ("Illustration · sample data"), as the
  current hero receipt does. No customer names, no numbers that are not measured, no logos of AI
  agent products (#1472), no GitHub links.
- Motion (C12, ops #4 7821321957): `transform` and `opacity` only, duration tokens, the final frame
  under `prefers-reduced-motion: reduce`. Sections 1 and 3 animate once; section 4's tiles animate
  only on hover or focus and once when they scroll into view (IntersectionObserver in the one script
  file). Every other section is static. Every loop stops after one pass; nothing autoplays without
  end.
- Performance: Lighthouse mobile ≥ 95 and desktop ≥ 95, CLS 0.
- CSP stays `script-src 'self'; style-src 'self'`: no inline style or script. Any script is one file
  under `infra/landing/public/`.
- Tokens (C12, 7821321957): the landing serves a copy, `infra/landing/public/tokens.css`, and a test
  fails unless it is byte-identical to `apps/web/src/design/tokens.css`. No build step: the site
  stays plain static files. C12 adds the file and the test with the hero PR.

## Sections, in order

| #   | Section            | Heading (draft)                                            | One line (draft)                                                                                                 | Moving visual                                                                                                       | Gate                                                                                      |
| --- | ------------------ | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 1   | Hero               | The maintainer's pick of the three options (ops #4)        | "Levyrail reads the result back where it happened, and every action ends in one receipt you can check yourself." | One action flows: propose → a person approves → Levyrail reads the result back → the receipt fills in. Sample data. | Live today, except "signed" on the receipt: add the signature line only with S1           |
| 2   | The gap            | "Agents can act. Few tools show what really happened."     | "A log says a request was sent. A receipt says who allowed it, what it cost and whether it is there."            | A log line beside a receipt with three answered rows (static)                                                       | Live today                                                                                |
| 3   | How it works       | "Approve before. Check after. One receipt."                | "Each step writes to the same record."                                                                           | The five steps as a strip that lights up in turn (policy, approval, execution, verification, receipt)               | Live today                                                                                |
| 4   | What sets it apart | "Built so you do not have to take an agent's word for it." | One line per tile, below                                                                                         | A bento of tiles; a tile animates on hover or focus, and once on scroll into view                                   | Per tile, below                                                                           |
| 5   | Getting started    | "Connect an agent in three steps."                         | "Copy the install prompt, let your agent add Levyrail, approve its first action."                                | The three steps as the dashboard shows them, with the approve button pressed (static)                               | Live today; "in N minutes" only with C5's measured number                                 |
| 6   | Works with         | "Works with"                                               | none                                                                                                             | A strip of system names, plain text or the system's own mark where allowed                                          | Only systems run end to end on production (C2's list); none of the AI agent product names |
| 7   | Pricing            | "Free during launch"                                       | "A daily limit on new actions. Paid plans are announced here before they apply."                                 | None (static)                                                                                                       | Live today; the limit number only as the API states it                                    |
| 8   | Call to action     | "Give your agents real work, and keep the receipts."       | none                                                                                                             | None (static); a sticky CTA on phones                                                                               | Sign up → `/sign-up` today; account creation at launch                                    |

FAQ, the comparison table and "who it is for" move to their own pages (`/faq`, `/levyrail-vs-*`,
`/how-it-works`), which already exist; the home page links to them from the footer and section 3.

## Section 4 tiles (the differentiators)

Each tile is one heading and one line, taken word for word from `docs/marketing/differentiators.md`,
and appears only when its gate there is met on production.

| Tile                       | Sentence in differentiators.md | Shown when             | Small visual                                       |
| -------------------------- | ------------------------------ | ---------------------- | -------------------------------------------------- |
| Checked at the source      | V1                             | V1 gate                | A post read back, "expected text found" appears    |
| Verified means evidence    | V2                             | V2 gate                | The evidence row unfolds under VERIFIED            |
| Signed receipts            | S1                             | S1 gate                | A signature line appears at the receipt's foot     |
| Check it yourself, offline | S2                             | S2 gate                | A receipt checked with no network icon             |
| Anchored on public chains  | A1                             | A1 gate (mainnet only) | A batch of receipts folds into one hash and a date |
| x402 payments on chain     | X1 (X2 adds Solana)            | X1 gate                | A payment row turns from self-reported to verified |
| Reports for your clients   | W1                             | W1 gate                | A monthly report under an agency's name            |
| EU VAT information         | E1                             | E1 gate                | A receipt shows the rule row and rate              |
| An open receipt standard   | R1                             | R1 gate                | The standard's page, with the verifier beside it   |

Until at least three tiles are live, section 4 shows only the live ones in a single row; with none
live, the section is not on the page.

## What C6 needs from others

- C12: the hero (after the mockup is approved) and the bento tile component (heading, line and a
  slot for the visual, so tiles are added or removed per gate with no layout change), the token copy
  and its test, and the visual review.
- The maintainer: the hero headline pick.
- C2: the end-to-end list for section 6. C5: the measured install time for section 5.
- Each feature owner: a line on ops #4 when its gate is met on production, so the tile can be added
  in the same release.

## "Control layer" rewording (drafts, with the redesign PR)

Proof first, then approval. Each new sentence goes in the redesign PR's description for C9's rule 9
OK (`landing.test.ts:491`, `landing-about-founder.test.ts:25`); the README line is not pinned.

| Where                          | Now                                                                                                             | Draft                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `README.md:5`                  | "Levyrail is a control layer for AI agents."                                                                    | "Levyrail checks what your AI agents actually did, and asks a person first when it matters."                                          |
| `faq.html:140` and its JSON-LD | "Levyrail is a control layer for AI agents."                                                                    | "Levyrail checks what your AI agents actually did, and asks a person first when it matters."                                          |
| `about.html:91`                | "a control layer that requires approval before AI agents act and independently verifies what they actually did" | "a service that independently verifies what AI agents actually did, and requires a person's approval before they act when it matters" |
| `index.html:382` (h3)          | "Add a control layer with a few calls"                                                                          | "Add approval and a receipt with a few calls"                                                                                         |

The rest of each paragraph stays; the FAQ answer's next sentence ("Before an agent takes a real
action…") already carries the approval step.
