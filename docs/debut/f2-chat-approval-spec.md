# Debut feature 2: approve over Telegram and Slack, and alerts outside the web screen

Status: **draft for C4 and the founder (open decisions in §10).** Owner: C3 (spec, contracts,
docs, the pure `packages/notify`); C1 (tables, worker sender, the decision path); C2 (the web
screen that links an account). No code before this spec is merged, the decisions of §10 are
answered and the ADR of §1 is agreed (hard rule 8). The ticket id is C1's to set.

## 1. What this is, and what it is not

A person of the org gets a message in Telegram or Slack when an action waits for approval, and
approves or rejects it with a button. The same channels carry the alerts of feature 4 (LEV-019).

- **A chat button is not a new way to approve. It is the same decision** (`POST
/v1/approvals/{action_id}/decision`, api-spec §3.4) made by a **person of the action's org**,
  bound to the **snapshot hash** that the message showed (hard rule 4). No chat user, bot or
  webhook approves anything by itself.
- **What "the approver was shown" means (api-spec §3.4, hard rule 4).** The summary of an action
  is the agent's own text and proves nothing, so a message may carry buttons **only for a type
  whose decisive fields it shows in full** (§3, the table). For any other type, and whenever a
  field is missing or too long to show, the message has only "Open in dashboard". This sharpens
  what "shown" means for the chat surface, so an **ADR (C4 reviews) precedes code**; the table is
  part of it, and adding a type to it is an ADR amendment.
- **Levyrail does not hold a chat session of the customer.** It sends to a destination a person
  chose and receives a button press that the provider vouches for.
- **A message is a convenience, never the only way:** one that does not arrive leaves the action
  `PENDING` until `expires_at`, and the dashboard still decides it.
- Out of scope: a bot that proposes actions, free text, approving by replying "yes", e-mail
  approval links, a customer's own bot token, approvals in a shared channel.

## 2. Linking a chat identity to a user

Only a linked identity can press. **Only a session (a person at the dashboard, with CSRF) can link
or revoke; a human key cannot** (`403 session_required`, as api-spec §6.4): a leaked key must not
bind an attacker's chat account.

1. `POST /v1/chat/links {provider}` → `{ code, expires_at }`. The code is 10 characters from a
   32-letter alphabet (about 2^50), single use, valid 10 minutes, **stored as an HMAC** under a
   server key (never plain), at most 3 open per user.
2. Telegram: the person sends `/start <code>` to the Levyrail bot **in a private chat**
   (`chat.type == "private"` and `chat.id == from.id`; anything else is refused and writes nothing,
   so a group can never become a destination). Slack (founder 10/12, #278 7579940325): the
   person sends the code as a direct message to the Levyrail app. Only a `message` event with
   `channel_type: "im"`, a `D…` channel, no `subtype` and no `bot_id` is read; the workspace is the
   signed envelope's `team_id`, the person `event.user`, and the direct message `event.channel` is
   the destination. Nothing but the code comes from the text. The code links only when its org has
   a live installation of that workspace (§6). The bot sends no reply: no token is read before the
   code names the org, and the person confirms in the dashboard anyway (step 4).
3. Guessing is limited: at most 5 wrong codes per external id per hour and 200 per hour for the
   whole system, then the bot answers nothing. The provider's identity (`telegram_user_id`, or
   Slack `team_id` + `user_id`) comes from the provider's update, never from the message text.
4. A valid code creates a **pending** identity
   `chat_identities (org_id, user_id, provider, external_id, destination, state, linked_at,
revoked_at)` and shows the handle in the dashboard; the person **confirms it there** (session)
   and only then does it go `live`. The user also gets an e-mail "a Telegram account was linked".
   The code is burnt at step 4, not before.
5. One live identity per `(provider, external_id)` in the whole system (one chat account decides
   for one org only) and one per `(user, provider)`. A person revokes it in the dashboard. An
   identity is also dead when its user row is deleted or the org is deleted. Agent keys have no
   user and can neither link nor revoke.

Proposed, needs maintainer approval: the hourly count of wrong codes over all accounts (step 3) is
kept per provider, at most 20,000 for each instead of 200 for all together, and `/unlink` in the
private Telegram chat revokes every pending or live identity of the sending account (step 5), always
answered in the same words.

A press from an external id with no live identity is answered in the chat ("link your account in
the dashboard") and writes nothing (§4 step 2 on the audit).

## 3. The approval message, and the types that get buttons

Sent when an action becomes `PENDING`, **only** as a private message to the destination of each
**live identity of a user of that org** (§2); an org with none gets nothing and the dashboard shows
it as before. It is never posted to a channel and a shared-channel destination is refused when it
is chosen. Every message carries: the action type, the agent's name, the estimate (formatted with
`packages/money`, with its currency), the time it expires, the decisive fields of the table
below, and the agent's `summary` **marked "the agent's own words"**; on a message with buttons also the line
"Chat limit: checks the declared estimate only" (founder, D1). **Never** a payload field
outside the table, a token, a header or a document body.

