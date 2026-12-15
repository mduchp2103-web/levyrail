# Connector: Discord (post a message to a channel)

- Status: **Draft**: interface for #278, waiting for objections and the open decisions of §8.
  No code before the debut (founder, #278 7683090459: code in early January). No code before the
  decisions are answered and the two ADRs of §5 are accepted (hard rule 8).
- Owner: C3 (spec, the ADR of §5, adapter, contract, connect, docs). C1: the provider in the
  database (`need-migration`) and the worker's read (template §4 steps 3, 7).
- Follows `docs/connectors/TEMPLATE.md`. Discord as an **approval channel** is a different thing
  (F2, ADR-013) and is not covered here.
- **Facts marked "to check"** were not read from the current Discord docs by the author: the
  research session could not reach discord.com.

## 1. What this is

An agent posts in a Discord server's text channel with **its own** bot; Levyrail never posts. One
`delegated` type:

| Type                   | Payload (closed, canonical JSON)                                            | Estimate | The read that verifies it                                                      |
| ---------------------- | --------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------ |
| `discord.post_message` | `guild_id`, `channel_id` (snowflakes, `^[0-9]{17,20}$`), `content` (1–2000) | `0`      | `GET https://discord.com/api/v10/channels/{channel_id}/messages/{reported id}` |

- Embeds, attachments and threads are not in the payload and are not checked.

## 2. Estimate and money

A declared `0`, no usage row. Reads are free; a `429` is `unknown` / `provider_unavailable`, and
the worker honours `Retry-After` within its bound.

## 3. The flow

The agent reports the message id (a snowflake) as `external_action_id`. Without one: `unknown` /
`reported_missing`.

## 4. What a read must prove (hard rule 6)

1. **Found.** The read returns the message. `404` (code 10008, to check): `unknown` /
   `item_not_found`.
2. **Belongs to the account.** `channel_id` in the answer equals the payload's, and the channel is
   in the connected guild (checked at prepare against the guild's channel list read at connect,
   and again by `GET /channels/{id}` → `guild_id`). Otherwise `unknown` / `account_mismatch`.
3. **Made for this action.** The time is taken from the **snowflake** (server-made: `(id >> 22) +
1420070400000` ms), compared by the second with the token: `mismatch` /
   `object_older_than_token` or `unknown` / `same_second_as_token`.
4. **What was approved.** `content` equals the payload's exactly (`mismatch` / `text`). An empty
   `content` while the payload's is not empty is `unknown` / `scope_missing`: Discord blanks the
   content when the reading bot lacks the Message Content intent (to check).
5. **Not edited since.** `edited_timestamp` is `null`; otherwise `mismatch` / `text` (the receipt
   cannot say which text was read first).
6. **Used once.** Evidence key `(org_id, "discord", "<channel_id>/<id>")`; a second action naming
   it is `mismatch` / `object_reused`.

**Known limits, stated.** A person or another bot posting the approved text in the channel after
the token passes; the read does not check the author. An edit after the read is not seen.
`posted_at` here is the time Discord recorded the message.

## 5. The credential and its scope

- **One Levyrail verifier bot** (a Discord application of Levyrail's own), invited by the server's
  admin through the bot authorisation URL with permissions **View Channel** and **Read Message
  History** only. The bot token is Levyrail's, in Render only, never per tenant.
- **Why this needs an ADR first.** A bot token has no scope: what it can do is set by the roles a
  server gives it, and an admin can later grant "Send Messages". So:
  1. at connect and before each read, the worker reads the bot's effective permissions in the
     channel (`GET /guilds/{guild_id}/members/@me` and the channel's overwrites, to check) and
     refuses to read (`unknown` / `credential_can_write`, a **new** code that the ADR adds) when they
     include any write permission. If the permissions cannot be computed (the endpoint is to
     check), it fails closed the same way, and the type falls back to `self_reported` (D-d1);
  2. the adapter's allowlist is exactly the `GET`s above, with a CI test as template §2 item 1;
  3. the token is shared by all tenants, so tenant scope comes from the connected `guild_id`
     (OAuth `bot` install returns it), never from the payload.
- This is the template §2 item 1 exception (a credential that could write, guarded), for a
  **fourth provider**: a new maintainer decision (D-d1), and all of its list: the PR is `core` with C4
  as gate, `docs/audit/scope.md` lists the connector, and the sentence "the bot could be given more
  rights than Levyrail uses; Levyrail only reads" ships in or before the connect PR.
- **The `bot` install** is an OAuth flow, so it needs the OAuth ADR too (ADR-011b is Search
  Console only). A guild connects to one org only; the connect route refuses the 76th guild until
  the bot is verified (D-d3).
- **Message Content intent.** Reading another bot's `content` needs it; above 100 servers Discord
  requires verification of the bot (an identity check, to check).

## 6. What the receipt says

Provider `discord`, check `connector_read`, existing evidence fields only: `object_id`,
`posted_at` (the snowflake time), `failed` or `error`, `fetched_at`. No new field or hash. New: the
provider value, the type row and the code `credential_can_write` (in the ADR).

The receipt line: "Discord shows the approved message in the channel, posted after the execution
token and not edited."

## 7. Sandbox and policy

A sandbox key gets `422 sandbox_type_unsupported`. Default policy (ADR-008): `approval_required`.

## 8. Open decisions (needs maintainer approval)

- **D-d1: one shared Levyrail verifier bot, with the permission check of §5.** Proposal: yes, with
  the ADR; alternative: the type stays `self_reported`.
- **D-d2: an edited message fails.** Proposal: yes.
- **D-d3: bot verification at 100 servers** (an identity check of the maintainer). Proposal: accept; until
  then, at most 75 servers.

## 9. Tests (written first)

Template §5 items 1–10, and:

1. The bot holding "Send Messages" in the channel, or permissions that cannot be computed: no
   read is sent, `credential_can_write`.
2. A channel of another guild named in the payload: refused at prepare.
3. Empty `content` from a bot without the intent: `scope_missing`, never a pass.
4. The snowflake time decides, not the `timestamp` string.

## 10. Runbook for the maintainer

`docs/runbook/discord.md`: creating the Levyrail application and bot, the Message Content intent,
the install URL with the two permissions, a test server, what the receipt says, removing the bot,
verification at 75 servers.

## 11. Audit row

| Area    | Test evidence or interface                                                              | Remaining coverage                         | Audit risk                                                              |
| ------- | --------------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------- |
| Discord | `docs/connectors/discord.md`; `packages/connectors-verified/test/discord-*.test.ts`; C1 | Live permission read; the intent behaviour | High: one shared bot token for all tenants; it could be granted writes. |
