# A receipt you can check without us

> Draft, not published. Publish on or about Monday 11 January 2027, **only if receipt signing runs
> on production by then** (`docs/marketing/differentiators.md` S1). If it does not, hold this draft
> and publish nothing in its place that says "signed". Describe how it works on the day of posting,
> never more. Check every line against the "Fact check" list on the day of posting.

## Article

**A receipt you can check without us**

Say an AI agent publishes a post for a client. Levyrail's receipt says a person approved it, the
agent ran it, and Levyrail read the page back and found it there. The client asks: how do I know
that receipt was not edited afterwards?

Until now the honest answer was "trust the dashboard". That is not good enough for a record meant to
settle a question between two parties.

**Signed when the action closes**

When an action closes, whether it succeeded, failed or ended unknown, Levyrail signs its receipt
with an Ed25519 key. The signature covers the fields that matter: which action, its type, the hash
of the exact version a person approved, the public host it touched, how the execution ended, and
what the independent read found, check by check.

Change any of those fields and the signature no longer matches.

A failed or unknown result is signed too. An honest "we do not know" is worth having in writing. If
the action later closes, or a check concludes, that is a new version of the receipt with its own
signature. Nothing is overwritten.

**Checked without asking Levyrail**

Levyrail publishes its public keys at one fixed address. Retired and revoked keys stay listed. Save
a copy, and anyone with the receipt can check it off-line by following the published steps (the
receipt standard, §5), without an account and without calling Levyrail.

A check gives one plain answer: valid, valid with a key that has since been retired, revoked,
unknown key, wrong signature, wrong issuer, or malformed. A receipt with no signature says why: not
signed yet, held for review, closed before signing started, or a sandbox action. Unsigned is never
the same as invalid.

**Signed is not verified**

A signature proves that Levyrail recorded exactly these fields. It does not prove they are true.
That is why the record keeps the independent read separate: only a verification status of `VERIFIED`
means Levyrail read the result back from the source and found it there. A signed receipt can still
say `FAILED` or `UNKNOWN`, and says so plainly.

**What is not in it**

The signed part holds no names, no e-mail addresses, no content of the post, no cost and no account
ids. A client can be shown a signed receipt without being shown anything else.

**Why it matters**

An agent's own log says what the agent says it did. A receipt that a third party can check, with
evidence from an independent read, is something two parties can both rely on.

Levyrail holds no customer funds and makes no tax, invoice or compliance claim. Free during launch:
levyrail.com

## X (thread)

1/ Say an agent publishes a post for a client. The receipt says it was approved, run, and read back
from the page. The client asks: how do I know the receipt was not edited?

2/ When an action closes, Levyrail signs its receipt (Ed25519). Change any signed field and the
signature breaks. Failed and unknown results are signed too.

3/ The public keys are at one fixed address. Save a copy and check any receipt off-line, with no
account and no call to Levyrail.

4/ Signed is not verified. Only VERIFIED means Levyrail read the result back from the source. The
signed part holds no names, content, cost or account ids.

levyrail.com

## LinkedIn

How does a client know an AI agent's receipt was not edited afterwards?

In Levyrail, when an action closes, its receipt is signed.

→ The signature covers the action, the hash of the version a person approved, the host it touched,
how it ended and what the independent read found. Change any of it and the signature breaks.

→ Failed and unknown results are signed too. A later result is a new version with its own signature;
nothing is overwritten.

→ The public keys are published at one fixed address. Anyone can check a receipt off-line, with no
account and without asking Levyrail.

→ Signed is not verified: only VERIFIED means Levyrail read the result back from the source.

→ The signed part holds no names, content, cost or account ids.

Levyrail holds no customer funds. Free during launch. https://levyrail.com

## Farcaster

Levyrail now signs each AI agent action's receipt when it closes (Ed25519). Public keys at one fixed
address; check any receipt off-line, no account needed. Signed is not verified: only VERIFIED means
the result was read back from the source. levyrail.com

## Fact check

Checked against `origin/main` at the commit of this draft (17–18 December 2026). Before posting,
check that each file still says the same, and that the gate in the last column holds on production.

| Claim                                                                                                                    | Backed by                                                                             | True at publish date if                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Receipts are signed when the action closes (succeeded, failed or unknown), with Ed25519                                  | ADR-018 §3; ADR-018a; `docs/integrations/receipt-standard.md` §3                      | Signing runs on production: the maintainer's "signing: steps 1–19 done" on ops #4 and a signed non-sandbox receipt seen there; `receipt-standard.md` §9 says live |
| The signature covers action, type, approved snapshot hash, public host, execution end, each check                        | `receipt-standard.md` §2.1                                                            | —                                                                                                                                                                 |
| Changing a signed field breaks the signature                                                                             | `receipt-standard.md` §2.3, §5                                                        | —                                                                                                                                                                 |
| A later result is a new receipt version with its own signature; nothing overwritten                                      | ADR-018 §3                                                                            | —                                                                                                                                                                 |
| Public keys at one fixed address; retired and revoked keys stay listed                                                   | `receipt-standard.md` §4; `apps/api/src/routes/receipt-keys.ts`                       | `/.well-known/levyrail-receipt-keys.json` answers 200 on production                                                                                               |
| Checkable off-line with a saved copy, no account, no call to Levyrail                                                    | `receipt-standard.md` §5 ("a saved copy works off-line")                              | —                                                                                                                                                                 |
| The seven results of a check                                                                                             | `receipt-standard.md` §5 table                                                        | —                                                                                                                                                                 |
| An unsigned receipt says why (not signed yet, held for review, before signing started, sandbox); unsigned is not invalid | `receipt-standard.md` §3.1, §5.1 step 1                                               | —                                                                                                                                                                 |
| Signed is not verified; only `VERIFIED` means an independent read confirmed it                                           | `receipt-standard.md` §1; ADR-018 §6 ("Signed by Levyrail" wording); CLAUDE.md rule 6 | —                                                                                                                                                                 |
| No names, e-mail addresses, content, cost or account ids in the signed part                                              | `receipt-standard.md` §2.1 ("Never in it")                                            | —                                                                                                                                                                 |
| Levyrail holds no customer funds and makes no tax, invoice or compliance claim                                           | `infra/landing/public/index.html` footer; CLAUDE.md rule 10                           | —                                                                                                                                                                 |
| "Free during launch"                                                                                                     | `infra/landing/public/index.html` pricing section                                     | The pricing section still says free during launch                                                                                                                 |

Not claimed, on purpose: anchoring on a public chain (A1), published verifier libraries, and any
date. Add them only in a later post, each once its own gate is met.