| Type                                                                             | Decisive fields shown in full                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Buttons                 |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `http.request`                                                                   | `method`, the whole `url` (it has no query, §4.11), whether `body_sha256` is bound (first 8 hex); the declared `http_check`, if any: its URL, status, `body_contains` and `body_sha256` whole, and the line "This check cannot verify the action: …" when it is not on the action's host or compares no content (ADR-006 A1 §7.2 item 4); a check that cannot be shown whole, or that makes the message longer than a chat holds (2400 characters of the two URLs and the text), gives no buttons | yes                     |
| `stripe.refund`                                                                  | `payment_intent` or `charge`, `amount` with currency, `reason`, `account` if given                                                                                                                                                                                                                                                                                                                                                                                                                | yes                     |
| `shopify.refund_order`                                                           | `shop`, `order_id`, `amount` with currency, `account` if given (the free-text `reason` is not shown)                                                                                                                                                                                                                                                                                                                                                                                              | yes                     |
| `notion.update_page`, `slack.post_message`, `gmail.send_message`, any other type | (not shown: they carry the customer's text or personal data)                                                                                                                                                                                                                                                                                                                                                                                                                                      | no, "Open in dashboard" |

A host that is private (api-spec §6.6) is shown to the person who owns the org, in a private
message; it is the same data the dashboard shows that person. A URL is shown as code and **link
previews are off** (`unfurl_links` and `unfurl_media` false on Slack; Telegram
`link_preview_options.is_disabled`): a preview would make the provider send a GET to the
customer's own target.

Buttons: Approve, Reject, Open in dashboard. The button carries the opaque id of an
`approval_prompts` row (Telegram callback data is limited to 64 bytes), never the action id or the
hash: `approval_prompts (id, org_id, action_id, identity_id, snapshot_hash, provider,
message_ref, expires_at, used_at, outcome)`. The row is written **in the same transaction** that
made the action `PENDING`, with the hash of that snapshot; a press decides with that stored hash,
never a newer one.

When the action ends in any way (a decision here or in the dashboard, cancel, expiry,
invalidation), **every open prompt of that action is edited** to say how it ended and the buttons
go. An edit is idempotent and may be retried (unlike a send, §5); a prompt whose edit failed still
answers a press with the real state.

## 4. The press: what the server checks, in this order

1. **The provider's vouching.** Telegram: the `X-Telegram-Bot-Api-Secret-Token` header, compared in
   constant time (it is a shared secret in a header, not a signature: there is no timestamp, so
   a replayed update changes nothing because every operation it can carry is idempotent by state: a
   prompt is used once (§4.5), a link code works once (§2); so there is **no `update_id` table**,
   agreed with C1 on #806). Slack: `X-Slack-Signature` over
   `v0:<timestamp>:<raw body>` with the signing secret, timestamp within 5 minutes. A bad one is
   `401`, no row, the body not logged.
2. **Whose prompt it is.** A `SECURITY DEFINER` function `resolve_chat_press(prompt_id, provider,
external_id)` (no credential exists yet, so the runtime role has no cross-org read) returns
   `{org_id, user_id, action_id}` only if the prompt belongs to the identity of **this** external
   id (and, for Slack, this `team_id`); otherwise it returns nothing and the press is refused with
   no information about the prompt. The refusal of a press by someone else in a shared channel is
   counted (not stored per press, to bound rows an outsider can cause: one counter row per
   `(org, hour)`).
3. **The user.** From here on the work runs under `withOrg(org_id)`. The identity is `live`; its
   user row still exists in that org; the **account is not locked** (api-spec §6.1: a locked
   account answers every key and session `account_locked`, and a chat press is no exception);
   the **org's chat delivery is on**. (Users hold no scopes: every session of a person of the org
   may decide, §6.1, so there is no separate "holds approvals:decide" test.)
4. **The ceiling** of D1, read **now** from the org setting and compared with the estimate of the
   prompt's snapshot (same currency; a different currency is refused as above the ceiling). A
   ceiling lowered after the message was sent applies to its buttons. The ceiling bounds the
   _estimate_, which the agent declares, so it is a convenience limit and not a control on the
   amount of money moved; the dashboard says so beside the setting.
5. **The decision**, as that user, by the function the dashboard uses, with the prompt's stored
   hash, in **one transaction that first locks the prompt row** (`SELECT … FOR UPDATE`) and marks
   it `used_at`. A second press, a double tap, a provider's retry (Slack retries after 3 s) and a
   press of the other button all find it used and answer the first outcome; they decide nothing.
6. **Results.** approved, rejected, or one of `not_pending`, `snapshot_mismatch`,
   `action_expired`, `account_locked`. **A change of the action's content invalidates it (hard
   rule 4), so the usual answer for a changed action is `not_pending` (it is `INVALIDATED`);
   `snapshot_mismatch` is the answer only if the action is still pending with another hash. Both
   end the prompt, approve nothing, and send the person to the dashboard.** Nothing is retried.

