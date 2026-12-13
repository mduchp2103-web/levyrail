# Approval channel: Microsoft Teams (approve in a personal chat; alerts)

- Status: **Draft**: interface for #278, waiting for objections and the founder decisions of §8.
  No code before they are answered and the amendment of §6 is accepted (hard rule 8).
- Owners: C3 (this spec; the amendment of §6 to ADR-013 and api-spec §4.15; the Teams part of
  `packages/notify`; contracts and OpenAPI; the `apps/api` routes `POST /internal/chat/teams` and
  `/v1/chat/teams/installations`, `core`, as C3 wrote the Slack ones in `slack-webhook.ts` and
  `slack-install.ts`). C1: the migration of §6, `resolve_chat_press` for Teams, the worker's sender.
  C2: the environment variables in `render.yaml` (`core`). C5: the dashboard screens (link, tenant,
  chat on/off) for wave 2, by the coordinator's assignment #278 7602845182. C3:
  `docs/runbook/teams.md`.
- Teams is an **approval channel**, not a verified connector (`docs/connectors/TEMPLATE.md` §1):
  it follows F2 (`docs/debut/f2-chat-approval-spec.md`) and ADR-013 as a third provider next to
  Telegram and Slack. This file says only what differs; where it is silent, F2 applies.
- Microsoft facts marked "to check" were not confirmed against Microsoft's current docs or a live
  tenant by the author; each is a test or a runbook step before the PR that relies on it.
- The protocol is written by hand: the Bot Framework SDK reached end of support at the end of 2025
  (its successor is the Microsoft 365 Agents SDK), and the four calls used here do not need it. The
  same choice as Slack and Telegram, and it keeps the checks of §4 in one reviewable place.

## 1. What this is

A person of the org who uses Microsoft Teams gets the F2 approval message in a **personal chat**
with the Levyrail bot, and approves or rejects with a button. The F2 alerts (feature 4) can go to
the same chat. Same decision (`POST /v1/approvals/{action_id}/decision`), bound to the snapshot hash
the message showed (hard rule 4); same types with buttons (ADR-013 table); same ceiling (F2 D1).

Out of scope, as F2 §1: a Teams channel or group chat, a bot that proposes actions, free text, a
customer's own bot, Teams meetings, Power Automate approvals, and sovereign clouds (GCC High,
`botframework.azure.us`).

## 2. Linking a chat identity to a user

As F2 §2, with these Teams facts:

1. **The identity** is `(tenant_id, aad_object_id)`: `channelData.tenant.id` and
   `from.aadObjectId`, both GUIDs (to check: both present on every personal-chat activity). They are
   body data, trusted only because §4 step 2 pins the channel to `msteams`; they are lookup keys.
   The external id is `<tenant_id>:<aad_object_id>`.
2. **The code** is read only from a `message` activity with `conversation.conversationType ==
"personal"`, with `text` and **no** `value`. A `channel` or `groupChat` conversation is refused
   and writes nothing, so a group can never become a destination. The code is matched on the whole
   trimmed text, after stripping HTML tags as a safeguard (personal chats send plain text); nothing
   else of the text is kept. F2's guessing limits apply to the `teams` external id and globally.
3. **The destination:** `chat_identities.destination` = `conversation.id` (a personal bot chat id
   starts with `a:`; group and channel ids are `19:…@thread.v2` / `@thread.tacv2`; to check), plus a
   stored `conversation_type` = `personal` and the `serviceUrl` in a Teams-only column (§6).
   `serviceUrl` is checked as §5 (exact host, `https`) and refused, **never stored**, when it does
   not pass: Levyrail sends its bot token there. Every later authenticated activity from the
   identity's personal conversation (a code or a press) updates the stored `serviceUrl` after the
   same check, as Microsoft advises; a replayed old activity can only write an allowlisted host.
4. **`destination_label`** is the sender's `from.name`, cleaned by `cleanText`, at most 64
   characters, **display only** so the person recognises their own account at confirmation (F2 §2
   step 4); it is never an identity (**D-t5**). The dashboard shows it with the object id and the
   tenant id.
