# "Done" is not verified

> Draft, not published. Publish on or about Monday 28 December 2026. Levyrail opens in January
> 2027: describe how it works at launch, never as live today. Check every line against the "Fact
> check" list on the day of posting.

## Article

**"Done" is not verified**

An AI agent publishes a post and reports back: "Done." The tool it called answered with a
success code. Is the post live?

You do not know yet. A success reply says a request was accepted. It does not show that the post
exists, that it is public, or that its text matches what was approved. The agent is reporting on
its own work, and the reply it is reporting on came from the system it was talking to. Nobody
has looked.

**Who checks the agent's work?**

In Levyrail, the agent does the work itself, with its own access. Levyrail does not run the
action. After the work, the agent reports what happened with its one-time execution token:
succeeded, failed, or unknown.

That report is kept, but it is not treated as proof. When Levyrail opens in January 2027, the
receipt will say what happened with one of three plain labels:

- **VERIFIED**: Levyrail read the result back from the source itself, every planned check
  passed on that read, and the evidence of the read is stored.
- **SELF-REPORTED**: the outcome comes from the agent's own report. Levyrail could not check it,
  and says so.
- **UNKNOWN**: the outcome is unclear, for example the agent never reported before its token
  expired. A person reviews it.

A success reply from the agent does not count towards VERIFIED. Neither does an evidence row
recorded before the action was executed. Missing evidence means the receipt does not say
verified.

**What Levyrail can read back at launch**

At launch, Levyrail checks three kinds of result: a WordPress post, a public URL, and a generic
HTTP check. In each case the agent declares, when it proposes the action, which public page to
read and what to expect there: that the page loads, that it contains a given text, or that its
content has a given hash. That declaration is part of what the person approves, so it cannot be
changed afterwards.

After the agent reports success, Levyrail makes its own read of that page over HTTPS, without
signing in and without cookies. It keeps the evidence: the address, where any redirect led, the
status, the size and hash of what it read, which checks passed, and when. It does not need the
agent's word for any of it.

The result is only "failed" on positive evidence, for example the page loaded but the expected
text is not there. A timeout, an error or a page that is not there yet is not proof of failure.
It stays unclear, and the receipt does not say verified.

Anything outside those three checks is marked SELF-REPORTED. It is never shown as verified.

**When nobody knows**

Some outcomes are honestly unknown. The agent may have crashed after sending the request, or
reported "unknown" itself. Levyrail does not guess that it failed, and it does not hand out a
second token so the agent can try again. A retry is a new proposal.

An UNKNOWN action leaves that state in two ways only. Levyrail reads the result back and finds
it, or a person records a decision with a note. A person's decision is still their word, so the
receipt shows it as self-reported, not verified.

**The cost follows the same rule**

Cost is treated the same way. The estimate, the budget hold, the reported cost and the settled
cost are kept as different values. While a cost is still open, the receipt shows it as pending,
never as zero. A cost the agent reports is labelled as reported by the customer, and the same
provider request is counted once.

**Why it matters**

When someone asks "did the agent really do it?", the answer should be one of three things: yes,
here is what we read; the agent says so; or we do not know yet. Not a log line that says 200.

Levyrail opens in January 2027, free during launch. Early access: levyrail.com/early-access

## X (thread)

1/ An AI agent says "Done." The API it called returned a success code.

Is the post live? You do not know yet. A success reply says a request was accepted, not that the
result exists or matches what was approved.

2/ In Levyrail, the agent's report is kept but not treated as proof.

If the agent declared a check when it proposed, Levyrail reads the result back from the source
itself and stores the evidence: address, status, hash of what it read, which checks passed.

3/ The receipt says what happened in one of three ways:

VERIFIED: Levyrail's own read passed every planned check, evidence stored.
SELF-REPORTED: the agent's word; Levyrail could not check.
UNKNOWN: unclear. A person reviews it. Levyrail never guesses "failed".

4/ At launch the read-back covers a WordPress post, a public URL and a generic HTTP check.
Anything else is SELF-REPORTED, never shown as verified.

Pending cost is never shown as 0.

Opens January 2027. Early access: levyrail.com/early-access

## LinkedIn

"Done." is the least informative word an AI agent can send.

A success reply means a request was accepted. It does not show that the post exists, that it is
public, or that it matches what a person approved.

When Levyrail opens in January 2027, the receipt says what happened with one of three labels:

→ VERIFIED: when the agent declared a check, Levyrail reads the result back from the source itself
after the agent reports success. Every planned check passed, and the evidence of that read is stored.
→ SELF-REPORTED: the outcome is the agent's own report. Levyrail could not check it, and says so.
→ UNKNOWN: the outcome is unclear. Levyrail never guesses that it failed; a person reviews it.

At launch, Levyrail can read back a WordPress post, a public URL, or a generic HTTP check that the
agent declares when it proposes the action. Everything else is self-reported.

