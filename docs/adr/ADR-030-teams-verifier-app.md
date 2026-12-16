# ADR-030 — Teams: one verifier app with a read-only, per-team permission

- Status: **Proposed** (C10 writes; C9 gates this docs-only PR, C4 gates the worker, the migration
  and the connect route, as they concern a credential). The decisions D-t1 to D-t4 of §4 need
  maintainer approval before the worker and connect PRs. The adapter and the receipt contract do not
  depend on them.
- Date: 2026-12-17
- Ticket: connector set B, Teams (`teams.post_message`). Spec: `docs/connectors/teams-post-message.md`.
- Amends: `docs/connectors/TEMPLATE.md` §2 item 8 (the app secret has no `credential_ref`, §2.1)
  and F1 `docs/debut/f1-connectors-spec.md` §5a (`host` and the sealed secret row: §2.4). It does
  **not** need the §2 item 1 exception that ADR-029 needed: the credential cannot write (§2.1).
  Adds, to the receipt, the provider `teams` and the `failed` value `author`.
- Read with: ADR-007 (delegated mode), ADR-011 §2.1 to §2.5 (connect), ADR-029 (the same shape for
  Discord), F1 §3, §4, §5a, §5b, `docs/audit/scope.md` item 11.
- Not this: Teams as an approval channel (F2, `docs/connectors/teams.md`) is a different thing.
- No code that reads Teams before this ADR is accepted (hard rule 8).

## 1. Context

An agent posts in a Teams channel with **its own** credential (delegated mode, ADR-007). Levyrail
must read that one message back with a credential that is not the agent's. The facts below were
read from Microsoft's documentation on 17/12/2026 (`learn.microsoft.com`):

- `GET /teams/{team-id}/channels/{channel-id}/messages/{message-id}` returns a `chatMessage`. Its
  application permissions are `ChannelMessage.Read.Group`, `ChannelMessage.Read.All`,
  `Group.Read.All` and `Group.ReadWrite.All`; the delegated ones need a signed-in user
  (`graph/api/chatmessage-get`). It takes no OData query parameter.
- `ChannelMessage.Read.Group` is a **resource-specific consent** permission, "Read this team's
  channel messages, without a signed-in user". It extends only to the team where the app is
  installed; the install is the consent; only an administrator or a resource owner can grant an
  app-only RSC permission (`permissions-reference`, `resource-specific-consent`).
- Sending to a channel: the API's application permission is `Teamwork.Migrate.All`, migration only;
  a delegated user needs `ChannelMessage.Send` (`graph/api/channel-post-messages`). The RSC send
  permission is a different one, `ChannelMessage.Send.Group` (`permissions-reference`).
- A message carries `createdDateTime`, `lastEditedDateTime` (null until edited),
  `deletedDateTime`, `lastModifiedDateTime` (moved by a reaction too), `messageType`, `replyToId`,
  `from` (`user` or `application`), `channelIdentity` (`teamId`, `channelId`) and `body`
  (`contentType` `text` or `html`; always HTML with a mention) (`resources/chatmessage`).
- Teams throttling is per app, per app per tenant and per channel (`throttling-limits`).

## 2. Decision

### 2.1 One verifier app, one secret, in Render only, with no write permission

- Levyrail has **one** multi-tenant Entra application and one Teams app wrapping it. The Teams app
  manifest declares exactly one permission, `ChannelMessage.Read.Group` (type `Application`), in
  `authorization.permissions.resourceSpecific`. A team owner or administrator installs the app in
  the team; that is the consent, and it covers that team only.
- **The credential cannot write.** The manifest does not declare `ChannelMessage.Send.Group` or any
  other write permission, and an installer cannot grant what the manifest does not declare. The
  verifier therefore has nothing to guard against, and there is no permission check before the read
  (contrast ADR-029 §2.2). This is a claim from documentation, so a live call on a test tenant is a
  condition of the worker PR: a send made with the app token must be refused.
- The app's client id is `LEVYRAIL_TEAMS_CLIENT_ID` (not secret) and its secret is
  `LEVYRAIL_TEAMS_CLIENT_SECRET`, environment variables of the worker, `sync: false`, set in Render
  by the maintainer. It is never per tenant, never in the database, never in a log, an error, an
  event, evidence or a receipt. This amends template §2 item 8, as ADR-029 §2.1 did for Discord.
- The worker obtains an app-only token for the **customer's** tenant with the client-credentials
  grant (`.default` scope), keeps it in memory until it expires, and never writes it down.
- Tenant scope comes from the connected account, never from a request or a payload (hard rule 2):
  the account holds the tenant id and the allowed `team_id` list (§2.4). A payload names `team_id`
  and `channel_id`; the team is checked against the list **before** any Graph call.

### 2.2 The read

The worker's port makes **one** `GET` on `graph.microsoft.com/v1.0` after the token request, and
stops there. Every stop is an `unknown` verdict with the code of the spec §4; none is a pass or a
fail. `404` after a successful post is never `failed`. `429` is a read-only retry, `Retry-After`
when sent, else exponential backoff, bounded. A per-org budget keeps one org from using the app's
Graph limits for all, and the worker stops reading a team after repeated `401`/`403`.

**Allowlist.** Methods and paths are exactly that `GET` and the token request. A redirect, a
paging link (`@odata.nextLink`) or a configurable base URL cannot reach anything else. A CI test is
red on any other method, any other path and any link that leaves it (template §2 item 1).

**Live check.** Two things are not knowable from documentation and are the condition for merging
the worker PR: the form of `body.content` Graph returns for a post made with `contentType` `text`
(D-t2), and that the app token cannot send. Until then the type is `self_reported`.

### 2.3 The install and the team's owner