5. **The tenant is on the org's allowlist.** A code links only when the org has a live **Teams
   installation** of that tenant: `teams_installations (org_id, tenant_id, added_by, created_at,
revoked_at)`, unique live `(org_id, tenant_id)`. Only an owner's session adds a tenant (validated
   as a GUID); the first link attempt from an unknown tenant shows the owner the tenant id in the
   dashboard, and nothing goes live before. Adding a tenant **proves no control of it**: it is the
   org's allowlist, not Microsoft consent; the person must still be in that tenant's Teams and send
   the code. One tenant may belong to more than one org (an agency and its client may share a
   Microsoft tenant); one `(tenant_id, aad_object_id)` still decides for one org only (F2 §2 step
   5). **Revoking an installation** revokes the live identities of that tenant in that org in the
   same transaction and edits their open prompts to "decide in the dashboard"; the sender and
   `resolve_chat_press` also check for a live installation before each send and press.
6. The bot sends no reply before the code names an org (F2 §2 step 2); the person confirms in the
   dashboard.

## 3. The approval message

`buildApprovalMessage` stays the single definition (ADR-013 §2.4). A new `renderTeams(m:
ApprovalMessage)` only lays out that object, as `renderSlack` and `renderTelegram`; `with_buttons`
and the ASCII rule come from it unchanged; `DeliveryProvider` in `packages/notify/src/delivery.ts`
gains `teams`.

- **The card:** an Adaptive Card (schema 1.5, supported for bot-sent cards in Teams; to check),
  attachment `contentType` `application/vnd.microsoft.card.adaptive`.
- **No markdown from agent data.** A `TextBlock` always renders Teams' markdown subset, links
  included, and has no switch to turn it off. So every value that comes from the action (the
  summary, every field of the table, the agent's name) is a `RichTextBlock` → `TextRun` with
  `fontType: "Monospace"`, which does not read markdown. `TextBlock` holds only Levyrail's fixed
  labels. If Teams links a bare URL inside a `TextRun` (to check), URLs are shown with the scheme
  broken, as ADR-013 §2.3 allows.
- **No preview, image or tap target:** no image, no `selectAction`; the activity's `text` and
  `summary` (the notification preview) are a fixed Levyrail string, never agent text. Safe Links may
  scan a URL when a person clicks it, but nothing makes Teams fetch the customer's target when the
  card is delivered (to check).
- **Buttons.** Approve and Reject are `Action.Submit` with `data` exactly
  `{ "p": "<approval_prompts.id>", "d": "approve" | "reject" }`: never the action id or the hash.
  "Open in dashboard" is the only `Action.OpenUrl`; its URL is the configured dashboard origin plus
  the action's path, with no agent data. A message without buttons (ADR-013 table) has only this one.
- **The press** arrives as a `message` activity whose `value` is the `data` object, with no `text`
  and `replyToId` = the card's activity id. `Action.Execute` (an `invoke` needing a synchronous
  answer) is not used.
- After the action ends, the card is replaced (`PUT {serviceUrl}/v3/conversations/{id}/activities/{activityId}`)
  by one without buttons that says how it ended (F2 §3; an edit is idempotent and may be retried).

## 4. The webhook: what the server checks, in this order

`POST /internal/chat/teams` answers `200` with no body within the bound of the Slack webhook's
reply rule, before any outbound call (outbound work goes through the outbox or the worker). The body
is capped at 64 KiB before parsing.

1. **The JWT.** `Authorization: Bearer <JWT>` from the Bot Framework:
   - `alg` RS256, the key's `kid` in the Bot Framework's key set. The key set comes from the OpenID
     metadata `LEVYRAIL_TEAMS_OPENID_URL` (default
     `https://login.botframework.com/v1/.well-known/openidconfiguration`), whose `jwks_uri` must be
     `https` on `login.botframework.com`; both fetched through `packages/bounded-http` with no
     redirect. Keys are cached and refreshed at most once per hour; an unknown `kid` triggers a
     refresh at most once per 5 minutes, so random `kid`s cannot drive outbound fetches.
   - `iss` is `https://api.botframework.com`; `aud` is a single string equal to
     `LEVYRAIL_TEAMS_APP_ID` (an array is refused); `exp`/`nbf` hold with 5 minutes of skew.
   - The `serviceurl` claim (lower case; to check) is present and equals the activity's
     `serviceUrl`.
   - Tokens of the Bot Framework Emulator and of skills (issuer `sts.windows.net` or
     `login.microsoftonline.com`, keys from Entra's set) are refused: only the Bot Framework issuer
     and its key set are accepted.

   Any failure, a missing header, or any other `alg` → `401`, no row, the body not logged.

2. **The channel is Teams.** The JWT proves only "the Bot Framework sent this for our app id"; on Web
   Chat or Direct Line, `from` and `channelData` are whatever the client sends. So:
   `channelId == "msteams"`; the signing key's `endorsements` include `msteams` (Microsoft's own
   validation step); `recipient.id == "28:" + LEVYRAIL_TEAMS_APP_ID`. Otherwise → `200`, nothing
   written or sent. The runbook deletes the Azure Bot's Web Chat and Direct Line channels.