Cost follows the same rule: estimated, held and reported cost stay separate, and pending cost is
never shown as zero.

Early access: https://levyrail.com/early-access

## Farcaster

"Done" from an AI agent is not verification. In Levyrail (opening Jan 2027) a receipt says
VERIFIED only when Levyrail read the result back itself and stored the evidence. Otherwise:
SELF-REPORTED, or UNKNOWN for a person to review. levyrail.com/early-access

## Fact check

Checked against `origin/main` at `f30ae21c`, re-read at `c93f018c` (15 December 2026). Before posting, check that each
file still says the same.

| Claim                                                                                                  | Backed by                                                                                                                                                                          | True at publish date if                                                           |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Levyrail opens in January 2027, free during launch; no public service before                           | `infra/landing/public/index.html:92`, `early-access.html:9,42`, `status.html:42`                                                                                                   | The site still says "Launching January 2027" and the post does not say it is live |
| A success reply says a request was accepted; it does not show the post exists or matches               | `infra/landing/public/verify-ai-agent-actions.html:101,158`                                                                                                                        | —                                                                                 |
| The agent does the work with its own access; Levyrail does not run the action                          | `docs/BETA_SCOPE.md` §1.3 (delegated only); `docs/adr/ADR-007-execution-modes.md` §2.2 step 4; `how-it-works.html:443,480`                                                         | Customers still get delegated mode only                                           |
| The agent reports succeeded / failed / unknown with its one-time token                                 | `docs/api-spec-v1.md` §4.2 ("One token per action, ever"), §4.3 (`outcome`)                                                                                                        | —                                                                                 |
| Receipt labels VERIFIED / SELF-REPORTED / UNKNOWN and their meaning                                    | `how-it-works.html:455-459`; `verify-ai-agent-actions.html:115-125`; ADR-007 §2.8 (`evidence_level`)                                                                               | The site's labels are unchanged                                                   |
| VERIFIED only with every planned check passed and evidence stored; agent's reply does not count        | ADR-006 §2.6; api-spec §3.2 rule 7; `docs/lev-013/spec.md` §5 ("`VERIFIED` needs this row stored with `pass`")                                                                     | —                                                                                 |
| Evidence recorded before the execution does not count                                                  | `docs/lev-013/spec.md` §5b (evidence is not older than its execution)                                                                                                              | —                                                                                 |
| Launch checks: WordPress, public URL, generic HTTP check; anything else self-reported, never verified  | `docs/BETA_SCOPE.md` §1.6; ADR-006 §2.6 (`rest_readback`, `public_url`, `http_check`)                                                                                              | BETA_SCOPE §1.6 unchanged                                                         |
| The check and its expectations (loads, contains text, hash) are declared at propose and approved       | `docs/lev-013/spec.md` §4 (`verification.expect`: `status`, `body_contains`, `body_sha256`); ADR-006 §2.6 ("part of the snapshot … cannot change after approval")                  | —                                                                                 |
| Levyrail reads over HTTPS without signing in or cookies, after the agent reports success               | `docs/lev-013/spec.md` §5 ("One anonymous `GET` … no credentials, no cookies … only after execution is `SUCCEEDED`"); `ai-agents-wordpress.html` FAQ ("without signing in")        | —                                                                                 |
| Evidence kept: address, redirects, status, size and hash of what was read, which checks passed, time   | `docs/lev-013/spec.md` §5 evidence shape (`url`, `final_url`, `redirects`, `http_status`, `body_bytes`, `body_sha256`, `checks`, `fetched_at`); `verify-ai-agent-actions.html:115` | —                                                                                 |
| "Failed" only on positive evidence; timeout, error, missing page stay unclear                          | `docs/lev-013/spec.md` §5 Result; ADR-006 §2.6                                                                                                                                     | —                                                                                 |
| No guess of failure; no second token; a retry is a new proposal                                        | api-spec §4.2 ("Not after `UNKNOWN` … A retry of the work is a new proposal"); ADR-007 §2.4                                                                                        | —                                                                                 |
| UNKNOWN leaves only by Levyrail's read or a person's decision with a note; the latter is self-reported | ADR-007 §2.4 ("Leaving `UNKNOWN`"); api-spec §4.7 (non-blank `note`, answers `evidence_level: "self_reported"`, "never `verified`")                                                | —                                                                                 |
| Estimate, hold, reported and settled cost are different values; pending never zero                     | api-spec §4.9 cost lines (`estimated`, `reserved`, `metered`, `reconciled`; "never a known 0"); `how-it-works.html:431`; CLAUDE.md hard rule 7                                     | —                                                                                 |
| Reported cost labelled as reported by the customer; one provider request counted once                  | api-spec §4.9 (`customer_reported`, "shown as 'self-reported by the customer'"); §4.3 (`status: "duplicate"`, "not counted again")                                                 | —                                                                                 |
