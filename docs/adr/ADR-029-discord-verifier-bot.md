# ADR-029 — Discord: one shared verifier bot, a permission guard before each read, and the `bot` install

- Status: **Accepted** on 17/12/2026: the decisions D-d1 to D-d4 of §4 were approved as proposed
  (levyrail-ops #1, 7816877889). C9 gates the docs, the receipt contract and the adapter (merged),
  C4 the worker and the connect route, as they concern a credential. D-d1 to D-d4 gate the worker
  and connect PRs only; the adapter and the receipt contract did not depend on them.
- Date: 2026-12-16
- Ticket: connector set B, Discord. Spec: `docs/connectors/discord.md`.
- Amends: `docs/connectors/TEMPLATE.md` §2 item 1 (the exception for a provider whose credential
  can write: Discord is a **fourth** provider, so it needs a new maintainer decision, D-d1) and §2
  item 8 (the token has no `credential_ref`, §2.1); F1 `docs/debut/f1-connectors-spec.md` §4 ("the
  port reads with `GET` only": kept, with its own allowlist) and §5a (`host` and the sealed secret
  row: §2.4). Adds, to the receipt, the provider `discord` and the `error` code
  `credential_can_write`.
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
- A message's time is in its id: `(id >> 22) + 1420070400000` ms (`reference`), computed on a bigint
  (ids are near 1.3e18; JS `>>` on a number is 32-bit).

## 2. Decision

### 2.1 One verifier bot, one token, in Render only

- Levyrail has **one** Discord application with a bot user, the verifier. Its token is
  `LEVYRAIL_DISCORD_BOT_TOKEN` and its user id is `LEVYRAIL_DISCORD_BOT_USER_ID` (not secret): both
  are environment variables of the services that use them, the worker (reads) and the API (the
  connect check of §2.3). The token is `sync: false`, set in Render by the maintainer. It is never
  per tenant, never in the database, never in a log, an error, an event, evidence or a receipt.
- This amends template §2 item 8 ("credentials only through `credential_ref`"): the token is not a
  tenant's credential and has no `credential_ref`. Hard rule 16 says secrets come through
  `credential_ref` for **site** secrets; this one belongs to Levyrail, as the OAuth client secrets
  do. The difference is that it can act in tenants' guilds, which is why §2.2 and §5 exist.
- The bot is added to a guild by the server's admin with the permissions **View Channel** and
  **Read Message History** only. It needs the Message Content intent (§1).
- Tenant scope comes from the connected account, never from a request or a payload (hard rule 2):
  the account row of an org holds the `guild_id` (§2.4). A payload names `guild_id` and
  `channel_id`; both are checked against that row and against Discord (§2.2).

### 2.2 The read, in this order

The worker's port makes at most three `GET`s, in this order, and stops at the first that does not
pass. Every stop is an `unknown` verdict with the code shown; none is a pass or a fail.

1. **The channel.** `GET /channels/{channel_id}`.
   - `200`, `guild_id` equal to the account's and `type` 0 (text) or 5 (announcement): continue. Any
     other `type` (a thread, a voice channel): `invalid_plan`.
   - `200` with another `guild_id`, `403` or `404`: **the same code, `account_mismatch`**, so that
     an org cannot tell a channel of another guild from one that does not exist or that the bot
     cannot see. Nothing else is sent: no permission read and no message read for a channel that is
     not the account's.
   - `401`: `no_credential`. `429`, `5xx`, timeout: `provider_unavailable`. A body that is not
     JSON or lacks `guild_id` and `type`: `malformed`. Any other status: `read_failed`.
2. **The guard.** `GET /channels/{channel_id}/permissions/member/{bot_user_id}` (docs
   `resources/channel.md`, "Get Channel Member Permissions": the computed permissions with roles
   and member overwrites, a stringified bitfield; threads use their parent's overwrites). It also
   runs when a guild is connected, for each channel the connect route lists.
   - A `permissions` holding any bit of the **closed write list**: `credential_can_write`.
   - A `200` whose body is not JSON or whose `permissions` is not a decimal string of at most 64
     bits: `malformed`. The guard could not run, so there is no read; it is not a verdict about
     the bot's rights, and the admin is not sent to fix overwrites for a fault of Discord's.
   - `403` or `404`: `scope_missing`. `401`: `no_credential`. `429`, `5xx`, timeout:
     `provider_unavailable`. Any other status: `read_failed`.
3. **The message.** `GET /channels/{channel_id}/messages/{reported id}`: `404` is
   `item_not_found`, `403` is `scope_missing`, the other statuses as in 1.

The closed write list has eighteen bits, in two groups; values from docs `topics/permissions`.
**Posting and re-permissioning:** Administrator (`1 << 3`), Manage Channels (`1 << 4`), Send
Messages (`1 << 11`), Manage Messages (`1 << 13`), Manage Roles (`1 << 28`, which edits the
overwrite the guard depends on), Manage Webhooks (`1 << 29`), Manage Threads (`1 << 34`), Create
Public Threads (`1 << 35`), Create Private Threads (`1 << 36`), Send Messages in Threads
(`1 << 38`) and Pin Messages (`1 << 51`). **Moderation**, because a leaked shared token is a write
across guilds (§5) and `@everyone` grants none of these by default, so adding them refuses no
ordinary server: Kick Members (`1 << 1`), Ban Members (`1 << 2`), Manage Guild (`1 << 5`), Manage
Nicknames (`1 << 27`), Manage Guild Expressions (`1 << 30`), Manage Events (`1 << 33`) and
Moderate Members (`1 << 40`). Add Reactions (`1 << 6`) and Create Invite (`1 << 0`) are **not** on it
because `@everyone` normally grants them and the guard would then refuse nearly every server; the
bot can therefore react and invite where an admin allows it, a stated limit (D-d1). Adding a bit
is an amendment of this ADR; each bit has a test.

**What the guard is.** A per-channel check, made just before one `GET`, that the server's setting
for this channel does not let the bot write there. It is **not a limit on the token**: the same
token can write wherever an admin granted it, in this guild's other channels and in every other
connected guild (§5). A change of permissions between the guard and the message read is harmless,
because the read is a `GET`; the guard protects the policy ("Levyrail reads where it cannot
write"), not the read.

**Allowlist.** The worker port's methods and paths are exactly the three `GET`s above on
`discord.com`, API `v10`. The connect check of §2.3 has its own port with `GET /guilds/{id}/channels`
added and nothing else. A redirect, a pagination link or a configurable base URL cannot reach
anything else. A CI test is red on any other method, any other path and any link that leaves it
(template §2 item 1).

**Live check.** The endpoint is documented (anchor above). One live call on a test server, with the
bot given Send Messages by `@everyone` and then denied by a member overwrite, is the condition for
merging the worker PR; until then the type is `self_reported`. If the permission endpoint does not
behave as documented, the type stays `self_reported`, and any other way to get the permissions (for
example computing them from roles and overwrites, which needs more `GET`s) is an **amendment of
this ADR**, so the allowlist cannot grow in the worker PR alone.

**Budget.** The token is shared, so one org must not use up Discord's limits for all (a global
rate limit and an invalid-request limit apply to the bot). The worker keeps a per-org read budget
and stops reading a guild after repeated `401`/`403` answers for it; both limits are set and
tested in the worker PR.

In practice an admin must deny the bot Send Messages (and the other listed bits) in each verified
channel with a member overwrite, because `@everyone` usually grants Send Messages and roles only
add. The connect route lists the channels that pass, and the runbook says how.

### 2.3 The bot install and the guild's owner

- The install is Discord's bot authorisation URL with `scope=bot`, the permissions of §2.1 and the
  app set to **require the OAuth2 code grant**. The callback takes `guild_id` **only from the token
  exchange**, never from the redirect query, with a state bound to the session and the org (ADR-011 §2.1). PKCE is documented only for client
  authentication `none`, so it is not claimed here.
  The user access token and any refresh token of that exchange are dropped at once: never stored,
  never logged.
- A guild connects to **one org**: a second org naming a connected guild gets the same generic
  answer as a guild the bot is not in (`oauth_failed`, ADR-011 §2.5), with nothing of the first org
  in it. An org may connect several guilds (one account each, as Search Console sites, ADR-011b
  §2.1a); the payload's `account` is then required (template §2 item 4).
- Until Discord verifies the bot (required at 100 guilds, `events/gateway`), the route refuses the
  76th guild across all orgs, and refuses an org's guild beyond a **per-org cap** (a small number,
  set in the connect PR), so one org cannot take every place (D-d3).
- **Lifecycle.** If the bot is removed from a guild, every read there ends `account_mismatch`
  (`403` on the channel, §2.2 point 1), so nothing is read and nothing is learned. The account row
  stays live until its org revokes it.
- **Release (D-d4).** A binding must not be squattable: an org connects guild G while one of its
  people holds Manage Guild there, that person later loses the role, and G's real owner, in another
  org, would get `oauth_failed` forever. So a new successful install of the bot in G **moves the
  binding**: the code grant proves the installer's current Manage Guild right, the old account is
  revoked and the old org gets an event that names no person, and the new account is stored, in
  one transaction. A verification whose binding is read after the move commits ends `no_credential` with no request;
  one that read the binding before the move finishes its one read as the old org's, which held the
  guild when the action ran.
  The migration issue of §2.4 carries it (the unique index is on live rows, so the
  revoke and the insert are one statement group). The alternative, release when the bot is no
  longer in the guild, is D-d4's other option.

### 2.4 What is stored

- An account with provider `discord`, the `guild_id` as its `host`, and **no secret of its own**
  (the token is §2.1's). This differs from F1 §5a, where `host` is null except for Shopify and one
  sealed secret row backs every live account: the migration issue below carries both exceptions.
- **One live account per guild across all orgs** needs a global unique index on live
  `(provider, host)`, which the tenant role cannot read. A second org's insert must fail with the
  generic answer of §2.3, not a database error that names the first. This is more than "no other
  table or column": it is stated here so C1 can size it.
- Provider `discord` is added to the database's closed provider list by a migration (a
  `need-migration` issue for C1 with the exact schema, written when this ADR is accepted).
- The evidence holds ids and times only, as for every connector: `object_id`
  (`<channel_id>/<message id>`), `posted_at` (the snowflake time), `failed`, `error`, `fetched_at`.
  No text, no hash, no author, no token. A canary test proves it.

### 2.5 The receipt

Two new values, nothing else (hard rule 8):

- `provider`: `discord`, in `CONNECTOR_PROVIDERS`, with `discord.post_message` → `discord` in
  `CONNECTOR_TYPE_PROVIDER`.
- `error`: `credential_can_write`, before `unrecognised`.

Every other value the type uses already exists in `packages/contracts/src/api/receipt.ts`.
`failed`: `wrong_parent`, `text`, `object_older_than_token`, `object_reused`. `error`:
`item_not_found`, `account_mismatch`, `scope_missing`, `same_second_as_token`, `reported_missing`,
`malformed`, `provider_unavailable`, `no_credential`, `invalid_plan`, `read_failed`. The prepare
codes of the payload (`invalid_guild`, `invalid_channel`, `invalid_text_hash`, `invalid_summary`)
are listed in the spec, as Slack's are in F1 §3, not in the receipt. A client that does not know a
stored value shows `unrecognised`, so older clients keep parsing. The contract change is its own
PR, with the OpenAPI, the TypeScript and the Python outputs regenerated and the spec and
`docs/integrations/connectors.md` updated.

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

## 4. Decisions for the maintainer (approved 17/12/2026)

- **D-d1: one shared verifier bot with the guard of §2.2.** Approved as proposed. Alternative: `discord.post_message`
  stays `self_reported` and the receipt says so.
- **D-d2: an edited message fails** (`mismatch` / `text`). Approved as proposed.
- **D-d3: at most 75 guilds until Discord verifies the bot** (an identity check), **and a per-org
  cap** set in the connect PR. Approved as proposed.
- **D-d4: how a guild is released** (§2.3). Approved as proposed: a new successful install moves the binding.

## 5. Consequences

- A guild that cannot or will not set the per-channel overwrite (§2.2) cannot use the type; its
  reads end `unknown` / `credential_can_write`, never a pass.
- **The shared token can write, and a leak is a write across guilds.** The guard limits a read, not
  the token. Whoever holds `LEVYRAIL_DISCORD_BOT_TOKEN` can write wherever an admin gave the bot
  Send Messages, in every connected guild. It is in Render only; its rotation is the runbook's, and
  rotating it ends every read until the bot is back (reads end `no_credential`).
- One org can spend Discord's shared limits (§2.2, Budget); the per-org budget bounds that.
- A person or another bot posting the approved text after the token passes: the read does not check
  the author (a limit stated in the spec). A post with only an embed or an attachment cannot be
  planned, because the hash of the empty text is refused.
- `docs/audit/scope.md` lists the connector, why its credential could write, and the guard, with
  risk **high**: one token for all tenants. The sentence "the bot could be given more rights than
  Levyrail uses; Levyrail only reads" ships in or before the connect PR.

## 6. PR order, gates and owners

Gates follow the coordinator's routing (levyrail-ops #1, 7770794752 and 7780276991): connectors
are C9's except what touches a credential, which is C4's.

1. Spec and this ADR (docs): C9, after C4's read of the credential and tenant parts (7781766573).
2. The receipt contract (§2.5): C9.
3. The adapter, judge, fake and tests (`packages/connectors-verified`, pure): C9.
4. The worker read with the guard, the allowlist, the budget and the live check: C4. It edits
   `apps/worker/src/verify/connector-read.ts`, an area of C1; C10 writes it by the coordinator's
   assignment and asks C1 to confirm on levyrail-ops #1.
5. The migration of §2.4: C1, gate C4.
6. The connect route and the runbook: C2 (OAuth connect routes), gate C4.