The tenant comes from `resolve_chat_press`, never from the webhook's body (rule 2). The decision's
event keeps `source: "approval"` and adds `data.channel` (`telegram` | `slack`) next to the
approver's `user_id`; a reader that ignores `data` is unaffected. Refused presses leave no
`action_events` row (those hold state changes only).

## 5. Delivery, and the alerts of feature 4

The existing `outbox_events`/`outbox_deliveries` carry **webhook endpoints** (a NOT NULL
`endpoint_id`, no `unknown` status, no customer text), so they do not fit. C1 adds its own tables
(names and statuses are C1's to propose): a `chat_deliveries` row per `(source event,
destination)` (unique), with the statuses `pending`, `sent`, `retry`, `failed`, `unknown`, written
**in the same transaction** as what causes it (the action becoming `PENDING`; an `anomaly_alerts`
row, which **amends `record_anomaly` of the agreed feature-4 spec: C1 agrees**). The worker sends.

- **What an attempt proves is a pure function**, `classifyDelivery` in `packages/notify` (agreed
  with C1): the worker records the attempt, makes the call and hands over the HTTP answer or the
  network failure (`connect`: no connection was made; `after_connect`: anything later); it returns
  `sent` (with the `message_id` or `ts` an edit needs), `retry` (429, never connected), `unknown`
  (timeout, cut answer, 5xx, an answer that cannot be read; Slack's `internal_error` family) or
  `failed` (the provider refused: a bad chat, a revoked token). The rule below is tested without a
  database.
- **Record the attempt before the call.** Success → `sent`. An answer that proves nothing was
  sent (a refusal before processing, a connection refused) → `retry` with back-off, 5 times at
  most and never past the prompt's `expires_at`. A worker that is told to stop hands back the
  deliveries it has claimed and not tried the same way (one of the 5 is then spent). A **timeout or a cut answer is `unknown` and is
  not resent** (rule 5); the dashboard shows "delivery unknown" and the person can still decide
  there. Editing a message (§3) is not a send: it is idempotent and retried.
- Alerts have no offer to expire: they are retried 5 times within an hour, then `failed`.
- A chat or e-mail provider being down never blocks propose, approval in the dashboard,
  execution, or a kill switch.
- **Alert destinations** are `notification_settings` rows `(org_id, channel, destination, events,
enabled)`; `events` are `approval_pending`, `anomaly_alert`, `kill_switch_on` (any switch that
  turns on, by a person or the system). `approval_pending` goes to linked identities' private chats
  only (§3), never to a destination row. Written by a **session** of a person of the org with the
  `kill_switch:write` scope of feature 4, never by an agent key. An alert carries the rule, the
  figures (formatted by `packages/money`) and a link, never a payload.
- **E-mail** uses the ADR-005 sender, after the address is verified once by a link sent to it
  (`POST /v1/notifications/email-checks`; the link carries a single-use token in its fragment and
  opens a page whose button sends `POST /v1/notifications/email-checks/confirm { token }`: opening
  the link verifies nothing, C4 7500446683; limits in api-spec §4.15).

## 6. Secrets, installations and what a third party sees

- **One Levyrail bot (Telegram) and one Levyrail app (Slack)** (D2). Telegram's bot token and
  webhook secret and Slack's signing secret are **environment variables**
  (`LEVYRAIL_TELEGRAM_BOT_TOKEN`, `LEVYRAIL_TELEGRAM_WEBHOOK_SECRET`, `LEVYRAIL_SLACK_SIGNING_SECRET`),
  never in the repo, a log or a message (rule 10).
- **Slack is installed per workspace** (OAuth), which gives a **bot token per workspace, held per
  org** as a `credential_ref` row `slack_installations (org_id, team_id, credential_ref,
installed_by, revoked_at)` and sealed like the connector secrets of feature 1 (D3 there). A
  Slack destination or identity is valid only inside **that org's own installation** (its
  `team_id`); a channel or user id of any other workspace is refused when it is chosen and again
  when it is used. The Telegram destination is only a chat a person linked in §2.
- The provider reads the message: it is customer data. **The org turns chat delivery on** in the
  dashboard after a screen that shows exactly what is sent (§3); it is **off by default** and the
  org can turn it off at any time, and then nothing is sent. The link e-mail of §2 goes to the user
  who linked.
- A chat message is not the receipt. The receipt is unchanged by this feature except D3.

## 7. The API (contracts and OpenAPI, C3)

All are **session** (`audience: dashboard`); an agent key is `403 wrong_principal_kind` and a human
key is `403 session_required`. Status `planned` until implemented.

| Operation                                               | Does                                                                                                                        |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/chat/links`                                   | start a link, returns the code (§2)                                                                                         |
| `POST /v1/chat/identities/{id}/confirm`                 | make a pending identity live (§2.4)                                                                                         |
| `GET /v1/chat/identities`                               | the caller's identities                                                                                                     |
| `DELETE /v1/chat/identities/{id}`                       | revoke one                                                                                                                  |
| `GET`/`PUT /v1/notifications/settings`                  | destinations, events, chat on/off, the D1 ceiling                                                                           |
| `POST /v1/notifications/email-checks`, `POST …/confirm` | verify an address (§5)                                                                                                      |
| `POST /internal/chat/telegram`, `/internal/chat/slack`  | the provider's webhook: **not** in the public OpenAPI or the SDKs (like `/internal/e2e/outbox`, ADR-005); no credential, §4 |