3. **The kind of activity.** A `message` with `value` is a press, never read as a code; a `message`
   with `text` and no `value` is a code (§2); every other type (`conversationUpdate`,
   `installationUpdate`, `invoke`, `messageReaction`, …) → `200`, writes nothing. A press `value`
   must hold exactly `p` (a UUID) and `d` (`approve` or `reject`); anything else → `200`, writes
   nothing.
4. A replay changes nothing, as F2 §4 step 1 for Telegram: a prompt is used once and a code works
   once; no activity-id table.

Then F2 §4 steps 2–6, with `resolve_chat_press(prompt_id, 'teams', external_id)`, which also
requires `conversationType == "personal"`, `conversation.id` equal to the identity's stored
destination, `replyToId` equal to the prompt's `message_ref`, and a live installation of the tenant
in the prompt's org. The **Levyrail org** comes from `resolve_chat_press`, never from the body (hard
rule 2); the **Entra tenant id** is body data vouched for by step 2 and used only as a lookup key.

**How a press is answered.** Teams has no callback answer; a reply is a new outbound call carrying
Levyrail's token. So a press on a known prompt is answered by the idempotent card edit of §3 (which
shows the outcome, or the first outcome on a second press), and an unlinked or unresolvable press
gets **no outbound call at all**: an outsider must not be able to make Levyrail send token-bearing
calls. The person is sent to the dashboard by the card's "Open in dashboard" button.

## 5. Delivery

F2 §5 (`chat_deliveries`, record before the call, `classifyDelivery`, rule 5), with:

- **The `serviceUrl` check.** Parsed with the URL parser: `hostname` **exactly equal** to one entry
  of `LEVYRAIL_TEAMS_SERVICE_HOSTS` (no suffix or substring match: anyone can register
  `x.trafficmanager.net`), scheme `https`, no user info, the default port; the path is kept
  (`/amer/`, `/emea/`, `/<region>/<tenantId>/`). The stored value is checked again before every call
  (a row changed later must not get the token). Every call uses `packages/bounded-http` with **no
  redirect**: a `3xx` is not followed and carries no token on.
- **Send:** `POST {serviceUrl}/v3/conversations/{conversation.id}/activities` with a bot token.
- **The bot token:** client credentials of `LEVYRAIL_TEAMS_APP_ID` at the **fixed** host
  `https://login.microsoftonline.com/<LEVYRAIL_TEAMS_APP_TENANT_ID>/oauth2/v2.0/token`, scope
  `https://api.botframework.com/.default`; cached until 5 minutes before expiry; the token and the
  request body never logged.
- **`classifyDelivery` for Teams:**
  - `200`/`201` with an `id` → `sent` (the id is the `message_ref` an edit needs);
  - `429` (with `Retry-After`), no connection, or a failure to get a bot token → `retry` (nothing
    was sent);
  - `401` → Levyrail's own token is bad: drop it, `retry` within the bound, alert the operator; the
    identity is not marked;
  - `403` with `BotNotInConversationRoster`, `ConversationBlockedByUser` or `MessageWritesBlocked`,
    and `404` → `failed`, and the dashboard shows "Teams: the app was removed or blocked" on the
    identity (to check: the codes); `400`, `413` and any other `4xx` → `failed` without that text;
  - time-out, cut answer, `412`, `5xx` (including `502` and `504`), an answer that cannot be read →
    `unknown`, **not resent**. Microsoft calls 412/502/504 transient, but there is no idempotency key
    and no read-back without Graph, so rule 5 makes them `unknown`.
- A Teams outage never blocks propose, the dashboard decision, execution or a kill switch.

## 6. Secrets, installation, ADR, API and schema

