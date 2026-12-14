# Connector: X (publish a post)

- Status: **Draft**: interface for #278, waiting for objections and the open decisions of §8.
  Founder, #278 7692142568: an agent posts on **Levyrail's own X account** through Levyrail, with
  the maintainer's approval, in the January group, **before Product Hunt (19/1)**; not before the debut. No code
  before the decisions are answered (hard rule 8).
- Owner: C3 (spec, adapter, contract, connect, docs). C1: the provider in the database and the
  worker's read. C6: the posts, once the connector runs on production; the maintainer posts until then.
- Follows `docs/connectors/TEMPLATE.md`. Built for any org (hard rule 16); Levyrail's own org is
  the first user.
- **Facts marked "to check"** were not read from the current X docs by the author: the research
  session could not reach docs.x.com and saw only search summaries.

## 1. What this is

An agent posts on an X account the org connected, with **its own** X app and user token; Levyrail
never posts. One `delegated` type:

| Type             | Payload (closed, canonical JSON)                                                                                             | Estimate | The read that verifies it                                                                                                                            |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `x.publish_post` | `user_id` (the connected account's, `^[0-9]{1,20}$`), `text` (1–280, or longer for an account that has long posts, to check) | `0`      | `GET https://api.x.com/2/tweets/{reported id}?tweet.fields=author_id,created_at,edit_history_tweet_ids,note_tweet,entities` (unversioned path `/2/`) |

- Media, polls, quotes and replies are not in the payload and are not checked.

## 2. Estimate and money

- **The post** is paid by the agent's own X app: about $0.015 a post, $0.20 when the post holds a
  link (pricing page, to check). That is the agent's cost, not Levyrail's. Following 7692142568,
  the agent keeps links out of the main post (a link goes in a reply when needed): prepare counts
  URLs in `text`, and the approval screen shows "this post contains a link (higher X fee)". It does
  not refuse it.
- **The read** is paid by **Levyrail's** X app: about $0.005 a post read (to check). Rule 7: it is
  Levyrail's own cost, recorded once per X request, never in the tenant's budget, usage or
  receipt.
- **Reads per receipt, stated:** one read per judgement; the worker's bound allows at most **3**
  reads for one action (the first, and two after a `5xx` or timeout), so at most 3 billed reads,
  about $0.015, per receipt. A pass ends the reads.
- **Spending limit:** Levyrail's X app has a spending limit per billing period set in the X
  Developer Console (the maintainer sets it, runbook). Credits run out → X refuses reads → `unknown` /
  `provider_unavailable`, never a pass.
- The estimate of the action is a declared `0` (F1 §2a): it means "not metered by Levyrail", and
  is never shown as a cost of 0 for the agent's post. Levyrail's read cost is a `bigint` of
  micro-units through `packages/money` (rule 1). Where it is stored (a table of Levyrail's own
  provider costs) does not exist yet: a `need-migration` issue and, as it records a new cost kind,
  a line in the OAuth ADR below.
- **A per-org cap:** at most 200 X reads per org per day (D-x1), so no org can drive Levyrail's
  X bill; above it the read waits (`unknown` / `provider_unavailable`).

## 3. The flow

The agent reports the post id as `external_action_id` (`^[0-9]{1,20}$`). Without one: `unknown` /
`reported_missing`. No search fallback (search is billed per result and eventually consistent).

## 4. What a read must prove (hard rule 6)

1. **Found.** The post is returned. Not found (an `errors[]` "Not Found" entry, to check):
   `unknown` / `item_not_found`.
2. **Belongs to the account.** `author_id` equals the payload's `user_id` and the connected
   account. Otherwise `unknown` / `account_mismatch`.
3. **Made for this action.** `created_at` after the token, by the second: `mismatch` /
   `object_older_than_token`, or `unknown` / `same_second_as_token`.
4. **What was approved.** The text (`note_tweet.text` when present, else `text`) equals the
   payload's exactly (`mismatch` / `text`). X shortens links to `t.co` in `text` (to check): the
   judge expands only the `entities.urls` X returns (`note_tweet.entities.urls` for a long post), by
   exact replacement, and that rule is tested.
5. **The latest version at the read.** `edit_history_tweet_ids` has the reported id as its last
   entry (the order is to check; if X lists it otherwise, the rule follows X's order and is
   tested); otherwise the post was edited and the reported id is old: `mismatch` / `text`.
6. **Used once.** Evidence key `(org_id, "x", "<user_id>/<id>")`; reuse is `mismatch` /
   `object_reused`.

**Known limits, stated.** A person posting by hand with the approved text after the token passes.
An edit after the read is not seen.

## 5. The credential and its scope

- **Reads use Levyrail's app-only Bearer token**, in Render only. App-only auth cannot post (to
  check against X's docs; a runbook step tries one post and expects a refusal). **If it can**, the
  shared token is a write-capable credential and the type stays `self_reported` until a founder
  decision under template §2 item 1.
- **Connect** proves the org controls the account: OAuth 2.0 with `users.read` and `tweet.read`
  only, one call to `GET /2/users/me`, then the token is **dropped**; only the user id is stored.
  A grant holding `tweet.write` or any other write scope is refused (`scope_refused`). This OAuth
  flow needs an OAuth ADR (or an amendment of ADR-011b, which is Search Console only) before the
  connect PR.
- The shared Bearer token reads only public posts; a protected account cannot be verified
  (`unknown` / `item_not_found`), stated.
- Template §2 item 1's exception does not apply.

## 6. What the receipt says

Provider `x`, check `connector_read`, existing evidence fields only: `object_id`, `created_at`,
`failed` or `error`, `fetched_at`. No new field or hash. The read count and cost are in Levyrail's
own cost records, not the receipt.

The receipt line: "X shows a post with the approved text on the account, made after the execution
token, and not edited at the time of the read."

## 7. Sandbox and policy

A sandbox key gets `422 sandbox_type_unsupported`. Default policy (ADR-008): `approval_required`.
For Levyrail's own org, the maintainer approves each post (7692142568).

## 8. Open decisions (needs maintainer approval)

- **D-x1: Levyrail pays the reads for every org** (about $0.005 each, at most 3 a receipt, at most
  200 reads per org per day). Proposal: yes while volume is small; revisit with the X bill.
- **D-x2: links in the main post are allowed but flagged** on the approval screen. Proposal: yes.
- **D-x3: an edited post fails.** Proposal: yes.

Manual maintainer steps when this spec is accepted (7692142568): create the X app, buy a small credit,
turn on the spending limit; keys only in Render and Bitwarden.

## 9. Tests (written first)

Template §5 items 1–10, and:

1. At most 3 reads per action; a pass after the first read sends no more.
2. `note_tweet` text wins over `text`; `t.co` links are expanded only from `entities.urls`.
3. An edit history whose last id is not the reported one: `mismatch` / `text`.
4. X answering "credits exhausted" (to check its code): `provider_unavailable`.
5. A connect grant with `tweet.write` is refused and nothing is stored.

## 10. Runbook for the maintainer

`docs/runbook/x.md`: the developer account, the app, buying credits and setting the spending
limit, the Bearer token into Render, the connect flow, a test post on a test account, what the
receipt says, revoking.

## 11. Audit row

| Area | Test evidence or interface                                                  | Remaining coverage                               | Audit risk                                         |
| ---- | --------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------- |
| X    | `docs/connectors/x.md`; `packages/connectors-verified/test/x-*.test.ts`; C1 | Live pricing and credit errors; `t.co` expansion | Medium: paid reads; a shared app token, read-only. |
