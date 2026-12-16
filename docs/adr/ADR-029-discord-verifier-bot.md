# ADR-029 — Discord: one shared verifier bot, a permission guard before each read, and the `bot` install

- Status: **Proposed** (C10 writes; C4 gates, as it concerns a credential; C3 agreed the contract
  scope on levyrail-ops #1). The three decisions D-d1 to D-d3 of §4 need maintainer approval before
  the connect and worker PRs. The adapter and the receipt contract do not depend on them.
- Date: 2026-12-16
- Ticket: connector set B, Discord. Spec: `docs/connectors/discord.md`.
- Amends: `docs/connectors/TEMPLATE.md` §2 item 1 (the exception for a provider whose credential
  can write: Discord is a **fourth** provider, so it needs a new maintainer decision, D-d1), F1
  `docs/debut/f1-connectors-spec.md` §4 ("the port reads with `GET` only": kept, with one more
  allowlist) and §5a ("one live account per org and provider": kept, with one guild per org).
  Adds, to the receipt, the provider `discord` and the `error` code `credential_can_write`.
- Read with: ADR-007 (delegated mode), ADR-011 §2.1 to §2.5 (connect), ADR-011b (the model of a
  guarded exception), F1 §3, §4, §5a, §5b, `docs/audit/scope.md` item 11.
- No code that reads Discord before this ADR is accepted (hard rule 8).

## 1. Context

An agent posts in a Discord channel with **its own** bot (delegated mode, ADR-007). Levyrail must
read that one message back with a credential that is not the agent's. Discord has no read-only API
key and no OAuth scope for reading a channel as a user without the server's consent. A bot's power
is the sum of the roles it holds and the channel overwrites of the server, and an admin can change
them at any time. The facts below were read from Discord's documentation on 16/12/2026
(`docs.discord.com/developers`):

- `GET /channels/{channel.id}/messages/{message.id}` needs View Channel and Read Message History
  (`resources/message`).
- `GET /channels/{channel.id}/permissions/member/{user.id}` returns the member's computed
  permissions in the channel, with roles and member overwrites, as a stringified bitfield
  (`resources/channel`, "Get Channel Member Permissions"). It needs View Channel.
- Without the Message Content privileged intent, a bot receives an empty `content` for another
  bot's message. The exceptions are its own messages, DMs and mentions of it (`events/gateway`). The
  intent is a portal toggle until the app is in 100 guilds, then it needs approval.
- The `guild_id` on the authorisation redirect is a hint; the app can require the OAuth2 code grant,
  and the token exchange then reports the guild (`topics/oauth2`).
- A message's time is in its id: `(id >> 22) + 1420070400000` ms (`reference`).

## 2. Decision

### 2.1 One verifier bot, one token, in Render only

- Levyrail has **one** Discord application with a bot user, the verifier. Its token is
  `LEVYRAIL_DISCORD_BOT_TOKEN`, an environment variable of the services that read with it
  (`sync: false`, set in Render by the maintainer). It is never per tenant, never stored in the
  database, never in a log, an error, an event, evidence or a receipt.
- The bot is added to a guild by the server's admin with the permissions **View Channel** and
  **Read Message History** only. It needs the Message Content intent (§1).
- Tenant scope comes from the connected account, never from a request or a payload (hard rule 2):
  the account row of an org holds the `guild_id` (§2.4). A payload names `guild_id` and
  `channel_id`; both are checked against that row and against Discord (§2.2 point 4).

### 2.2 The guard: no read with a bot that can write

Before **every** read of a message, and when a guild is connected, the port asks Discord for the
bot's computed permissions in the payload's channel
(`GET /channels/{channel_id}/permissions/member/{bot_user_id}`).

1. If the field holds any bit of the **closed write list**, nothing else is sent and the read ends
   `unknown` with the new `error` code `credential_can_write`. The list: Administrator (`1 << 3`),
   Send Messages (`1 << 11`), Manage Messages (`1 << 13`), Manage Webhooks (`1 << 29`), Send Messages
   in Threads (`1 << 38`). Adding a bit is an amendment of this ADR.
2. **Fail closed.** If the answer is a `200` that is not JSON, or whose `permissions` is not a
   decimal string of at most 64 bits, the read ends `credential_can_write` too: the guard could not
   run, and a bot that cannot be shown to be read-only is not read with. A `403` (the bot cannot
   see the channel) ends `scope_missing`; a `429`, a `5xx` or a timeout ends `provider_unavailable`.
   Those are failures to answer, not a reading of the permissions, and neither is a pass. A reader
   who cannot confirm the endpoint in Discord's documentation must treat it as absent: the type
   then stays `self_reported` (D-d1, alternative).
3. **No cache.** The permissions are asked for each read. A read is one message, so the cost is one
   more `GET`.
4. After the guard, the port reads `GET /channels/{channel_id}` (its `guild_id` must be the
   account's, else `account_mismatch`, and the payload's `guild_id`, else the plan is refused) and
   then the message.
5. The port's methods and paths are a **fixed allowlist**: `GET` of `/channels/{id}`,
   `/channels/{id}/permissions/member/{bot_user_id}` and `/channels/{id}/messages/{id}`, on
   `discord.com`, API `v10`. A redirect, a pagination link or a configurable base URL cannot reach
   anything else. A CI test is red on any other method, any other path and any link that leaves it
   (template §2 item 1).
6. In practice an admin must deny the bot Send Messages in each verified channel with a member
   overwrite, because `@everyone` usually grants it and roles only add. The connect route lists
   the channels that pass the guard, and the runbook says how.

### 2.3 The bot install and the guild's owner

- The install is Discord's bot authorisation URL with `scope=bot`, the permissions of §2.1 and the
  app set to **require the OAuth2 code grant**. The callback takes `guild_id` **only from the token
  exchange**, never from the redirect query. A state and a PKCE-bound flow as ADR-011 §2.1.
- A guild connects to **one org**: a second org naming a connected guild gets the same generic
  answer as a guild the bot is not in (`oauth_failed`, ADR-011 §2.5), with nothing of the first org
  in it.
- Until Discord verifies the bot (required at 100 guilds, `events/gateway`), the route refuses the
  76th guild (D-d3).
- Removing the bot from the guild, or revoking the account in Levyrail, ends every read of that
  guild with `no_credential`. The token is not touched.

### 2.4 What is stored

- An account with provider `discord`, **no secret of its own** (the token is §2.1's), and the
  `guild_id` as its host. One live account per guild across orgs; one per org and guild.
- Provider `discord` is added to the database's closed provider list by a migration (a
  `need-migration` issue for C1, with the exact schema, written when this ADR is accepted). No
  other table or column.
- The evidence holds ids and times only, as for every connector: `object_id`
  (`<channel_id>/<message id>`), `posted_at` (the snowflake time), `failed`, `error`, `fetched_at`.
  No text, no hash, no author, no token. A canary test proves it.

### 2.5 The receipt

Two new values, nothing else (hard rule 8):

- `provider`: `discord`, in `CONNECTOR_PROVIDERS`, with `discord.post_message` → `discord` in
  `CONNECTOR_TYPE_PROVIDER`.
- `error`: `credential_can_write`, before `unrecognised`.

Every other code the type uses exists (`item_not_found`, `account_mismatch`, `scope_missing`,
`same_second_as_token`, `reported_missing`, `wrong_parent`, `text`, `object_older_than_token`,
`object_reused`). A client that does not know a stored value shows `unrecognised`, so older
clients keep parsing. The contract change is its own PR, with the OpenAPI, the TypeScript and the
Python outputs regenerated and the spec and `docs/integrations/connectors.md` updated.

## 3. Alternatives rejected

- **The agent's own bot token as the reader.** It can write by definition; Levyrail would hold the
  agent's write credential.
- **A per-tenant verifier bot.** Each customer would create a Discord application and paste a
  token that can write. It shifts the same risk to a store of customer tokens and breaks the "one
  click" install.
- **No guard, trust the admin's setup.** The bot's rights can change after the connect; the guard
  is the only check that runs where the read is made.
- **A webhook or an interaction as the proof.** Discord does not tell Levyrail about a post made by
  another bot; only a read of the message can.

## 4. Decisions for the maintainer (need maintainer approval)

- **D-d1: one shared verifier bot with the guard of §2.2.** Proposal: yes. Alternative: `discord.post_message`
  stays `self_reported` and the receipt says so.
- **D-d2: an edited message fails** (`mismatch` / `text`). Proposal: yes.
- **D-d3: at most 75 guilds until Discord verifies the bot** (an identity check). Proposal: accept.

## 5. Consequences

- A guild that cannot or will not set the per-channel overwrite (§2.2 point 6) cannot use the type;
  its reads end `unknown` / `credential_can_write`, never a pass.
- The shared token is one secret whose loss lets the holder read the channels of every connected
  guild that gave the bot View Channel. It is in Render only, and its rotation is the runbook's.
- A person or another bot posting the approved text after the token passes: the read does not check
  the author (a limit stated in the spec).
- `docs/audit/scope.md` lists the connector, why its credential could write, and the guard; the
  sentence "the bot could be given more rights than Levyrail uses; Levyrail only reads" ships in or
  before the connect PR.

## 6. PR order

1. Spec and this ADR (docs). 2. The receipt contract (§2.5). 3. The adapter, judge, fake and tests
   (`packages/connectors-verified`, pure). 4. The worker read with the guard and the allowlist. 5. The
   migration of §2.4 (C1). 6. The connect route (C2) with the runbook. Gates: C9 for 2 to 4 where they
   touch no credential; C4 for this ADR, 4 and 6.