- The install is a Teams app install in one team (by a team owner or an administrator), followed by
  Levyrail's own connect step, which records the tenant and the teams (ADR-011 §2.1 to §2.5 apply:
  state, PKCE-bound flow, generic `oauth_failed` answers). The tenant id is read from the token
  Levyrail itself obtains for that tenant, never from a redirect query.
- A tenant connects to **one org**: a second org naming a connected tenant gets the same generic
  answer as a tenant that has not installed the app, with nothing of the first org in it. An org may
  connect several tenants, and the payload's `account` is then required (template §2 item 4).
- **Lifecycle.** If the app is removed from a team, reads there end `scope_missing` or
  `item_not_found` (Graph answers `403` or `404`), so nothing is read and nothing is learned. The
  account row stays live until its org revokes it. There is no automatic release in this slice (a
  stated limit).

### 2.4 What is stored

- An account with provider `teams`, the **tenant id** as its `host`, the allowed `team_id` list,
  and **no secret of its own** (the app secret is §2.1's). This differs from F1 §5a, where `host` is
  null except for Shopify and one sealed secret row backs every live account.
- **One live account per tenant across all orgs** needs a global unique index on live
  `(provider, host)`, which the tenant role cannot read. A second org's insert must fail with the
  generic answer of §2.3, not a database error that names the first. Stated here so C1 can size it.
- Provider `teams` is added to the database's closed provider list by a migration (a
  `need-migration` issue for C1 with the exact schema, written when this ADR is accepted). Where the
  allowed `team_id` list lives (a column or child rows) is C1's choice, subject to RLS and a
  two-tenant test.
- The evidence holds ids and times only, as for every connector: `object_id`
  (`<channel_id>/<message id>`), `posted_at`, `failed`, `error`, `fetched_at`. No text, no hash, no
  author, no token. A canary test proves it.

### 2.5 The receipt

Two new values, nothing else (hard rule 8):

- `provider`: `teams`, in `CONNECTOR_PROVIDERS`, with `teams.post_message` → `teams` in
  `CONNECTOR_TYPE_PROVIDER`.
- `failed`: `author` (the sender is not the approved one), before `unrecognised`.

Every other value the type uses already exists in `packages/contracts/src/api/receipt.ts`.
`failed`: `wrong_parent`, `text`, `object_older_than_token`, `object_reused`. `error`:
`item_not_found`, `account_mismatch`, `scope_missing`, `same_second_as_token`, `reported_missing`,
`malformed`, `provider_unavailable`, `no_credential`, `invalid_plan`, `read_failed`. The prepare
codes of the payload are listed in the spec, not in the receipt. A client that does not know a
stored value shows `unrecognised`, so older clients keep parsing. The contract change is its own
PR, with the OpenAPI, the TypeScript and the Python outputs regenerated, the web words and the
spec and `docs/integrations/connectors.md` updated.

## 3. Alternatives rejected

- **Tenant-wide `ChannelMessage.Read.All` (application).** It needs administrator consent for the
  whole tenant and reads every channel, not the one team that asked. Kept only as the fallback if
  a live test shows RSC cannot serve the read (D-t1).
- **The agent's delegated token as the reader.** It can write by definition, and Levyrail would
  hold the agent's refresh token.
- **A per-tenant verifier app.** Each customer would register an application and paste a secret.
  It moves the same risk to a store of customer secrets and breaks the one-step install.
- **Change notifications (subscriptions) as proof.** They tell a subscriber about new messages, but
  need a public endpoint, a subscription lifecycle and still a read to get the content.

## 4. Decisions for the maintainer (need maintainer approval)

- **D-t1: RSC `ChannelMessage.Read.Group` (per team, consent at install), not tenant-wide.**
  Proposal: yes. Alternative: `ChannelMessage.Read.All`, only if RSC fails the live test.
- **D-t2: the hashed form is `body.content` as Graph returns it, with `body_type`.** Proposal: yes;
  an unstable form for plain text makes the text check `unknown`, never a pass.
- **D-t3: the `author` check and the new `failed` value.** Proposal: yes.
- **D-t4: how the Teams app is distributed.** Proposal: sideloaded for the demo; the store later.

## 5. Consequences

- A team that has not installed the app cannot use the type; its reads end `unknown`, never a pass.
- **The shared secret reads, and a leak is a read across teams.** `LEVYRAIL_TEAMS_CLIENT_SECRET`
  lets its holder read the channel messages of every team where the app is installed. It is in
  Render only, its rotation is the runbook's, and rotating it ends every read until it is set
  (reads end `no_credential`). It cannot write (§2.1, to be proved live).
- One org can spend the app's shared Graph limits; the per-org budget bounds that.
- A person using the approved sender's identity to post the approved text is not told from the
  agent; the read checks who, not which client.
- `docs/audit/scope.md` lists the connector, why one credential serves all tenants, and its
  read-only manifest, with risk **medium**.

## 6. PR order, gates and owners

Gates follow the coordinator's routing (levyrail-ops #1, 7783121718): docs, specs and connectors
are C9's except what touches a credential, which is C4's.

1. Spec and this ADR (docs): C9.
2. The receipt contract (§2.5), with the API projection, the web words and the generated clients
   that merged guard tests force: C9.
3. The adapter, judge, fake and tests (`packages/connectors-verified`, pure), with the two-line
   edit of `tests/contract/api-receipt-connector.test.ts` under the standing rule 9 OK: C9.
4. The worker read with the allowlist, the budget and the live checks: C4. It edits
   `apps/worker/src/verify/connector-read.ts` (C1's), so C1 confirms on levyrail-ops #1.
5. The `need-migration` issue for C1 (§2.4), then the migration: C4.
6. The connect route (C2's) and `docs/runbook/teams.md`: C4.
