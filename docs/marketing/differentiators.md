# Differentiators: candidate sentences and their gates

## Status

Draft. None of these sentences is on the landing, and none may be put there now. Each sentence may
go live only when its gate below is met **on production**, not on staging and not in a merged PR
alone. Publishing any of them needs maintainer approval. Facts were checked against `origin/main` at
`231f68c9` (15 December 2026). Levyrail opens in January 2027; until then there is no public service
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
its RFC 8785 canonicalizer in `packages/sdk-ts` (#1395). Not on `main`: the worker that signs (no
`receipt_sign` handling in `apps/worker/src`), the JWKS route handler, the Python `verify_receipt`
(only its canonicalizer and payload check, #1398). No SDK is on npm or PyPI. A signature attests
what Levyrail recorded, not that it is true (ADR-018a §3).

**S1. Receipts signed by Levyrail.**

Each signed receipt carries an Ed25519 signature over its key fields, so a later change to those
fields breaks the signature.

- Gate: the worker's `receipt_sign` job signing every eligible receipt on production (sandbox and
  held-for-review receipts excluded; ADR-018 §3, ADR-018a §2.5); `signatures[]` served on both
  receipts (api-spec §6.6d no longer `planned`); receipt standard §9 row "Signed payload" updated to
  live.
- Status today: partly merged (0114, 0115, contract); signer not written.

**S2. Check a receipt yourself, off-line.**

Once you have saved Levyrail's published public keys, you can check a signed receipt without calling
Levyrail's service.

- Gate: S1, plus `GET /.well-known/levyrail-receipt-keys.json` live on production (operation
  `getReceiptKeys` marked `implemented`), plus `verifyReceipt` published on npm and `verify_receipt`
  published on PyPI.
- Status today: partly merged (TypeScript `verifyReceipt` in
  `packages/sdk-ts/src/receipt/verify.ts`, unpublished; key reader #1400); route handler and Python
  verifier not written.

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
- Status today: specified only (ADR-023 Proposed; no code).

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
  verifier not written; nothing published).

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

## Gate summary

| Sentence | Gate (on production)                                                                  | Status today                                                  |
| -------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| V1       | `verify` job live with `rest_readback`, `public_url`, `http_check`                    | Code merged; LEV-013 open; not on production                  |
| V2       | V1 + receipt showing stored check results                                             | Code merged; LEV-013 open; not on production                  |
| V3       | V1 + evidence level and UNKNOWN review path in the dashboard                          | Code merged; LEV-013 open; not on production                  |
| S1       | `receipt_sign` job signing every eligible receipt; `signatures[]` served (§6.6d)      | Partly merged (0114, 0115, contract); signer not written      |
| S2       | S1 + `GET /.well-known/levyrail-receipt-keys.json` live + verifiers on npm and PyPI   | Partly merged (TS verifier #1395, key reader #1400)           |
| S3       | As S1                                                                                 | Specified; payload schema merged; nothing signed              |
| A1       | Daily batch and `anchor_send` on Base and Solana mainnet; anchor addresses published  | Specified only (ADR-023 Proposed)                             |
| A2       | A1 + `checkAnchorOnChain` published                                                   | Specified only                                                |
| A3       | A2 + `untrusted_from` in the JWKS and `key_revoked_anchored_before` in both libraries | Specified only                                                |
| R1       | Receipt standard §9: signed payload and verifiers live                                | Specified only (#1375)                                        |
| R2       | Verifiers released on npm and PyPI under Apache-2.0                                   | Partly merged (licence #1365, TS verifier #1395; Python none) |
| R3       | Shared test vectors merged and licensed                                               | Partly merged (receipt vectors; anchor vectors planned)       |