- **One Levyrail Teams app** (as F2 D2): an Azure Bot registration and a Teams app package.
  Environment variables only (C2 adds them to `render.yaml`): `LEVYRAIL_TEAMS_APP_ID`,
  `LEVYRAIL_TEAMS_APP_TENANT_ID`, `LEVYRAIL_TEAMS_CLIENT_SECRET`, `LEVYRAIL_TEAMS_SERVICE_HOSTS`,
  `LEVYRAIL_TEAMS_OPENID_URL`. Never in the repo, a log or a message (hard rule 10). No per-org
  secret: unlike Slack there is no per-workspace token.
- **The app package** (`manifest.json`) is generated from the environment at build time; it asks
  only for the `personal` scope and the bot: no `team` or `groupChat` scope, no messaging extension,
  no Graph permission (to check: the manifest schema version).
- **The amendment (C3, C4 gate), before any code.** It covers:
  1. **ADR-013:** Teams is a third surface (§2.1 and "both providers" become "every provider"); §3
     of this file becomes ADR-013's rendering rule for Teams (`TextRun` monospace, fixed preview,
     the one `Action.OpenUrl`); **`isPrivateChat`** gains the Teams rule (the destination is `a:` +
     its allowed characters, to check, **and** the stored `conversation_type` is `personal`) and
     stays "the one check the sender uses"; ADR-013 test 7 gains the Teams cases. The table of types
     with buttons is unchanged.
  2. **F2 §4 and the receipt:** `data.channel` and `approval.channel` gain `teams`.
     `approval.channel` is an open string (F2 D3), so the receipt is unchanged.
  3. **API, api-spec §4.15** (status `planned` until implemented): `teams` joins the response enums
     `provider` (chat) and `channel` (notifications) — strict clients and the SDK parsers see a new
     value, so the SDKs accept unknown enum values or are updated in the same PR; new session routes
     `GET`/`POST`/`DELETE /v1/chat/teams/installations` (owner only); the webhook
     `POST /internal/chat/teams` stays outside the public OpenAPI and the SDKs (as F2 §7).
  4. **Alerts:** a Teams alert destination is the `conversation.id` of a **live identity of the
     org**, as Telegram, with a `DESTINATION` regex for `teams`; no channel or group target exists
     (§1).
- **Schema (C1, a `need-migration` issue with this exact list, rule 15):** `teams` in the provider
  and channel `CHECK`s (`approval_prompts_provider_known`, `chat_deliveries_channel_known`,
  `chat_link_codes`, `chat_identities`, `CHAT_PROVIDERS`, `NOTIFICATION_CHANNELS`); the
  prompt-creation predicate of migration 0077 (the Telegram and Slack destination shapes, ~line 158)
  gains the Teams rule of `isPrivateChat`, without which Teams gets no prompt; `chat_identities`
  gains `service_url text` and `conversation_type text`, for Teams only (null for the others); the
  new table `teams_installations` of §2 step 5 (RLS, same-org checks, two-tenant test).

## 7. Sandbox and policy

Not an action type: no sandbox rule and no policy row. A sandbox org may link Teams as it may link
Telegram (F2).

## 8. Founder decisions

- **D-t1: how the bot is registered.** Facts to confirm (to check): creation of new
  **multi-tenant** Azure Bot registrations ended on 31 July 2025 (existing ones keep working); a
  **single-tenant** bot can still be installed and used in other tenants' Teams ("single-tenant"
  decides where the bot gets its own token, not who may talk to it); the managed-identity type cannot
  run on Render. So the only option is single-tenant with a client secret or a certificate; the
  client secret expires (24 months at most), and the runbook has the rotation step and a reminder.
  Proposal: before any code, C3 proves on a **second live tenant** that a single-tenant bot can
  receive and send there; if it cannot, Teams moves after the debut and the coordinator is told at
  once.
- **D-t2: tenant allowlist by an owner (§2 step 5).** Proposal: yes; the dashboard shows which
  tenants an org trusts.
- **D-t3: Teams in the debut?** Proposal: yes if D-t1 and D-t6 allow it; the build reuses F2.
- **D-t4: cost.** Standard channels, Teams included, are free on the Azure Bot F0 and S1 tiers (to
  check); the Azure subscription needs a card. Đức creates it; Levyrail never sees the card.
- **D-t5: show `from.name` at confirmation (§2 step 4).** Proposal: yes, display only, so a code
  sent from a colleague's account in the same tenant can be told apart.
