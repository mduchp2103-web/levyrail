# Differentiators: candidate sentences and their gates

## Status

Draft. None of these sentences is on the landing, and none may be put there now. Each sentence may
go live only when its gate below is met **on production**, not on staging and not in a merged PR
alone. Publishing any of them needs maintainer approval. Facts were checked against `origin/main` at
`ac52eaba` (17 December 2026). Levyrail opens in January 2027; until then there is no public service
(`infra/landing/public/status.html:42-44`), so no gate below is met today.

## How to use

- Pick one sentence per theme. Each has a headline and one supporting line; use them together.
- Before publishing, re-check the gate and the status against the repository, and move the sentence
  through `docs/marketing/claims-audit.md` (verdict TRUE, with its source).
- Keep the wording as written. If a word must change, re-check it against the "Do not say" list of
  its theme and against the general rules below.
- General rules for every theme: only true statements; no numbers, customers, logos or quotes; no
  "many teams" or "most teams"; no competitor names and no AI agent product names (system and chain
  names only where the gate makes them true); Slack is not live; Levyrail holds no customer funds
  and makes no tax, invoice, legal or compliance claim; an agent key never approves, a person does;
  never describe Levyrail's access to a customer system as "read-only".

## 1. Verification at the source

What is true: after an action runs, the worker reads the result back from the system that was
changed, on its own and not through the agent (`apps/worker/src/verify/run.ts`, `public.ts`,
`http-check.ts`, `rest.ts`). A check passes only on its stored evidence (address, status, body hash,
markers, time). `VERIFIED` means every planned check passed (api-spec §3.2 rule 13). The
verification status is `VERIFIED`, `FAILED`, `UNKNOWN` or `NOT_CHECKED`; the evidence level is
`verified`, `observed` or `self_reported` (api-spec §4.9; ADR-007 §2.8). At launch the checks are
WordPress, a public URL and a generic HTTP check; anywhere else the outcome is self-reported
(`docs/BETA_SCOPE.md` item 6, LEV-013).

**V1. Levyrail checks the result where it changed.**

After the action, Levyrail reads the result back from the target system itself. A success reply from
the agent does not count.

- Gate: the `verify` job running on production for actions of real customers, with the launch checks
  `rest_readback`, `public_url` and `http_check` (LEV-013; api-spec §3.2 rule 13;
  `docs/lev-013/spec.md`).
- Status today: code merged (`apps/worker/src/verify/*`); LEV-013 still open in `docs/BETA_SCOPE.md`
  (due 17 Dec); not on production (no public service until January 2027).

**V2. Verified means evidence, not a reply.**

A receipt says VERIFIED only when every planned check passed on Levyrail's own read, and the
evidence of that read is stored with it.

- Gate: as V1, plus the receipt on production showing the stored check results
  (`GET /v1/actions/{id}/receipt`, api-spec §4.9).
- Status today: code merged (rule 13 of api-spec §3.2; evidence objects in
  `apps/worker/src/verify/public.ts:66-110`); not on production.

**V3. When Levyrail cannot check, the receipt says so.**

Where no independent read is possible, the outcome is labelled self-reported. When the outcome is
unclear, it says UNKNOWN, and a person reviews it.

- Gate: as V1, plus the dashboard on production showing the evidence level and the UNKNOWN review
  path (the resolution route of api-spec §4.7 and its dashboard screen).
- Status today: code merged (api-spec §4.9; `docs/BETA_SCOPE.md` item 6); LEV-013 still open; not on
  production.

**Do not say (theme 1):** "verifies every action", "always verified", "guaranteed", "proof that it
worked", "100%", "real-time verification", "AI-verified", "the agent verifies"; "verified" for a
self-reported, observed, `UNKNOWN` or `NOT_CHECKED` outcome; "checks Shopify, Notion, Stripe, Gmail
or Slack" (not at launch); anything that says Levyrail executes the customer's action in delegated
mode.

