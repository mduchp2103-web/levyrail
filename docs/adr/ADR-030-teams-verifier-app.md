# ADR-030 — Teams: one verifier app with a read-only, per-team permission

- Status: **Accepted** on 17/12/2026: the decisions D-t1 to D-t5 of §4 were approved as proposed
  (levyrail-ops #1, 7808116204). C9 gates the docs, the receipt contract and the adapter, C4 the
  worker, the migration and the connect route, as they concern a credential. **D-t3 (the `author`
  check and the `failed` value) gates the receipt contract and the adapter**; D-t1, D-t2, D-t4 and
  D-t5 gate the worker and connect PRs. The live checks of §2.2 remain conditions of the worker PR.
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
- **The Entra app registration is a second source of permissions** and must say the same. A tenant
  administrator's consent grants whatever the registration lists in `requiredResourceAccess`,
  whatever the manifest says. So the registration lists **no Graph application permission at all**
  (the read rests on the resource-specific consent only) and, of delegated permissions, only the
  sign-in ones of §2.3 and none that writes. The live check and the runbook both check the
  registration, not only the manifest: a send made with the app token is refused, and the
  registration shows no application permission.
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
  Levyrail's own **connect step, which is a delegated sign-in of a person of the tenant**. The
  app-only token of §2.1 is **not** a proof of who connects: Levyrail can obtain one for any tenant
  where the app is installed, so it shows that the app is there, not that the person connecting
  belongs to that tenant or owns its teams (hard rule 2). The connect step is therefore:
  1. the OAuth2 authorization code flow of the Microsoft identity platform for a user, with a
     `state` bound to the session and the org (ADR-011 §2.1) and the generic `oauth_failed`
     answers of ADR-011 §2.5. PKCE is not claimed here; the connect PR names it only if the flow it
     builds really uses it;
  2. the **tenant id is taken only from the validated ID token** (`tid`, with signature, issuer,
     audience and nonce checked), never from a redirect query, a request body or the app-only
     token;
  3. **each team enters the account's allowed `team_id` list only if** Levyrail has read, with that
     user's delegated token, that the user is an **owner of the team** and that the Levyrail app
     is installed in it. The exact calls and the smallest delegated permissions that serve them are
     "to check" and a condition of the connect PR (the live test of §2.2 covers it); a permission
     broader than that is a change to this ADR;
  4. the user's access and refresh tokens are **dropped at once**: never stored, never logged, as
     for Discord (ADR-029 §2.3).
- **The isolation is per team, not per tenant.** In a default Microsoft 365 tenant any user can
  create a team and so own one, so a tenant-wide binding would let one ordinary employee cut off
  the verifier of the whole company. A **team** connects to **one org**: a second org naming a team
  that is already bound gets the same generic answer as a team where the app is not installed, with
  nothing of the first org in it. Several orgs may hold **different teams of one tenant**. A connect
  adds only the teams the person owns (point 3). An org may connect several tenants, and the
  payload's `account` is then required (template §2 item 4).
- **Lifecycle.** If the app is removed from a team, reads there end `scope_missing` or
  `item_not_found` (Graph answers `403` or `404`), so nothing is read and nothing is learned. The
  account row stays live until its org revokes it.
- **Release (D-t5).** A binding must not be squattable (the case of ADR-029 D-d4): an org lists
  team X while one of its people owns X, that person later loses the role or leaves, and X's real
  owner, in another org, would get `oauth_failed` forever. So a new successful delegated connect by
  a person who **owns X** **moves X only**: X leaves the old account's list, the old org gets an
  event that names no person and no team (events stay free of text, as C1's move of 0141 writes
  them; the team is read from the released row), and X joins the new account's list, in one
  transaction. The rest of the old account is untouched, and an account left with no team is
  revoked. A person can therefore move only the teams they own, which they could already remove the
  app from (and which a team owner can already do anything to). A verification whose binding is
  read after the move commits ends `no_credential` with no Graph request; one that read the
  binding before the move finishes its one read as the old org's, which held the team when the
  action ran. The alternatives, release when the
  app is no longer installed in the team, or require a checked tenant administrator role (a `wids`
  value in the ID token) for a move, are D-t5's other options.

### 2.4 What is stored

- An account with provider `teams`, the **tenant id** as its `host`, the allowed `team_id` list
  (each team only as §2.3 point 3 allows), and **no secret of its own** (the app secret is §2.1's). This differs from F1 §5a, where `host` is
  null except for Shopify and one sealed secret row backs every live account.
- **One live org per team across all orgs** needs the allowed teams to be rows of their own with a
  global unique index on live `(provider, host, team_id)`, which the tenant role cannot read. An
  org's account for a tenant is still one per `(org, provider, host)`; two orgs may each hold an
  account with the same `host` and disjoint teams. A second org's insert of a bound team must fail
  with the generic answer of §2.3, not a database error that names the first, and the move of
  §2.3 is one statement group. Stated here so C1 can size it.
- Provider `teams` is added to the database's closed provider list by a migration (a
  `need-migration` issue for C1 with the exact schema, written when this ADR is accepted). Where the
  allowed teams live (child rows, as the index above needs) is C1's design, subject to RLS and a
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
- **The tenant id from the app-only token, with no sign-in of a person.** It proves the app is
  installed, not who connects: a second org that knows a tenant id could bind it first and lock its
  owner out, and could ask about messages in teams it does not own (§2.3).
- **One org per tenant.** Any user of a default tenant can own a team, so the one who moves a
  tenant-wide binding could be any employee, and would cut off the company's verifier. The unit is
  the team (§2.3, §2.4).
- **The agent's delegated token as the reader.** It can write by definition, and Levyrail would
  hold the agent's refresh token.
- **A per-tenant verifier app.** Each customer would register an application and paste a secret.
  It moves the same risk to a store of customer secrets and breaks the one-step install.
- **Change notifications (subscriptions) as proof.** They tell a subscriber about new messages, but
  need a public endpoint, a subscription lifecycle and still a read to get the content.

## 4. Decisions (approved as proposed on 17/12/2026, levyrail-ops #1 7808116204)

- **D-t1: RSC `ChannelMessage.Read.Group` (per team, consent at install), not tenant-wide.**
  Proposal: yes. Alternative: `ChannelMessage.Read.All`, only if RSC fails the live test.
- **D-t2: the hashed form is `body.content` as Graph returns it, with `body_type`.** Proposal: yes;
  an unstable form for plain text makes the text check `unknown`, never a pass.
- **D-t3: the `author` check and the new `failed` value.** Proposal: yes.
- **D-t4: how the Teams app is distributed.** Proposal: sideloaded for the demo; the store later.
- **D-t5: how a team is released** (§2.3). Proposal: a new delegated connect by an owner of the
  team moves that team only. Alternatives: release when the app is no longer installed in the
  team; or require a checked tenant administrator role for a move.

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