- **D-t6: distribution.** The Teams Store (a Partner Center account, publisher verification,
  Microsoft's validation, which takes weeks) or a zip that each customer's Teams admin uploads to
  their org catalog (many tenants block custom apps). Proposal: the zip for the debut, with the
  runbook text for the customer's admin; the Store after.
- **D-t7: ownership and data.** Which Entra directory and Azure subscription own the app and who
  else has access (proposal: Đức's own, nobody else); Microsoft as a new recipient of customer data
  (the approval message): the privacy and sub-processor text and F2 §6's "what is sent" screen gain
  Teams (owner C2, with C6 for the public page); the bot's name and icon.

## 9. Tests (written first)

F2 §8 for the provider `teams`; every stateful test uses two orgs and two Entra tenants (rule 16).
In addition:

1. **JWT** (`packages/notify`, pure): a good token passes; refused: a wrong `iss`; a wrong `aud`
   or an `aud` array; `alg` `none` or `HS256`; expired; `nbf` in the future; a key not in the set; a
   key of Entra's set (the emulator); a missing `serviceurl` claim or one that differs from the
   activity's. An unknown `kid` refreshes the key set at most once per 5 minutes.
2. **Channel:** `channelId` `webchat` or `directline`, a key without the `msteams` endorsement, and
   a wrong `recipient.id` each write and send nothing.
3. **Card:** no field outside the ADR-013 table; agent text only in a monospace `TextRun`, never in
   a `TextBlock`; a summary or field holding `[x](https://e)`, `**b**` or a bare URL comes out
   literal; no image, no `selectAction`; a fixed `text` and `summary`; exactly one `Action.OpenUrl`,
   on the dashboard origin with no agent data; `data` holds only `p` and `d`.
4. **Link:** a `channel` or `groupChat` conversation cannot link; a `serviceUrl` outside the
   allowlist is refused and not stored; a tenant that is not a live installation of the org cannot
   go live; only the code is kept from the text; the guessing limits hold for `teams`; a replayed
   code activity changes nothing.
5. **Press:** another `aad_object_id` in the same tenant; the same `aad_object_id` under another
   tenant id; a `conversation.id` other than the identity's; a `replyToId` other than the prompt's
   `message_ref`; a prompt built without buttons; a `value` with extra keys; a revoked installation;
   a replayed press — each decides nothing and sends nothing. An unlinked press makes no outbound
   call.
6. **`serviceUrl`:** `evil.trafficmanager.net`, `smba.trafficmanager.net.evil.com`,
   `https://smba.trafficmanager.net@evil.com/`, `:8443` and `http:` are refused; a stored
   `serviceUrl` changed to a host outside the allowlist sends nothing and no token leaves Levyrail;
   a `307` on send is not followed and carries no token.
7. **Sender:** each line of `classifyDelivery` in §5; a `401` drops the token and is `retry`; a
   time-out, `412`, `502` or `504` is `unknown` and is not resent; the edit after a decision uses
   `PUT` and is retried; the token never appears in a log.
8. **Tenants:** org A's installation does not let org B's prompt be pressed; one tenant in two orgs:
   a person linked to A cannot press B's prompt; B never reads A's installations.
9. **Manifest:** only the `personal` scope.
10. **Contract:** `teams` is accepted where the enums allow it; `/internal/chat/teams` is absent
    from the public document.

## 10. Runbook for Đức

`docs/runbook/teams.md` (C3), in Vietnamese, in the PR before code: the Azure account and its cost;
creating the Azure Bot (single-tenant, D-t1); the client secret (into Render, name only; its expiry
and rotation); the messaging endpoint; turning on the Teams channel and **deleting the Web Chat and
Direct Line channels** (§4 step 2); the app package; uploading it to a test tenant ("Upload a custom
app"); the second test tenant of D-t1; linking; a test approval; and how to remove it. Screens not
seen by the author are marked so.

## 11. Audit row

The "Wave 2 connectors" table of `docs/lev-001/test-matrix.md` already has a Teams row. Its "Test
evidence or interface" cell becomes: `docs/connectors/teams.md`; the `packages/notify` Teams tests
of §9; C1's press and sender tests. "Remaining coverage" and "Audit risk" stay as they are (who
edits the row: asked on #278).