## 2. Signed receipts

What is true: ADR-018 (format, JWS, JWKS, verifier) and ADR-018a (keys, who signs) are **Proposed**.
Merged: migration `0114_receipt_signing_keys.sql` (key table) and `0115_receipt_sign_jobs.sql` (a
trigger queues one `receipt_sign` job per change of a signed field), the key reader for the JWKS
route (#1400), the contract with the route and the `signatures[]` field marked `planned`
(`apps/api/src/openapi-v1.ts`, `getReceiptKeys`), and the off-line TypeScript `verifyReceipt` with
its RFC 8785 canonicalizer in `packages/sdk-ts` (#1395). Also merged since: the worker's signing key and
`receipt_sign` job, wired into the worker behind the signing gate (#1460, #1463, #1487); the JWKS
route (`apps/api/src/routes/receipt-keys.ts`); the Python `verify_receipt`,
`verify_receipt_signatures` and `compare_receipt` (#1488, #1493). Nothing is signed on production. No SDK
is on npm or PyPI. A signature attests
what Levyrail recorded, not that it is true (ADR-018a §3).

**S1. Receipts signed by Levyrail.**

Each signed receipt carries an Ed25519 signature over its key fields, so a later change to those
fields breaks the signature.

- Gate: the worker's `receipt_sign` job signing every eligible receipt on production (sandbox and
  held-for-review receipts excluded; ADR-018 §3, ADR-018a §2.5); `signatures[]` served on both
  receipts (api-spec §6.6d no longer `planned`); receipt standard §9 row "Signed payload" updated to
  live.
- Status today: the signing key (#1460) and the `receipt_sign` job (#1463) are merged and wired into
  the worker behind the signing gate (#1487), with the writer and the reads (0116 to 0119). Nothing
  is signed on production.

**S2. Check a receipt yourself, off-line.**

Once you have saved Levyrail's published public keys, you can check a signed receipt without calling
Levyrail's service.

- Gate: S1, plus `GET /.well-known/levyrail-receipt-keys.json` live on production (operation
  `getReceiptKeys` marked `implemented`), plus `verifyReceipt` published on npm and `verify_receipt`
  published on PyPI.
- Status today: partly merged (TypeScript `verifyReceipt` in
  `packages/sdk-ts/src/receipt/verify.ts`; the JWKS route; Python verifier #1488, #1493); nothing
  published on npm or PyPI; nothing signed on production.

**S3. The signature covers the outcome, not only the decision.**

The signed fields include whether the action ran and what the independent check found, with each
check and its result.

- Gate: as S1.
- Status today: specified (ADR-018 §2, §3); payload schema merged in the contract and SDK; nothing
  signed yet.

**Do not say (theme 2):** "tamper-proof", "immutable", "unforgeable", "legally binding",
"notarized", "certified", "compliant", "audit-ready", "court-admissible", "e-signature"; "signed"
before signing runs on production (ADR-018 §7); "signed means verified" or "signed proof it worked"
(a signed receipt can show `FAILED`, `UNKNOWN` or `NOT_CHECKED`); "every receipt is signed" (sandbox
actions and receipts held for review are not, ADR-018 §3, §4, §7); "keys in a hardware module" (the
worker holds the key, ADR-018a §2.2).

## 3. On-chain anchoring of receipts

What is true: ADR-023 is **Proposed**. It specifies one batch per UTC day: a Merkle tree (RFC 9162)
over that day's signatures, whose root is written in one transaction on Base and one on Solana; only
the root and counts go on chain, no customer data (ADR-023 §1, §2). It proves that a signed receipt
existed no later than the block's time and has not changed since; it does not prove that the receipt
is true, that the action happened at that time, or that no receipt was left out (§4.3). No anchoring
code, migration or job is on `main` (no anchoring code in `apps` or `packages`), and no anchor
address is published (receipt standard §9).

**A1. Receipts anchored on public chains.**

Each day, Levyrail writes one hash covering a batch of receipt signatures on Base and on Solana,
with only a rounded count beside it. No customer data goes on chain.

- Gate: the daily batch and `anchor_send` jobs running on production against Base mainnet
  (`eip155:8453`) and Solana mainnet, with receipts showing "Anchored on <chain> on <date>" (ADR-023
  §3 and the wording table after §4.3; "anchored" only once production anchors on mainnet); the
  anchor addresses document published (receipt standard §9).
- Status today: ADR-023 Proposed. Migrations 0121 to 0123 merged (#1489, #1496, #1500); the jobs
  and chain ports planned for 22/12; no anchor address published.

**A2. A public date for signed receipts.**

Anchoring shows that a signed receipt existed no later than the time of a block on a public chain.

- Gate: as A1, plus `checkAnchorOnChain` published in the open SDKs so a reader can check against
  their own chain node (ADR-023 §4.2).
- Status today: specified only.

**A3. A revoked key does not erase the date.**

If a signing key is later revoked, a receipt anchored before the key was at risk still shows when it
was anchored.

- Gate: as A2, plus `untrusted_from` served in the JWKS for revoked keys and the result
  `key_revoked_anchored_before` in both verifier libraries (ADR-023 §4.3).
- Status today: specified only. Use only with its wording ("anchored on <chain> on <date>, before
  the key was at risk"), never "still valid".

**Do not say (theme 3):** "on the blockchain" as a promise before mainnet anchoring runs; "verified
on chain", "blockchain-verified", "immutable", "tamper-proof", "trustless", "certified",
"notarized", "timestamp proof" (ADR-023 §4.3); "proves the action happened", "proves nothing was
left out", "complete record"; any token, coin, NFT, wallet or Web3 wording; "anchored on Base" for a
test network (staging is "Base Sepolia (test network)"); any cost or fee figure.

## 4. An open receipt standard

What is true: `docs/integrations/receipt-standard.md` (merged in #1375) describes the signed
payload, the JWS, the key set, the verification steps and the anchor format, so that anyone can
check a receipt or write a verifier in another language. Its status is **specified, not live**:
every part in its §9 table is specified or planned, none is live (its row for `verifyReceipt`
predates #1395). Per `LICENSING.md`, the SDKs that will hold the verifiers (`packages/sdk-ts/`,
`sdks/python/`) are Apache-2.0; the rest of the repository is public but not open source. The
signed-receipt test vectors are merged (`tests/contract/fixtures/signed-receipts/`) but not yet
listed as open in `LICENSING.md`; the anchor vectors are planned.

**R1. The receipt format is public.**

The format of a signed receipt and every step to check it are written down, so anyone can check a
receipt on their own, without a call to Levyrail's service once the public keys are saved.

- Gate: receipt standard §9 rows "Signed payload" and "verifyReceipt / verify_receipt" marked live
  (S1 and S2 met on production).
- Status today: specified only (document merged in #1375; status "specified, not live").

**R2. Open-source verifiers, in TypeScript and Python.**

The libraries that check receipts are Apache-2.0, and they need no network once the public keys are
saved.

- Gate: `verifyReceipt` and `verify_receipt` released on npm and PyPI from the Apache-2.0
  directories listed in `LICENSING.md`.
- Status today: partly merged (licence set, #1365; TypeScript verifier merged, #1395; Python
  verifier merged, #1488, #1493; nothing published).

**R3. Write your own verifier.**

Shared test vectors let a verifier in any language prove it gives the same answers as Levyrail's
own.

- Gate: `tests/contract/fixtures/signed-receipts/` (and, for anchors,
  `tests/contract/fixtures/receipt-anchors/`) merged and listed as Apache-2.0 in `LICENSING.md`;
  receipt standard §7 no longer "Planned".
- Status today: partly merged (signed-receipt vectors on `main`, not yet Apache-2.0 in
  `LICENSING.md`; anchor vectors planned).

**Do not say (theme 4):** "industry standard", "the standard for agent receipts", "adopted by",
"endorsed by", "compatible with" a named draft or body, "standards-compliant", "certified"; "open
source" for Levyrail as a whole (only the listed directories are); "open receipt standard" as live
before its §9 parts are live; any count of implementations or users.

## 5. x402 payments checked on chain

What is true: ADR-019 and ADR-019a are **Accepted**. An agent proposes an x402 payment, a person
approves it if the policy asks, and the agent pays from its own wallet and reports the transaction
(api-spec §4.14). The planned check `chain_payment` then reads that transaction on the chain itself.
It compares network, asset, payment nonce, payer, payee and the exact amount with the **approved**
payment, not with the agent's report. It passes only when the transaction is final and two
independent sources agree, and it fails closed (ADR-019 §2.1, §2.2). Levyrail holds no wallet keys
and no funds, signs no payment and never sends one. Merged: the chain-neutral judge (#1428), the Base
reader (#1445), the Solana accounts module and judge (#1446, #1461), the Solana reader (#1467), and
Base Builder Codes (#1449). Not on `main`: the worker does not run `chain_payment` yet, so today every
payment on a receipt is self-reported (`what-is-x402.html:164`).

**X1. Payments checked on the chain, not taken on trust.**

After an agent pays with x402, Levyrail reads the transaction on the chain. The receipt says verified
only when the chain shows exactly the payment a person approved.

- Gate: the worker running `chain_payment` on production for `x402.payment` on Base mainnet
  (`eip155:8453`), with two independent sources configured (ADR-019 §2.6). The receipt's `x402` block
  is no longer `planned` (api-spec §4.14), and the landing's release-day wording is changed in the
  same release (the landing's release-day wording change).
- Status today: the readers and judges are merged, but the worker wiring is not. Not on production.

**X2. Base and Solana.**

The same check covers USDC on Base and on Solana.

- Gate: X1, plus the Solana check running on production on Solana mainnet, and Solana USDC on the
  closed asset list (`packages/x402-payment/src/assets.ts`). Until then, say Base only.
- Status today: the Solana reader is merged (#1467), but Solana USDC is not on the asset list and
  the reader is not wired into the worker.

**Do not say (theme 5):** "Levyrail pays", "Levyrail moves money", "wallet", "custody" or "holds
keys" for Levyrail; "verified" for a payment on a test network; "instant" or "real time" (the check
waits for finality, ADR-019 §2.4); "every payment is verified" (a payment the agent never reports,
or one the check cannot read, ends `UNKNOWN` or self-reported); any chain other than the ones its
gate names; any fee, volume or price figure; "Builder Code" as a customer benefit.

## 6. White-label reports for agencies

What is true: an agency or freelancer who runs agents for its own client can produce a monthly
report under the agency's name and logo, not Levyrail's (`docs/debut/f3-whitelabel-report-spec.md`
§1). The client needs no login. The report counts actions, approvals, refusals, outcomes, evidence
levels and cost for one client and one month, counted by the database in one snapshot (api-spec
§4.12). It keeps the receipt's evidence words (self-reported, observed, verified) as the receipt
shows them, and it shows pending cost as "pending", never as 0. It is a report, not a receipt and
not an invoice. Merged: `GET /v1/report` and `GET`/`PUT /v1/report/branding` (api-spec §4.12,
§4.12a, `implemented`).

**W1. Evidence your client can read, under your name.**

Each month, give each client a report of what your agents did for them, with your name and logo on
it. It shows how much was checked at the source and how much was only reported.

- Gate: the report and branding routes and the printable page live on production, per client, with
  the debut check done (BETA_SCOPE debut feature 3).
- Status today: the routes and the web pages (`apps/web/src/Report.tsx`, `ClientReport.tsx`,
  `BrandingSettings.tsx`) are merged. Not on production (no public service until January 2027).

**Do not say (theme 6):** "audit report", "audited", "certified", "compliance report", "invoice",
"verified" for anything the receipt does not show as verified; "your client can see everything live"
(the report covers one month); "unlimited clients" or any plan figure; "white-label" for the
dashboard or the receipt, since only the report carries the agency's brand.

## 7. EU VAT information on the receipt

What is true: ADR-012 (level 1) is **Proposed**. An action may carry the facts of a sale: kind of
supply, supplier and customer country, customer kind, VAT number and net amount. The receipt then
shows which EU rule row applies, where the sale is taxed and at which standard rate, with the
result of the VIES check when it was asked (api-spec §4.13). Level 1 covers electronic services in
the 27 Member States at standard rates only. Every block says it is not an invoice and not a tax
position, and it never influences policy, approval, execution, verification or cost. The worker's
`vat.ts` is on `main`.

**E1. EU VAT information beside the action, not instead of your accountant.**

For a sale your agent makes, the receipt shows where EU VAT is due and at which standard rate, with
the VIES check when you ask for it. It is information, not an invoice.

- Gate: ADR-012 accepted, the `vat` block filled on production receipts (api-spec §4.13 no longer
  pending), and the debut check of BETA_SCOPE debut feature 7 done.
- Status today: the code is merged and the ADR is Proposed. Not on production.

**Do not say (theme 7):** "VAT compliant", "tax-ready", "files your VAT", "invoice", "e-invoicing",
"OSS return", "tax advice", "guaranteed correct rate"; any country outside the 27 Member States;
reduced rates; "KSeF" (dropped); Levyrail as a tax, invoice or compliance provider (CLAUDE.md
rule 10).

## Gate summary

| Sentence | Gate (on production)                                                                  | Status today                                                    |
| -------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| V1       | `verify` job live with `rest_readback`, `public_url`, `http_check`                    | Code merged; LEV-013 open; not on production                    |
| V2       | V1 + receipt showing stored check results                                             | Code merged; LEV-013 open; not on production                    |
| V3       | V1 + evidence level and UNKNOWN review path in the dashboard                          | Code merged; LEV-013 open; not on production                    |
| S1       | `receipt_sign` job signing every eligible receipt; `signatures[]` served (§6.6d)      | Signer wired behind its gate (#1487); none signed on production |
| S2       | S1 + `GET /.well-known/levyrail-receipt-keys.json` live + verifiers on npm and PyPI   | TS and Python verifiers, JWKS route merged; none published      |
| S3       | As S1                                                                                 | Specified; payload schema merged; nothing signed                |
| A1       | Daily batch and `anchor_send` on Base and Solana mainnet; anchor addresses published  | Migrations 0121–0123 merged; jobs planned for 22/12             |
| A2       | A1 + `checkAnchorOnChain` published                                                   | Specified only                                                  |
| A3       | A2 + `untrusted_from` in the JWKS and `key_revoked_anchored_before` in both libraries | Specified only                                                  |
| R1       | Receipt standard §9: signed payload and verifiers live                                | Specified only (#1375)                                          |
| R2       | Verifiers released on npm and PyPI under Apache-2.0                                   | Licence #1365; TS #1395 and Python #1488, #1493; unpublished    |
| R3       | Shared test vectors merged and licensed                                               | Partly merged (receipt vectors; anchor vectors planned)         |
| X1       | Worker runs `chain_payment` on Base mainnet; receipt `x402` block live                | Readers and judges merged; not wired; not on production         |
| X2       | X1 + Solana mainnet check + Solana USDC on the asset list                             | Solana reader merged (#1467); asset not listed; not wired       |
| W1       | Report, branding and printable page live per client                                   | Routes and web pages merged; not on production                  |
| E1       | ADR-012 accepted; `vat` block filled on production receipts                           | Code merged; ADR Proposed; not on production                    |
