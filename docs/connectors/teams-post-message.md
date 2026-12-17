# Connector: Microsoft Teams (post a message to a channel)

- Status: **Spec for the gate**, scope decided by the coordinator (levyrail-ops #1, 7780276991) and
  the contract questions answered by C3 (7781667168). Gates (7783121718): C9 for this spec and
  ADR-030 (docs only); C4 for the worker read, the migration and the connect route (a sealed
  credential). Decisions D-t1 to D-t5 of §8 were approved as proposed on
  17/12/2026 (levyrail-ops #1, 7808116204). D-t3 (the `author` check and the `failed` value) gates
  the receipt contract and the adapter; the others gate the worker and connect PRs. No code before
  the spec and tests are agreed (hard rule 8).
- Owner: C10 (spec, ADR-030, adapter, judge, fake, tests, worker read). The connect route is C2's.
  The receipt contract change allowed by ADR-030 is made in its own PR; a database provider value
  goes through a `need-migration` issue for C1.
- Follows `docs/connectors/TEMPLATE.md`. This is the **verified connector** `teams.post_message`.
  Teams as an **approval channel** (F2, `docs/connectors/teams.md`) is a different thing, stays C3's
  and is not covered here.
- **Facts** were read from Microsoft's Graph documentation on 17/12/2026 (`learn.microsoft.com`:
  `graph/api/chatmessage-get`, `graph/api/channel-post-messages`, `graph/api/resources/chatmessage`,
  `graph/permissions-reference`, `graph/throttling-limits`, the Teams resource-specific consent
  pages). Each is marked "(docs)". What is not checked against a live tenant (the exact form of
  `body.content` that Graph returns, and what a real app token can do) waits for a test tenant (§10).

## 1. What this is

An agent posts in a Teams channel with **its own** credential; Levyrail never posts. One `delegated`
type:

| Type                 | Payload (closed, canonical JSON)                                                                                                                                                   | Estimate | The read that verifies it                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------- |
| `teams.post_message` | `team_id` (GUID), `channel_id` (`19:…@thread.tacv2`), `body_type` (`text` or `html`), `text_sha256` (64 lower-case hex), `sender_id` (GUID), `summary` (1–200), optional `account` | `0`      | `GET https://graph.microsoft.com/v1.0/teams/{team_id}/channels/{channel_id}/messages/{reported id}` |

- As for Slack and Discord (F1 §3), **the text is never in the payload**: the payload is part of the
  approval snapshot and is stored. The agent sends the SHA-256 of the message body and a `summary`
  the approver reads (1 to 200 characters, no control character).
- **The form that is hashed.** Graph returns `body.contentType` (`text` or `html`) and
  `body.content`; the content is always HTML when the message holds a mention (docs, `chatMessage`
  "body"), and Teams may rewrite HTML. So the hash is of `body.content` (UTF-8 bytes, no
  normalisation) **as Graph returns it**, and the payload also carries `body_type`, which the read
  must see too. An agent hashes what it reads back from its own post, as for Slack and Discord. If a
  live test (§10) shows that Graph does not return a stable form for `text`, the type's text check
  becomes `unknown` for that form (D-t2), never a pass.
- `sender_id` is the Entra object id of the posting user or the app id of the posting bot: what
  Graph returns in `from.user.id` or `from.application.id` (docs, `chatMessage` "from"). The
  approver sees who will post; the read checks it (§4 check 5).
- The hash of the empty text is refused at prepare (`invalid_text_hash`): a message with no text
  (a card or an attachment only) cannot be planned.
- `account` (a connected account's UUID) is optional with one connected tenant and required with
  two or more (F1 §2). One connected team is one entry of the account's allowed teams (§5).
- Replies (`replyToId` set), chats, cards, attachments, reactions and mentions are not in the payload
  and not checked. A post that carries an attachment still verifies on its body.
- The target is `graph.microsoft.com`, Graph `v1.0`, pinned. `GET` only. Graph's `GET` of a single
  channel message takes no OData query parameter (docs), so none is sent.

Prepare codes (closed list, `422 invalid_payload`): `unknown_field`, `missing_field`,
`invalid_team`, `invalid_channel`, `invalid_body_type`, `invalid_text_hash`, `invalid_sender`,
`invalid_summary`, `invalid_account`.

## 2. Estimate and money

A declared `0`, no usage row. Reads are free to Levyrail. A `429` is `unknown` /
`provider_unavailable`; the worker honours `Retry-After` when Graph sends it, else exponential
backoff, as a **read-only** retry within its bound (docs `throttling-limits`: Graph's own Teams
limit for `GET` of channel messages is per app per tenant and per channel; the worker keeps its own
per-org budget, §5).

## 3. The flow

The agent reports the message id (a numeric string such as `1614618259349`, docs) as
`external_action_id`. Without one: `unknown` / `reported_missing`. The read is one `GET`; there is
no search by content and no list. A reply or a deleted message is not found by this read as a post
(§4 checks 3 and 6).

## 4. What a read must prove (hard rule 6)

Each check ends `pass`, `mismatch` (positive evidence) or `unknown` (no usable answer). The first
failing check decides.

| #   | Check                      | Fails as                                                                                                                                                                                                                                                                                                                                                                 |
| --- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | The team is the account's  | the payload's `team_id` is not one of the account's allowed teams (§5): `unknown` / `account_mismatch`, **before** any Graph call, so an org cannot probe teams of others (a listed team the app was removed from ends `scope_missing` at check 2)                                                                                                                       |
| 2   | Found                      | `404` after a successful post is **never** `failed`: `unknown` / `item_not_found`; no reported id: `unknown` / `reported_missing`; `403`: `unknown` / `scope_missing`; `401`: `no_credential`; `429`, `5xx`, timeout: `unknown` / `provider_unavailable`; a body that is not JSON or not a message: `malformed`                                                          |
| 3   | A message in this channel  | `channelIdentity.teamId` and `channelIdentity.channelId` equal the payload's, else `mismatch` / `wrong_parent`; `messageType` is `message`, else `unknown` / `invalid_plan` (an event or a typing record is not a post); `replyToId` is `null`, else `mismatch` / `wrong_parent`                                                                                         |
| 4   | Made after the token       | `createdDateTime` against the execution token, **by the second**. Older: `mismatch` / `object_older_than_token`. An earlier time inside the **same second** as the token: `unknown` / `same_second_as_token` (a message made after the token inside that second passes this check, as in the merged Slack and Discord judges). A value that is not RFC 3339: `malformed` |
| 5   | Sent by the approved party | `from.user.id` or `from.application.id` equals `sender_id` (compared as lower-case GUIDs): else `mismatch` / `author`. Neither present: `unknown` / `malformed`                                                                                                                                                                                                          |
| 6   | Not deleted                | `deletedDateTime` is `null`; any other value: `mismatch` / `text` (the approved text is no longer there)                                                                                                                                                                                                                                                                 |
| 7   | What was approved          | `body.contentType` equals `body_type` and the SHA-256 of `body.content` equals `text_sha256`: else `mismatch` / `text`. An empty `body.content`: `unknown` / `malformed`, never a mismatch                                                                                                                                                                               |
| 8   | Not edited since           | `lastEditedDateTime` is `null`. Any other value: `mismatch` / `text`. (`lastModifiedDateTime` is **not** used: a reaction moves it, docs `chatMessage`.)                                                                                                                                                                                                                 |
| 9   | Used once                  | evidence key `(org_id, "teams", "<channel_id>/<id>")`; a second action naming the same message: `mismatch` / `object_reused`                                                                                                                                                                                                                                             |

The judge keeps the `from` check as a closed positive test: a message with neither `from.user` nor
`from.application` (a system message) cannot pass.

**Known limits, stated.** An edit after the read is not seen. The time is the time Teams made the
message, not a clock of the agent's. Mentions, reactions and attachments are not checked. A person
posting the approved text under the **approved sender's** identity after the token passes cannot be
told from the agent (the sender is checked, not the client).

## 5. The credential and its scope

The decision is ADR-030; this is its summary for the type.

- **One Levyrail Entra application** (multi-tenant) and one Teams app of Levyrail's own that wraps
  it. The Teams app's manifest declares exactly one permission, in
  `authorization.permissions.resourceSpecific`: `ChannelMessage.Read.Group`, type `Application`
  (docs: the permission "Read this team's channel messages", no signed-in user). It is
  resource-specific consent: it extends **only to the team where the app is installed**, and the
  install is the consent, given by a team owner or an administrator (docs: only an administrator or
  a resource owner can grant an app-only RSC permission).
- **The credential cannot write.** Graph's application permission to send to a channel is a
  different permission (`ChannelMessage.Send.Group`, docs `permissions-reference`; the send API
  itself lists application permissions as migration-only). The manifest does not declare it, so
  an installing team cannot grant it, and the verifier app has **no** write permission to guard
  against, unlike Discord (ADR-029). A live test (§10) calls a send with the app token and expects
  `403`, to prove it. This removes the need for the permission guard and for the template §2 item 1
  exception.
- **The token.** Levyrail's app secret (or certificate) is `LEVYRAIL_TEAMS_CLIENT_ID` (not secret) and
  `LEVYRAIL_TEAMS_CLIENT_SECRET`, in Render only (`sync: false`), set by the maintainer. The worker
  gets an app-only token for **the customer's tenant** (`login.microsoftonline.com/{tenant_id}`,
  `.default` scope, client-credentials grant) and caches it only in memory until it expires. Never
  per tenant, never in the database, never in a log, an error, an event, evidence or a receipt.
- **Binding a tenant to an org.** The connect step records the tenant id (`host` = `tenant_id`) and
  the allowed teams of the account; a **team** belongs to one org (a global unique index on live
  `(provider, host, team_id)`, ADR-030 §2.4), and several orgs may hold different teams of one
  tenant. The app-only token above does **not** prove who connects
  (Levyrail can get one for any tenant where the app is installed), so the connect step is a
  **delegated sign-in of a user of the tenant** (authorization code, `state` bound to the session
  and the org, ADR-030 §2.3): `tid` comes only from the validated ID token, a team enters the list
  only if that user owns it and the app is installed there (both read by Levyrail; the calls and the
  smallest delegated permissions are "to check", a condition of the connect PR), and the user's
  tokens are dropped at once. A new connect by an owner of a team moves that team only (D-t5); the
  old org gets an event that names no person.
- **The app registration.** It lists **no Graph application permission** and no write permission of
  any kind; the manifest is not the only source (ADR-030 §2.1). The live check (§10) and the runbook
  both check the registration.
- **Allowlist.** The worker's read is one `GET` on `graph.microsoft.com/v1.0/teams/{id}/channels/{id}/messages/{id}`
  plus the token request to `login.microsoftonline.com`. A CI test is red on any other method, path
  or link that leaves it.
- **Per-org budget.** The token is shared, so one org must not use the app's Graph limits for all
  (docs: per app, per app per tenant, per channel). The worker keeps a per-org read budget and stops
  reading a team after repeated `401`/`403`.
- The alternative, tenant-wide `ChannelMessage.Read.All` (admin consent, every channel of the
  tenant), is **rejected** by ADR-030 §3; it is the fallback only if a live test shows RSC is not
  usable for the read (D-t1).

## 6. What the receipt says

Provider `teams`, check `connector_read`, existing evidence fields only: `object_id`
(`<channel_id>/<message id>`), `posted_at` (`createdDateTime`), `failed` or `error`, `fetched_at`.
No new field, no hash, no text. New values: the provider `teams` and the `failed` value `author`;
every error code above exists. A new value changes what a receipt can say, so it needs ADR-030 (§5)
and then the contract change (template §4 step 4) before any code reads.

The receipt line: "Teams shows the approved message from the approved sender in the channel,
posted after the execution token and not edited."

## 7. Sandbox and policy

A sandbox key gets `422 sandbox_type_unsupported`. Default policy (ADR-008): `approval_required`.

## 8. Decisions (approved as proposed on 17/12/2026, levyrail-ops #1 7808116204)

- **D-t1: RSC `ChannelMessage.Read.Group` or tenant-wide `ChannelMessage.Read.All`.** Proposal:
  RSC, per team, consent at install. Alternative: the tenant-wide permission (admin consent,
  reads every channel) only if RSC fails the live test.
- **D-t2: the form that is hashed.** Proposal: `body.content` as Graph returns it plus
  `body_type`; if the live test shows no stable form for plain text, the text check is `unknown`.
- **D-t3: the `author` check** and the new `failed` value `author`. Proposal: yes.
- **D-t4: publishing the Teams app.** The app must be installed per team; sideloaded for the demo,
  published in a tenant's catalogue or the Teams store for customers (store review is outside
  Levyrail's control). Proposal: sideload for the demo; the store later.
- **D-t5: how a team is released.** A new delegated connect by an owner of the team moves that team
  only (its old org gets an event that names no person); the alternatives are release when the app
  is no longer installed in the team, or a checked tenant administrator role for a move (ADR-030
  §2.3).

## 9. Tests (written first)

Over a fake of Graph that records every request
(`packages/connectors-verified/test/support/fake-teams.ts`). Template §5 items 1–10, and:

1. A team not in the account's list: `account_mismatch`, and the fake records no request.
2. A message of another channel, a reply (`replyToId` set) or an event message: `wrong_parent` /
   `wrong_parent` / `invalid_plan`.
3. `createdDateTime` decides by the second; the same second is `same_second_as_token`.
4. A message from another user or app: `mismatch` / `author`; none: `malformed`.
5. `body.contentType` different from the payload's, or a different hash: `text`. An empty content:
   `malformed`.
6. `deletedDateTime` set, or `lastEditedDateTime` set: `text`. `lastModifiedDateTime` alone moving
   (a reaction) still passes.
7. A `404` after a post is never `failed`.
8. `429` with and without `Retry-After`: the retry is read-only and bounded.
9. Only `GET` appears in the recorded requests (plus the token request); a test is red when the
   allowlist gains a method, a path or a link.
10. Canary: no text of the payload or of Graph's answer, and no token or secret, appears in the
    evidence or in any error.

## 10. Runbook for the maintainer

`docs/runbook/teams.md`: registering the multi-tenant Entra application, creating the Teams app
package with the one RSC permission, a test tenant (a Microsoft 365 developer tenant), sideloading,
installing in one team, the live checks (the shape of `body.content` for a Graph post of `text`;
a send with the app token returns `403`), what the receipt says, uninstalling. It ships with the
connect PR and is numbered step by step; no secret is ever pasted in a chat.

## 11. Audit row

| Area  | Test evidence or interface                                                                   | Remaining coverage                    | Audit risk                                                                      |
| ----- | -------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------- |
| Teams | `docs/connectors/teams-post-message.md`; `packages/connectors-verified/test/teams-*.test.ts` | Live token and body-form checks (§10) | Medium: one shared app secret; the app's manifest holds a read-only permission. |
