# Connector: Discord (post a message to a channel)

- Status: **Spec for the gate**, scope decided by the coordinator (levyrail-ops #1, 7780276991).
  Gates (7783121718): C9 for this PR (docs only), the receipt contract and the adapter, with C4's
  read of the credential and tenant parts (7781766573, fixed here); C4 for the worker read (it
  holds the token), the migration and the connect route. Decisions D-d1 to D-d4 of §8 were approved as proposed on 17/12/2026 (levyrail-ops #1,
  7816877889); they gate the connect and worker PRs, the adapter PR did not depend on them. No code before the spec and tests are agreed (hard rule 8).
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
  returns it** (the form it stores): the one safe source is the `content` of the message object
  that Create Message returns, which is the stored form; `docs/integrations/connectors.md` says so, as it does for
  Slack. Discord may strip characters from content (docs, "Create Message"), so an agent that hashes
  what it sent can get a `mismatch` / `text` for text that was posted correctly.
- The hash of the empty text is refused at prepare (`invalid_text_hash`): an empty `content` is what
  Discord sends to a bot that may not read it (§5), and must never match a plan.
- `account` (a connected account's UUID) is optional with one connected guild and required with two or more (F1 §2).
- The target is `discord.com`, URL `https://discord.com/api/v10/channels/{channel_id}/messages`.
- Embeds, attachments, components, polls and replies are not in the payload and are not checked. A
  post that carries any of them still verifies on its `content`. **A post into a thread cannot be
  verified**: a thread is a channel of another `type`, so the read ends `unknown` / `invalid_plan`.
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
failing check decides. The worker's three `GET`s and their status codes are ADR-029 §2.2; this
table is what the judge concludes from them.

| #   | Check                        | Fails as                                                                                                                                                                                                                                                                                                                                                              |
| --- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The channel is the account's | `GET /channels/{id}`: another guild's `guild_id`, `403` or `404` all end `unknown` / `account_mismatch` (one code, so an org cannot probe another guild's channels); a `type` other than text or announcement: `unknown` / `invalid_plan`. Nothing more is sent                                                                                                       |
| 2   | The bot cannot write         | the guard of §5: a write bit → `unknown` / `credential_can_write`; no usable answer → `malformed`, `scope_missing`, `no_credential` or `provider_unavailable`                                                                                                                                                                                                         |
| 3   | Found                        | `404` → `unknown` / `item_not_found`; `403` → `unknown` / `scope_missing`; no reported id → `unknown` / `reported_missing`; `429`, `5xx`, timeout → `unknown` / `provider_unavailable`; body not JSON or not a message → `unknown` / `malformed`                                                                                                                      |
| 4   | Made after the token         | time from the snowflake, `(BigInt(id) >> 22n) + 1420070400000n` ms, computed on a **bigint** (message ids are near 1.3e18, above `Number.MAX_SAFE_INTEGER`, and JS `>>` on a number is 32-bit; docs `reference`), compared by the second with the execution token. Older: `mismatch` / `object_older_than_token`. The same second: `unknown` / `same_second_as_token` |
| 5   | What was approved            | **an empty `content` first**: `unknown` / `scope_missing` (§5, Message Content intent), never a mismatch. Then the SHA-256 of the content (UTF-8 bytes, no normalisation, as Discord returns it) equals `text_sha256`: else `mismatch` / `text`                                                                                                                       |
| 6   | Not edited since             | `edited_timestamp` is `null`; any other value: `mismatch` / `text` (the receipt cannot say which text was read first)                                                                                                                                                                                                                                                 |
| 7   | Used once                    | evidence key `(org_id, "discord", "<channel_id>/<id>")`; a second action naming the same message: `mismatch` / `object_reused`                                                                                                                                                                                                                                        |

The judge also keeps a defensive check: a message whose `channel_id` is not the payload's is
`mismatch` / `wrong_parent`. The path uses the payload's channel, so Discord would answer `404`
first; the check only guards a port that lies.

**Known limits, stated.** A person or another bot posting the approved text in the channel after
the token passes: the read does not check the author. An edit after the read is not seen. The time
is the time Discord made the id, not a clock of the agent's. A post with only an embed or an
attachment cannot be planned (the hash of the empty text is refused).

## 5. The credential and its scope

The decision is ADR-029; this is its summary for the type.

- **One Levyrail verifier bot** (a Discord application of Levyrail's own), added by the server's
  admin through the bot authorisation URL with the permissions **View Channel** and **Read Message
  History** only. The bot token is Levyrail's, in Render only, never per tenant, and the bot's user
  id is a non-secret variable.
- **The guard.** A bot token has no scope: what it can do is set by the roles a server gives it,
  and an admin can later grant "Send Messages". So before every message read the worker asks
  Discord for the bot's computed permissions in the payload's channel,
  `GET /channels/{channel_id}/permissions/member/{bot_user_id}` (docs `resources/channel.md`,
  "Get Channel Member Permissions"), and refuses to read, ending `unknown` /
  `credential_can_write` (a **new** code), when they hold a bit of the closed write list:
  Administrator, Manage Channels, Send Messages, Manage Messages, Manage Roles, Manage Webhooks,
  Manage Threads, Create Public Threads, Create Private Threads, Send Messages in Threads, Pin
  Messages, and the moderation bits Kick Members, Ban Members, Manage Guild, Manage Nicknames,
  Manage Guild Expressions, Manage Events and Moderate Members (bits in ADR-029 §2.2). Add Reactions and Create Invite are not on it, a stated limit.
  It is a per-channel policy check, **not a limit on the token**: the token can write wherever an
  admin granted it, which is why it is in Render only and why the audit row is high risk.
- **Allowlist.** The worker's read is exactly three `GET`s on `discord.com`, API `v10`: the
  channel, the bot's permissions in it and the message. A CI test is red on any other method, any
  other path and any link or base URL that leaves it.
- **What an admin must do.** A server's `@everyone` role usually grants Send Messages, and a bot
  inherits it. Roles only add, so the guard is met per channel, by a **member overwrite for the
  verifier bot that denies** the listed bits (docs `topics/permissions`: member overwrites apply
  last). A channel without it ends `credential_can_write`, and the connect route lists the channels
  that pass.
- This is the template §2 item 1 exception (a credential that could write, guarded) for a
  **fourth provider**: it needs a new maintainer decision (D-d1). Its conditions: `docs/audit/scope.md`
  lists the connector, and the sentence "the bot could be given more rights than Levyrail uses;
  Levyrail only reads" ships in or before the connect PR.
- **Binding a guild to an org.** The `guild_id` on the authorisation redirect is only a hint
  (docs `topics/oauth2`). The app requires the **OAuth2 code grant**; the connect route takes the
  guild from the token exchange, never from the redirect query, and refuses a guild another org
  already connected, with the generic `oauth_failed`. An org may connect several guilds; the
  payload's `account` is then required.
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

The receipt line: "Discord shows the approved message in the channel, by any author, posted after
the execution token and not edited."

## 7. Sandbox and policy

A sandbox key gets `422 sandbox_type_unsupported`. Default policy (ADR-008): `approval_required`.

## 8. Decisions (approved as proposed, 17/12/2026)

- **D-d1: one shared Levyrail verifier bot, with the permission check of §5.** Proposal: yes, with
  the ADR; alternative: the type stays `self_reported`.
- **D-d2: an edited message fails.** Proposal: yes.
- **D-d3: bot verification at 100 servers** (an identity check by the maintainer). Proposal:
  accept; until then, at most 75 servers across all orgs **and a per-org cap** (a small number, set
  in the connect PR), so one org cannot take all 75.
- **D-d4: how a guild is released.** Proposal: a new successful install of the bot in a guild, with
  the code grant proving the installer's current Manage Guild right, **moves the binding**: the old
  account is revoked, with an event to the old org that names no person. Alternative: release the
  binding when the bot is no longer in the guild.

## 9. Tests (written first)

Over a fake of Discord's server that records every request
(`packages/connectors-verified/test/support/fake-discord.ts`). Template §5 items 1–10, and:

1. The bot holding **each** bit of the closed write list of ADR-029 §2.2 (eighteen bits: the eleven
   that can post or re-permission and the seven moderation bits), one test per bit, in the channel:
   no read of the message is sent, `credential_can_write`. Permissions that cannot be read (not
   JSON, not a decimal string of at most 64 bits): `malformed`, no message read.
2. A channel of another guild, a channel that does not exist and a channel the bot cannot see all
   end `account_mismatch`, and the fake records no permission request and no message request for
   them (worker test). A thread or a voice channel: `invalid_plan`.
3. Empty `content` from a bot without the intent: `scope_missing`, never a pass, whatever the plan's hash.
4. The snowflake time decides, not the `timestamp` string. It is computed on a `bigint`: a documented
   snowflake (the example on Discord's `reference` page) gives its known time, and an id for which
   `Number(id)` and `BigInt(id)` give different times is in the suite, so the test is red if the
   conversion is lost.
   4a. Content that Discord changes when it stores it (trailing whitespace, for example): hashed from the
   object Create Message returns, it passes; hashed from the sent text, it ends `mismatch` / `text`.
   The judge sees only the `GET`, so a content that differs from the Create Message object is
   decided by check 5: `mismatch` / `text`.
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