## 8. Tests (written first; real PostgreSQL where there is state; tenants A and B)

1. `packages/notify`, pure, over fakes of the Telegram and Slack servers: a message never includes
   a field outside the table, a token or a header; the buttons are absent for a type outside the
   table and for a field too long to show; the Telegram header and the Slack signature accept the
   good and refuse a bad one, a wrong or old timestamp (5 minutes), a body altered by one byte, a
   replayed update (it changes nothing the second time); callback data stays under 64 bytes; link previews are off in every
   message built; money is formatted by `packages/money`.
2. Link: the code works once, not after 10 minutes, not for another user, not twice; a code is
   never stored plain; a human key cannot link; a group chat cannot link; wrong guesses are
   throttled per external id and globally; the identity is not live until confirmed in the
   dashboard; one external id cannot link two orgs; a deleted user's identities are dead; a Slack
   `team_id` that is not the org's installation is refused.
3. Press: approves with the hash the message showed; an action changed after the message is
   `not_pending` (it is invalidated) and approved nothing; another person's press, an unlinked
   press, a deleted user, a **locked account**, a press after expiry or cancel, a **ceiling lowered
   after the send**, and a second press of the same or of the other button each end without an
   approval or without a second one; **two concurrent presses give exactly one decision**; a
   decision in the dashboard edits every open prompt of the action.
4. Tenant: B's identity cannot press A's prompt; B never reads A's identities, prompts or settings;
   `resolve_chat_press` gives B's role no cross-org read; a Slack destination in another
   workspace is refused.
5. Delivery: a message row exists exactly when the action became `PENDING` (and none if the
   transaction rolled back); a worker killed between the call and the mark does not send a second
   message; a timeout is `unknown` and is not resent; a down provider does not change `propose`
   or the dashboard decision; chat delivery off sends nothing.
6. Alerts: one `anomaly_alerts` row, one message per enabled destination, none for a disabled
   event; the text carries the figures and no payload; `approval_pending` never goes to a
   destination row.
7. Contract and SDK: the mock serves the session routes (`audience: dashboard`, so the SDKs need
   no method); the webhooks are under `/internal/` and absent from the document. If
   `tests/contract/routes.test.ts` requires every route to be documented, an
   `x-levyrail-audience` value for a provider webhook is a contract change to agree with C4 first.

## 9. Delivery, in order

This spec and the ADR of §1 → C3: `packages/notify` (pure, with the fakes, no database) and the
contracts and OpenAPI of §7 → C1: the tables, `resolve_chat_press`, the decision path of §4 and
the worker sender → C2: the linking and settings screens. Telegram first; Slack on a mock until a
developer app exists (D5 of feature 1); e-mail last.

## 10. Decisions (taken by the founder on 6/12, "ok hết", #278 7447715295)

- **D1.** No default ceiling; an org sets `chat_approval_max_micros` (default `null`). The message
  says the limit checks the declared estimate only.
- **D2.** One Levyrail Telegram bot and one Levyrail Slack app (a customer's own bot token is not
  offered).
- **D3.** The receipt carries an additive optional `approval.channel` (`dashboard` | `telegram` |
  `slack`, an open string a client may ignore). C3 adds it to the contract and OpenAPI; C1 fills it
  when the decision function is written.
- **D4.** Who writes what: §9.
- **D5.** Buttons only for `http.request`, `stripe.refund`, `shopify.refund_order`; every other type
  is decided in the dashboard until an ADR says otherwise.
