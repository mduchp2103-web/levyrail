# Connector: Discord (post a message to a channel)

- Status: **Spec for the gate**, scope decided by the coordinator (levyrail-ops #1, 16/12). Gate:
  C9 for the adapter and the worker read; C4 for the ADR (ADR-029) and the credential and connect
  parts. Decisions D-d1 to D-d3 of §8 need maintainer approval before the connect and worker PRs;
  the adapter PR does not depend on them. No code before the spec and tests are agreed (hard rule 8).
- Owner: C10 (spec, ADR-029, adapter, judge, fake, tests, worker read). The connect route is C2's
  (OAuth connect routes). The receipt contract change allowed by ADR-029 is made in its own PR; the
  database provider value, if one is needed, goes through a `need-migration` issue for C1.
- Follows `docs/connectors/TEMPLATE.md`. Discord as an **approval channel** is a different thing
  (F2, ADR-013) and is not covered here.
- **Facts** were read from Discord's current API documentation on 16/12/2026
  (`docs.discord.com/developers`: `resources/message`, `resources/channel`, `events/gateway`,
  `topics/oauth2`, `topics/rate-limits`, `reference`). Each is marked "(docs)". The one thing not
  checked against a live server is the behaviour of a real bot token, which waits for a test server
  (§10).

## 1. What this is

An agent posts in a Discord server's text channel with **its own** bot; Levyrail never posts. One
`delegated` type:

| Type                   | Payload (closed, canonical JSON)                                                                              | Estimate | The read that verifies it                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------ |
| `discord.post_message` | `guild_id`, `channel_id` (snowflakes, `^[0-9]{17,20}$`), `text_sha256` (64 lower-case hex), `summary` (1–200) | `0`      | `GET https://discord.com/api/v10/channels/{channel_id}/messages/{reported id}` |

- As for Slack (F1 §3), **the text is never in the payload**: the payload is part of the approval
  snapshot and is stored. The agent sends the SHA-256 of the message content and a `summary` the
  approver reads (1 to 200 characters, no control character). The hash is of the content **as Discord
  returns it** (the form it stores); `docs/integrations/connectors.md` says so, as it does for
  Slack. Discord may strip characters from content (docs, "Create Message"), so an agent that hashes
  what it sent can get a `mismatch` / `text` for text that was posted correctly.
- The hash of the empty text is refused at prepare (`invalid_text_hash`): an empty `content` is what
  Discord sends to a bot that may not read it (§5), and must never match a plan.
- `account` (a connected account's UUID) is optional, as for every connector (F1 §2).
- The target is `discord.com`, URL `https://discord.com/api/v10/channels/{channel_id}/messages`.
- Embeds, attachments, components, polls, replies and threads are not in the payload and are not
  checked. A post that carries any of them still verifies on its `content`.
- Mentions are not checked.
- API version `v10`, pinned. The read sends `Authorization: Bot <token>` and the `User-Agent`
  form Discord requires (`DiscordBot (<url>, <version>)`, docs `reference`).

Prepare codes (closed list, `422 invalid_payload`): `unknown_field`, `missing_field`,
`invalid_guild`, `invalid_channel`, `invalid_text_hash`, `invalid_summary`, `invalid_account`.

## 2. Estimate and money

A declared `0`, no usage row. Reads are free. A `429` is `unknown` / `provider_unavailable`; the
worker honours `Retry-After` within its bound (docs `topics/rate-limits`: the header and the
`retry_after` field).

## 3. The flow

The agent reports the message id (a snowflake) as `external_action_id`. Without one: `unknown` /
`reported_missing`. The read is one `GET`; there is no search by content (the bot would need the
Message Content intent for the whole channel history, and Levyrail reads one message).

## 4. What a read must prove (hard rule 6)

Each check ends `pass`, `mismatch` (positive evidence) or `unknown` (no usable answer). The first
failing check decides.

| #   | Check                  | Fails as                                                                                                                                                                                                                             |
| --- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Found                  | `404` → `unknown` / `item_not_found`; `403` (the bot cannot see the channel) → `unknown` / `scope_missing`; `429`, `5xx`, timeout → `unknown` / `provider_unavailable`; body not JSON or not a message → `unknown` / `malformed`     |
| 2   | Belongs to the account | the answer's `channel_id` is not the payload's → `mismatch` / `wrong_parent`. The channel is in the connected guild: refused at prepare, and again at read by `GET /channels/{id}` → `guild_id`, else `unknown` / `account_mismatch` |
| 3   | Made after the token   | time from the snowflake, `(id >> 22) + 1420070400000` ms (docs `reference`), compared by the second with the execution token. Older: `mismatch` / `object_older_than_token`. The same second: `unknown` / `same_second_as_token`     |
| 4   | What was approved      | the SHA-256 of the message's `content` equals the payload's `text_sha256`: `mismatch` / `text`. An empty `content`: `unknown` / `scope_missing` (see §5, Message Content intent)                                                     |
| 5   | Not edited since       | `edited_timestamp` is `null`; any other value: `mismatch` / `text` (the receipt cannot say which text was read first)                                                                                                                |
| 6   | Used once              | evidence key `(org_id, "discord", "<channel_id>/<id>")`; a second action naming the same message: `mismatch` / `object_reused`                                                                                                       |

**Known limits, stated.** A person or another bot posting the approved text in the channel after
the token passes: the read does not check the author. An edit after the read is not seen. The time
is the time Discord made the id, not a clock of the agent's.

## 5. The credential and its scope

- **One Levyrail verifier bot** (a Discord application of Levyrail's own), added by the server's
  admin through the bot authorisation URL with the permissions **View Channel** and **Read Message
  History** only. The bot token is Levyrail's, in Render only, never per tenant.
- **Why this needs an ADR first (ADR-029).** A bot token has no scope: what it can do is set by the roles a
  server gives it, and an admin can later grant "Send Messages". So:
  1. before each read the worker asks Discord for the bot's permissions in the payload's channel:
     `GET /channels/{channel_id}/permissions/member/{bot_user_id}` (docs `resources/channel`, "Get
     Channel Member Permissions": the computed permissions with roles and overwrites, a stringified
     bitfield). It refuses to read and ends `unknown` / `credential_can_write` (a **new** code)
     when the field holds any bit of the closed write list, or when the answer cannot be read. The
     list is Administrator (`1 << 3`), Send Messages (`1 << 11`), Manage Messages (`1 << 13`),
     Manage Webhooks (`1 << 29`) and Send Messages in Threads (`1 << 38`), values from docs
     `topics/permissions`. Adding a bit is an amendment of ADR-029. The same check runs when the
     guild is connected;
  2. the adapter's read goes through a **fixed allowlist of method and path**: `GET` of the two
     channel paths above plus `GET /channels/{id}`. Anything else is refused before it is sent. A
     redirect, a pagination link or a configurable base URL cannot get around it. A CI test is
     red on any other method, any other path, and any link or base URL that leaves the allowlist;
  3. the token is shared by all tenants, so the tenant comes from the connected `guild_id`, never
     from the payload.
- **What an admin must do.** A server's `@everyone` role usually grants Send Messages, and a bot
  inherits it. Roles only add, so the guard is met per channel, by a **member overwrite for the
  verifier bot that denies** Send Messages and Send Messages in Threads (docs `topics/permissions`:
  member overwrites apply last), and by never giving the bot Administrator, Manage Messages or
  Manage Webhooks. A channel without that overwrite ends `credential_can_write`, and the connect
  route lists the channels that pass.
- This is the template §2 item 1 exception (a credential that could write, guarded) for a
  **fourth provider**: it needs a new maintainer decision (D-d1). Its conditions: the PR is `core`
  with C4 as gate, `docs/audit/scope.md` lists the connector, and the sentence "the bot could be
  given more rights than Levyrail uses; Levyrail only reads" ships in or before the connect PR.
- **Binding a guild to an org.** The `guild_id` on the authorisation redirect is only a hint
  (docs `topics/oauth2`). The app must require the **OAuth2 code grant**; the connect route then
  takes the guild from the token exchange, never from the redirect query, and refuses a guild that
  another org already connected. ADR-011b covers Search Console only, so this `bot` install is
  part (b) of ADR-029, one credential with the guard of part (a).
- **Message Content intent.** Reading another bot's `content` needs the privileged intent; without
  it Discord sends an empty `content`, and the only exceptions are the bot's own messages, DMs and
  mentions of the bot (docs `events/gateway`). It is a toggle in the developer portal until the
  app is in 100 guilds; verified apps (required at 100) must be approved for it (D-d3).

## 6. What the receipt says

Provider `discord`, check `connector_read`, existing evidence fields only: `object_id`
(`<channel_id>/<message id>`), `posted_at` (the snowflake time), `failed` or `error`, `fetched_at`.
No new field, no hash, no text. New values: the provider `discord` and the `error` code
`credential_can_write`; every other code above exists. A new value changes what a receipt can say,
so it needs ADR-029 (§5) and then the contract change (template §4 step 4) before any code reads.

The receipt line: "Discord shows the approved message in the channel, posted after the execution
token and not edited."

## 7. Sandbox and policy

A sandbox key gets `422 sandbox_type_unsupported`. Default policy (ADR-008): `approval_required`.

## 8. Open decisions (need maintainer approval)

- **D-d1: one shared Levyrail verifier bot, with the permission check of §5.** Proposal: yes, with
  the ADR; alternative: the type stays `self_reported`.
- **D-d2: an edited message fails.** Proposal: yes.
- **D-d3: bot verification at 100 servers** (an identity check by the maintainer). Proposal:
  accept; until then, at most 75 servers.

## 9. Tests (written first)

Over a fake of Discord's server that records every request
(`packages/connectors-verified/test/support/fake-discord.ts`). Template §5 items 1–10, and:

1. The bot holding any bit of the closed write list (Administrator, Send Messages, Manage Messages,
   Manage Webhooks, Send Messages in Threads) in the channel, or permissions that cannot be read: no read of the message is sent, `credential_can_write`.
2. A channel of another guild named in the payload: refused at prepare.
3. Empty `content` from a bot without the intent: `scope_missing`, never a pass, whatever the plan's hash.
4. The snowflake time decides, not the `timestamp` string.
5. A `text_sha256` that is not 64 lower-case hex characters, or is the hash of the empty text:
   `invalid_text_hash`; a summary that is empty, longer than 200 or holds a control character:
   `invalid_summary`.
6. Only `GET` appears in the recorded requests; a test is red when the allowlist gains a method, a
   path, or a link that leaves it.
7. Canary: no text of the payload or of Discord's answer, and no token, appears in the evidence or
   in any error.

## 10. Runbook for the maintainer

`docs/runbook/discord.md`: creating the Levyrail application and bot, requiring the OAuth2 code
grant, the Message Content intent, the authorisation URL with the two permissions, the member
overwrite that denies the bot Send Messages in each channel, a test server,
what the receipt says, removing the bot, verification at 75 servers. It ships with the connect PR
and is numbered step by step; no secret is ever pasted in a chat.

## 11. Audit row

| Area    | Test evidence or interface                                                          | Remaining coverage                         | Audit risk                                                              |
| ------- | ----------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------- |
| Discord | `docs/connectors/discord.md`; `packages/connectors-verified/test/discord-*.test.ts` | Live permission read; the intent behaviour | High: one shared bot token for all tenants; it could be granted writes. |
