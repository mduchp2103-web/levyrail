# Landing text to switch on

> Working list for freeze week (#278 7566462594 item 3). Nothing here is live yet.

The landing says only what runs on production today. Each item below is a sentence that is held back,
or worded as "at launch", "coming" or "not live yet", until its feature runs on production. In freeze
week the owner of each page (CLAUDE.md rule 15) switches the items on in one pass.

## How to use this list

1. An item is switched on only when the feature **runs on production**: C2's smoke test after a
   deploy (#278) shows it working. Code merged on `main` is not enough.
2. Change the page's text, then the tests that pin the old text (listed per item). Editing a merged
   test makes the PR `core` (CLAUDE.md rules 9 and 14): say old → new in the PR body and ask C4.
3. Tick the item here and link the PR. If a feature misses launch, leave its item unticked. The page
   keeps its current, true wording.
4. New wording for a switched-on item comes from the founder or the coordinator. Where this list
   gives wording, it reuses text that is already approved.

Line numbers are from `main` on 9 December 2026. Search for the quoted text if they have moved.

**Refresh of 28 December 2026 (release `c32d993b`):** sections A to L below are kept as written, but
their quoted text was checked against the site and eleven items no longer match it: 6, 9, 19, 20,
24 (the second quote), 25, 26, 30 (the first quote), 38, 46 and 47, counting the items from the
top. Their sentences were reworded after 9 December, so search for the feature in section M, which
lists every pre-launch phrase on the site at the release and is the list to work from on launch day.

## A. Accounts open (launch day)

- [ ] `index.html:90` eyebrow "Launching January 2027", and `index.html:466` "Launching January 2027.
      One email when your account is ready."
- [ ] `index.html:454–456`, FAQ "When can I use it?": "Levyrail launches in January 2027, … Join the early
      access list and we will write to you when your account is ready."
- [ ] Every "Get early access" button (`/early-access`, on every page): sign-up instead, once sign-up
      is open to everyone. The early-access form stays until then. The form is also a
      function: `_routes.json:3` routes `/early-access` to `infra/landing/functions/`, covered by
      `landing-function.test.ts`.
- [ ] Banner "PRE-LAUNCH · final at launch in January 2027" on `docs.html`, `docs-api.html`,
      `docs-mcp.html`, `docs-python.html`, `docs-quickstart.html` and `docs-receipts.html` (line 50 on
      each).
- [ ] `docs-quickstart.html:58` "Accounts open at launch; get early access and we will write when
      yours is ready."
- [ ] `integrations.html:41` "when accounts open in January 2027".
- [ ] `status.html:9` and `:16` (meta): "The Levyrail status page comes at launch in January 2027. Until
      then there is no public service to report on."; `status.html:40` "Status page coming at launch.";
      `status.html:42` "Levyrail opens in January 2027. Until then there is no public service to report on."
      Switch on with the real status page.
- [ ] `terms.html:113`: "This draft will be replaced by the final terms before the launch." Check
      `privacy.html:43` and `terms.html:43` ("still being built, this page says so") as well.
- [ ] `faq.html:163` and `faq.html:75` (JSON-LD): "At launch, you can ask for your account and its data
      to be deleted."; `security.html:56`: "At launch: on request by email, we delete your account and
      its data." → present tense.
- [ ] `early-access.html:9`, `:16` (meta) and `:40`: "Launching January 2027".
- [ ] `thanks.html:34`: "when your account is ready, in January 2027."
- [ ] `docs.html:58–59`: "Levyrail opens in January 2027. These pages describe the service as it will be
      at launch".
- [ ] `security.html:40`: "What we can say today, before launch."
- [ ] `privacy.html:39` and `terms.html:39`: banner "DRAFT · not yet reviewed by a lawyer".
- [ ] `about.html:122` ("must pass on staging before launch") and `about.html:137` ("Before launch, the
      whole system goes through a dedicated security audit"): after launch these must have happened,
      or be reworded.

Tests: `infra/test/landing.test.ts` pins "Launching January 2027", "PRE-LAUNCH", "Status page
coming" and "comes at launch" (around lines 275, 374 and 579), the `security.html` sentence (around line 430) and the
`faq.html` JSON-LD answer (around line 484). Several tests pin `/early-access` links (`landing.test.ts`, `landing-content.test.ts`,
`landing-function.test.ts`, `landing-scope-audit.test.ts`, the `landing-vs-*.test.ts` and
`landing-guides*.test.ts` files).

## B. Demo receipts

- [ ] `index.html:212–214`: "Two setups are being connected for launch to show both halves. The
      receipts below are illustrations with sample data; real receipts, with private data hidden,
      replace them at launch."
- [ ] `index.html:124`, `:239` and `:264`: "Illustration · sample data". Replace each with a real
      receipt, with private data hidden, once the setup it shows runs on production.
- [ ] Do not add a sentence saying EuroVN uses Levyrail until EuroVN's pipeline really runs through
      it.

Tests: `landing.test.ts` (around line 296) requires `index.html` to have as many `class="receipt"` as
"Illustration · sample data" labels, and to mention EuroVN. Replacing one receipt at a time breaks
that count, so change the test in the same PR.

## C. Connecting agent tools without code

- [ ] `index.html:9` meta description: "No-code connection at launch."
- [ ] `index.html:97`: "Connecting your agents without code is being built for launch."
- [ ] `index.html:282`: "At launch you connect the agent tools you already use without writing code."
- [ ] `index.html:388`, comparison table: "Yes, at launch".
- [ ] `index.html:431–432`, FAQ "Do I need to write code?": "that is being built now".

Tests: `landing.test.ts` (around lines 305–317) requires `index.html` to say "being built for launch",
"at launch" and "Yes, at launch". Switching on C and D together must leave at least one "at launch" on `index.html`, or change that
test in the same PR.
`landing-x402-facts.test.ts` forbids "being built for launch" and "at launch" on the x402 pages; do not
add them there.

## D. SDK packages

- [ ] Python SDK on PyPI: `docs-python.html:9` and `:16` (meta: "On PyPI at launch.") and
      `:52–56` ("Not on PyPI yet: it will be published as `levyrail` at launch.").
- [ ] Python SDK on PyPI: `integrations.html`, the "Python and TypeScript SDKs" row ("the Python SDK
      will be on PyPI at launch").
- [ ] Python SDK on PyPI: `index.html:302` ("A versioned REST API, a Python SDK and an MCP server come
      at launch.").
- [ ] TypeScript SDK on npm: the same `integrations.html` row ("the TypeScript SDK will come to npm
      later").
- [ ] Both: `about.html:130`, "and SDK packages on npm and PyPI are not live yet". Switch each one on
      only when it is published (keyless trusted publishing).

Tests: `landing.test.ts` pins "Not on PyPI yet" (around line 582) and the integrations SDK row word for
word (around line 394). `landing-about-founder.test.ts` pins "not live yet" and forbids "trusted publishing" and "are
published to" in the `about.html` section, so new wording there changes that test too.

## E. Approval channels other than the dashboard

- [ ] `about.html:130`: "More approval channels … are not live yet". The HTML comment at
      `about.html:131` (#278 7554222732) says to replace it with the approved wording, one channel at
      a time.
- [ ] `integrations.html`, "Coming soon": "Approvals in Telegram and Slack". Move each channel up to "At
      launch" only when it runs on production.
- [ ] `levyrail-vs-approval-tools.html:164`: "Not at launch; approvals are in the dashboard".

Tests: `landing-about-founder.test.ts` asserts that `about.html` does not contain "Telegram". That
assertion changes in the same PR. `landing-content.test.ts` pins "Not at launch". Several `landing-*`
tests forbid "Telegram" or "Slack" on their pages, so check each test a channel's PR touches.

## F. Google and GitHub sign-in

- [ ] `about.html:130`: "Google and GitHub sign-in … are not live yet".

Tests: `landing-about-founder.test.ts` (it also forbids OAuth wording on `about.html`).

## G. Integrations listed as "Coming soon"

`integrations.html:103–113`: n8n node, Shopify, Notion, Stripe refunds, Gmail, Slack.

- [ ] Shopify: move it to "At launch", with what it really does (connect and the independent check).
- [ ] Notion: the same.
- [ ] Slack (install and approve): the same. This also changes item E.
- [ ] n8n node, Stripe refunds, Gmail: only if they are on production by freeze week.

Tests: `landing.test.ts` (around lines 380–409) requires exactly 6 rows in the "At launch" table, each of
n8n, Shopify, Notion, Stripe, Gmail, Slack and Telegram under "Coming soon" and not under "At launch",
and "Not available at launch." Every move changes that test.

The integration docs themselves belong to C3 (`docs/integrations/**`).

## H. Sandbox keys (ADR-014)

Code on `main`: #1133, #1136 (migration 0094), #1138, #1141, #1145, #1153, #1155, #1156, #1161,
#1169. The facts are in `docs/api-spec-v1.md` §4.16 and ADR-014. The landing does not mention
sandbox keys today, and no landing test mentions them.

- [ ] Add sandbox keys, for example to `docs-quickstart.html` and the FAQ, only when C2's smoke shows a
      sandbox key working on production. The wording needs the coordinator's approval. Facts it may use,
      from api-spec §4.16 and #1155:
  - A signed-in person makes a sandbox key on the dashboard's API keys page (#1155; `POST /v1/api-keys`,
    session only). It is an agent key that runs the whole flow
    (propose, approval, token, report, receipt) without touching the org's real budget.
  - Its actions are held on a separate sandbox budget, marked `sandbox: true` on the receipt and
    labelled SANDBOX in the dashboard. The real budget and the report count none of them.
  - Policy, kill switch, rate limit and the daily quota apply as for a real key. `VERIFIED` still
    needs stored evidence.
  - Approval is in the dashboard only.
- [ ] Do not say:
  - that the sandbox works for WordPress or a connector. A sandbox key proposes `http.request` and
    `custom.*` only; any other type is `422 sandbox_type_unsupported`.
  - that a sandbox action "has no effect". The customer executes in delegated mode, so SANDBOX
    says only that the action was proposed with a sandbox key, its cost went to the sandbox budget,
    not the org's real one, and Levyrail made no managed call. It does not say the customer's own
    call had no effect (ADR-014 §2.6).
  - "test key". `lr_test_` keys and trials are not the sandbox (api-spec §4.16).

## I. Spending limits on the receipt

- [ ] `ai-agent-spending-limits.html:106`: "Showing the wallet's limits on the receipt is coming."

Tests: `landing-x402-facts.test.ts` pins "is coming".

## J. Numbers for freeze week

- [ ] `about.html:136` (HTML comment, #278 7554222732): add "In its first [W] weeks the project merged
      more than [N] pull requests." with the real GitHub numbers, rounded down.
- [ ] The same [N] and [W] in the launch post drafts (`docs/marketing/launch/`, #1142).

## K. "At launch" wording after launch

Once launch has happened, "at launch" in these headings and answers reads as a future event. Change
it to present tense in one pass, keeping the facts:

- [ ] "What does Levyrail verify at launch?" on the six `levyrail-vs-*.html` pages (heading and
      JSON-LD).
- [ ] "What can Levyrail verify at launch?" on `verify-ai-agent-actions.html`.
- [ ] `glossary.html:91` and `:210`: "How Levyrail works at launch".
- [ ] `levyrail-vs-workflow-automation.html:202`: "at launch, a public page the agent names".
- [ ] `integrations.html:9` and `:16` (meta: "at launch"), and `integrations.html`: the "At launch" heading, its table caption and the lead "We only list a tool
      as at launch when it exists today".

## L. Public receipts (ADR-005 §2.11)

Code, all merged on 10 December: #1177 (migration 0097 `receipt_publications`), #1178 (the public
shape of a WordPress receipt), #1183 and #1184 (publication and the public projection), #1186
(`GET /public/receipts/{public_id}`), #1187 and #1190 (api-spec §6.6) and #1188 (the public link on
the private receipt in the dashboard). Both routes are `implemented` in `docs/api-spec-v1.md` and
`apps/api/openapi.json`; what is left is production.

- [ ] `docs-receipts.html`, "Sharing": "Public links to receipts are not available yet." Switch on
      only when C2's smoke opens a public receipt on production.
      Facts the new wording may use, from ADR-005 §2.11, api-spec §6.6 and, for sandbox receipts,
      §4.16:
  - A signed-in person of the action's org chooses to make a receipt public, and can withdraw it.
    A withdrawn link stays dead; publishing again makes a new link.
  - Only an action that succeeded and that Levyrail verified by its own read of a public address can
    be public. A self-reported, observed, unknown, dev-allowed or sandbox receipt cannot.
  - The public page shows the action and its passing public checks. It never shows the tenant,
    user, agent or key ids, or any credential.
- [ ] Do not say that every receipt can be shared. Do not show a real public link on the landing until
      the founder chooses which receipt to publish (see B).

Tests: `landing-scope-audit.test.ts` pins the sentence (line 37), forbids "publish a/the
receipt(s)/link(s)", "read-only link" and "auditor" in the article (lines 34–36). Its check of the api-spec row (lines 38–41) accepts
`planned` or `implemented`, so it needs no change. The sentence changes in the switch-on PR; the
forbidden words change only if the new wording uses them. Each is a merged-test edit, so `core`.

## M. Every pre-launch phrase on the site at `c32d993b`

Found by searching the pages and `llms.txt` for "at launch", "when accounts open", "not on npm",
"not on PyPI", "planned", "Coming soon", "being built", "switched on", "before launch",
"January 2027" and "PRE-LAUNCH". Each row is switched on by the feature in its heading, and only
when that feature runs on production (rule 1 above). Items that stay true after launch are not
listed. A row of section M replaces the item of A to L on the same text.

### M1. Accounts open

- `index.html`: the eyebrow "Launching January 2027"; FAQ "When can I use it?" ("Levyrail launches in
  January 2027, free during launch…").
- `early-access.html`, `thanks.html`, `try-again.html`: the eyebrow "Launching January 2027";
  `thanks.html` "We will write again when your account is ready, in January 2027".
- The banner "PRE-LAUNCH · final at launch in January 2027" on `docs.html`, `docs-api.html`,
  `docs-mcp.html`, `docs-python.html`, `docs-quickstart.html`, `docs-receipts.html` and
  `receipt-standard.html`.
- `docs.html`: "Levyrail opens in January 2027" and "These pages describe the service as it will be at
  launch".
- `docs-quickstart.html`: "Accounts open at launch; get early access and we will write when yours is
  ready".
- `index.html` and `integrations.html`: "When accounts open, its MCP server has a verify tool…" (the
  integrations card says "When accounts open, it has a verify tool…").
- `status.html`: "Status page coming at launch" and "Levyrail opens in January 2027".
- `security.html`: "What we can say today, before launch".

### M2. Python SDK on PyPI, TypeScript SDK on npm

- `index.html` and `integrations.html`: "The Python SDK will be on PyPI at launch".
- `docs-python.html`: "Not on PyPI yet: it will be published as levyrail at launch".
- `index.html`: "The TypeScript SDK has the same verify calls, without the framework hooks (not on npm
  yet)".
- `integrations.html`: "The TypeScript SDK will come to npm later".
- `about.html`: "More approval channels, Google and GitHub sign-in, and SDK packages on npm and PyPI
  are not live yet" (also M4 and M5).

### M3. Connecting agent tools from the dashboard

- `index.html`: "At launch you connect the agent tools you already use from your dashboard; that is
  being built now".
- `compare.html`: "Works without code" → "Yes, at launch".

### M4. Approval in a chat app

- `levyrail-vs-approval-tools.html`: "Approve from a chat app" → "Not at launch; approvals are in the
  dashboard". The docs already say "or, if you turn it on, in a linked chat account"; the two must
  agree on launch day.

### M5. Google and GitHub sign-in

- `about.html`, the sentence of M2.

### M6. Tools and steps "at launch"

- `integrations.html`: n8n "At launch: a Levyrail Verify step after the node that did the work".
- `integrations.html`: Make and Zapier "Coming soon: a step-by-step guide for its HTTP module, on this
  site at launch".
- `index.html` (the n8n tab) and `integrations.html` (the n8n card): "Planned for launch and not
  released yet".
- `docs-mcp.html`: "Three more tools check results, when they are switched on for your account" (the
  wording of this sentence changes in #2819).

### M7. Anchoring and the EU time stamp

- `integrations.html`: "Anchored and timestamped · Base · At launch: a daily fingerprint of the
  receipts, written to Base".
- `index.html`: "Day's fingerprint … Base · At launch", with a link to Basescan.
- `index.html` and `integrations.html`: "EU time stamp · Coming soon" ("An EU time stamp on that
  fingerprint is coming soon").
- The receipt standard says a receipt is "signed; not yet anchored" until this runs.

### M8. Paying per verification

- `index.html`: "Pay per verification, and agents that pay by themselves over x402: planned".
- `integrations.html`: Solana "Later · Planned".

### M9. Data deletion, audits and real receipts

- `faq.html` and `security.html`: "At launch, you can ask for your account to be closed and its
  personal data deleted or redacted" (`security.html`: "At launch: on request by email…").
- `about.html`: "Load tests are written for k6 and must pass on staging before launch"; "Before launch,
  the whole system goes through a dedicated security audit…".
- `how-it-works.html`: "…illustrations with sample data; real receipts, with private data hidden,
  replace them at launch" (also section B).

### M10. Kept after launch

These name the launch only as a moment and stay true; change them only if their facts change.

- The FAQ "What does Levyrail verify at launch?" on the six `levyrail-vs-*.html` pages, "What can
  Levyrail verify at launch?" on `verify-ai-agent-actions.html`, and "at launch, a public page the agent
  names" on `levyrail-vs-workflow-automation.html`. After launch, "at launch" → "today".
- "How Levyrail works at launch: your agent does the work itself" in `glossary.html` and `llms.txt`.
- "Where something is still being built, this page says so" in `privacy.html` and `terms.html`.
