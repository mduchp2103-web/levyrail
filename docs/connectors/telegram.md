# Connector: Telegram (post to a channel)

- Status: **Draft**: interface for #278, waiting for objections and the open decisions of §8.
  No code before the debut (founder, #278 7683090459: code in early January). No code before the
  decisions are answered, and, if D-g1 is taken, its ADR is accepted (hard rule 8).
- Owner: C3 (spec, the ADR, adapter, contract, docs). C1: the provider in the database and the
  worker's part. C2: the webhook route's host settings (if D-g1 is taken).
- Follows `docs/connectors/TEMPLATE.md`.
- **Facts marked "to check"** were not read from the current Telegram docs by the author: the
  research session could not reach core.telegram.org.

## 1. What this is

An agent posts in a Telegram channel with **its own** bot; Levyrail never posts. One `delegated`
type:

| Type                    | Payload (closed, canonical JSON)                                | Estimate | How it is verified                                                                                                         |
| ----------------------- | --------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `telegram.post_channel` | `chat_id` (the channel's, `^-100[0-9]{5,15}$`), `text` (1–4096) | `0`      | No read by id exists in the Bot API (to check). Default: `self_reported`; option: Telegram's `channel_post` update (D-g1). |

- **The Bot API has no method to read a message by id** (to check). The ways left:
  1. **A Levyrail verifier bot** made an admin of the channel with **no rights at all** receives
     each new post as a `channel_post` update from Telegram's servers (whether an admin without
     rights receives it is to check). The update carries the server-set `date`, the `chat.id`, the
     `message_id` and the text. This is not a read Levyrail starts: it is Telegram telling
     Levyrail. It needs a **new webhook route** and an **ADR** (what counts as an independent
     source when the provider pushes, how long updates are kept, a secret-token header).
  2. **MTProto** (`channels.getMessages`) with a user session: refused. A user session can do
     anything the user can.
  3. **The public web preview** (`t.me/s/<channel>`): refused. It is scraping, public channels only,
     and can change without notice.
  4. **Otherwise** the type ends `self_reported`, with its reason (template §1, as Gmail).

## 2. Estimate and money

A declared `0`, no usage row. Telegram's Bot API is free (to check).

## 3. The flow

The agent reports `message_id` as `external_action_id`. With D-g1, the webhook stores each
`channel_post` of a connected channel (ids, `date`, and the **SHA-256 of the text**, never the
text; deleted 24 hours later). That needs a new table with RLS and a two-tenant test (a migration
by C1); a channel connects to one org only; the worker then judges the action against the stored
update. No update for the reported id within 10 minutes of the report: `unknown` / `item_not_found`.

## 4. What a read must prove (hard rule 6)

1. **Found.** An update with the reported `message_id` in the payload's `chat_id`.
2. **Belongs to the account.** The update came to the verifier bot's webhook with Levyrail's
   secret-token header, and its `chat.id` is a channel connected by this org. Otherwise `unknown` /
   `account_mismatch`.
3. **Made for this action.** `date` (Unix seconds, server-set) after the token: `mismatch` /
   `object_older_than_token`, or `unknown` / `same_second_as_token`.
4. **What was approved.** the SHA-256 of the payload's `text` equals the stored one (`mismatch` / `text`). An
   `edited_channel_post` for that id before the verdict: `mismatch` / `text`.
5. **Used once.** Evidence key `(org_id, "telegram", "<chat_id>/<message_id>")`; reuse is
   `mismatch` / `object_reused`.

**Known limits, stated.** A post by any admin of the channel after the token, with the approved
text, passes. If the webhook was down when the post was made, Telegram retries for a while (to
check); after that the action is `unknown` / `item_not_found`, counted from the report.

## 5. The credential and its scope

- **Levyrail's verifier bot token**, in Render only, shared by all tenants. The bot is an admin
  with every right turned off; Telegram has no read-only token, so the token itself could post if
  an admin gave it the right. The worker reads the bot's rights (`getChatMember`, a read) at
  connect and before each judgement, and refuses (`unknown` /
  `credential_can_write`, a new code the ADR adds) when any right is on. The token sits in the
  Bot API's URL path: `bounded-http` redacts it from every log and error, and `getChatMember` is
  sent as `GET`.
- **`setWebhook` is a write**, so Levyrail's worker never calls it: the maintainer sets the webhook once by
  hand (runbook), and the ADR records it.
- Tenant scope: the channel is connected by the org through a one-time code the person posts in
  the channel, which the webhook sees; never from the payload.
- This is a credential that could write, for a **fourth provider** under template §2 item 1: a new
  maintainer decision (D-g1) and all of that item's list (`core`, `docs/audit/scope.md`, the scope
  sentence).

## 6. What the receipt says

Provider `telegram`, check `connector_read`, existing evidence fields only: `object_id`
(`<chat_id>/<message_id>`), `posted_at` (`date`), `failed` or `error`, `fetched_at`. No new field
or hash. If the ADR decides a pushed update needs its own check name, that is in the ADR.

The receipt line: "Telegram reported a post with the approved text in the channel, made after the
execution token."

## 7. Sandbox and policy

A sandbox key gets `422 sandbox_type_unsupported`. Default policy (ADR-008): `approval_required`.

## 8. Open decisions (needs maintainer approval)

- **D-g1: verify from Telegram's `channel_post` update (new webhook route and ADR), or leave the
  type `self_reported`?** Proposal: `self_reported` in January, the webhook later only if a
  customer asks; it is the costliest of this group for the least proof.
- **D-g2: keep a hash of each channel post's text for 24 hours** (never the text). Proposal: yes.

## 9. Tests (written first)

If D-g1 is taken: template §5 items 1–10, and an update without the secret header is refused; an
update for an unconnected channel is dropped and stores nothing; the text is deleted after the
verdict; the bot with any admin right is
`credential_can_write`. If not: a test that the type ends `self_reported` with its reason, and
that no Telegram webhook route exists.

## 10. Runbook for the maintainer

`docs/runbook/telegram.md`: BotFather, the verifier bot, adding it as an admin with all rights off,
a test channel, what the receipt says.

## 11. Audit row

| Area     | Test evidence or interface                    | Remaining coverage                     | Audit risk                                               |
| -------- | --------------------------------------------- | -------------------------------------- | -------------------------------------------------------- |
| Telegram | `docs/connectors/telegram.md`; tests per D-g1 | Whether a rightless admin gets updates | Medium: a pushed update, not a read; a shared bot token. |
