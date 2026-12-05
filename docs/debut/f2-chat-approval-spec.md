# Debut feature 2: approve over Telegram and Slack, and alerts outside the web screen

Status: **draft for C4 and the founder (open decisions in §9).** Owner: C3 (spec, contracts, docs,
the pure `packages/notify`); C1 (tables, worker sender, the decision path); C2 (the web screen that
links an account). No code before this spec is merged and the decisions of §9 are answered (hard
rule 8). Ticket id: C1 sets it.

## 1. What this is, and what it is not

A person of the org gets a message in Telegram or Slack when an action waits for approval, and
approves or rejects it with a button. The same channels carry the alerts of feature 4 (LEV-019:
anomaly alerts and kill switches), and e-mail (ADR-005's sender) carries them too.

- **A chat button is not a new way to approve. It is the same decision** (`POST
/v1/approvals/{action_id}/decision`, api-spec §3.4) made by a **person of the action's org**, bound
  to the **snapshot hash** that the message showed (hard rule 4). If the action changed, the answer
  is `snapshot_mismatch` and the person is sent to the dashboard. No chat user, bot or webhook
  can approve anything by itself.
- **Levyrail does not hold a chat session of the customer.** It sends to a destination the person
  chose and receives a button press that the provider signed.
- **An approval message is a convenience, never the only way:** a message that does not arrive
  leaves the action `PENDING` until `expires_at`, and the dashboard still decides it.
- Out of scope: a chat bot that proposes actions, free text, approving by replying "yes", e-mail
  approval links, a customer's own bot token.

## 2. Who can decide from a chat: linking an identity

A chat identity decides only after a person of the org **links** it to their Levyrail user:

1. In the dashboard (session, CSRF) the person asks to link Telegram or Slack:
   `POST /v1/chat/links` → `{ code, expires_at }`, a single-use code of 8 characters from a
   restricted alphabet, valid 10 minutes, stored as a hash (never plain), at most 5 open per user.
2. Telegram: the person sends `/start <code>` to the Levyrail bot. Slack: the person presses
   "Connect" in the Levyrail app's home tab and enters the code (or installs through OAuth, §8).
3. The provider's own signed update names the external id (`telegram_user_id` / Slack `team_id` +
   `user_id`); the server checks the code (hash, not expired, not used), writes
   `chat_identities (org_id, user_id, provider, external_id, destination, linked_at, revoked_at)`
   and burns the code. A destination is the private chat or the Slack DM of that person.
4. One live identity per `(provider, external_id)` across the whole system (a Telegram account
   cannot decide for two orgs); one per `(user, provider)`. A person revokes it in the dashboard;
   a user removed from the org loses every identity at once. The agent keys have no user, so they
   can neither link nor revoke.

A button press from an external id with no live identity is refused in the chat ("link your
account in the dashboard") and writes nothing.

## 3. The approval message

Sent when an action becomes `PENDING` (policy `REQUIRE_APPROVAL`), to the destination of **each
live identity of a user who holds `approvals:decide` in that org**, or to nobody if the org has
none (the dashboard shows it as before). It carries only what the dashboard shows an approver:
action type, the `summary` (api-spec §4.1), the target host, the estimate, the time it expires,
and the agent's name. **Never** the payload, a header, a token or a document body.

Buttons: Approve, Reject, Open in dashboard. The button carries an opaque id of an
`approval_prompts` row, not the action id or the hash (Telegram allows 64 bytes in callback data):

`approval_prompts (id, org_id, action_id, identity_id, snapshot_hash, provider, message_ref,
expires_at, used_at, outcome)`.

The prompt row stores the **hash the message showed**. A press makes the decision with that hash,
never a newer one. After any outcome the message is edited to say who decided, what, and when, and
the buttons go.

## 4. The press: what the server checks, in this order

1. **The provider's signature**: Telegram's `X-Telegram-Bot-Api-Secret-Token` (constant-time
   compare); Slack's `X-Slack-Signature` over `v0:<timestamp>:<raw body>` with the signing secret,
   and a timestamp within 5 minutes. A bad one is `401` with no further work, no row, no log of
   the body.
2. The prompt exists, is not expired, and belongs to the identity of **this** external id (a press
   by someone else in a shared channel is refused and written to the audit event as such).
3. The identity is live and its user is still of the org and still holds `approvals:decide`
   (read now, not at link time).
4. The decision is made as that user, through the decision function the dashboard uses, with the
   prompt's `snapshot_hash`. Results: approved/rejected; `snapshot_mismatch`, `not_pending`,
   `action_expired` end the prompt with that outcome and an edited message. Nothing is retried.
5. The prompt is marked `used_at` in the same transaction as the decision (rule 3). A second press
   of the same button, or a replayed webhook, finds `used_at` and answers the first result; it
   decides nothing twice (the decision is idempotent by its natural key too).

The tenant comes from the prompt row and the identity, never from the body of the webhook (rule 2).
The decision's event records the channel as its source (`telegram` / `slack`), next to the
approver's `user_id`.

## 5. Delivery, and the alerts of feature 4

Messages go through the existing outbox: the row is written in the **same transaction** as the
state change that causes it (an action becoming `PENDING`; an `anomaly_alerts` row), and the
worker sends it.

- The attempt is recorded **before** the call. A provider answer of success marks it `sent`; an
  answer of failure that proves nothing was sent (`4xx` before processing, a connection refused)
  may be retried with a back-off, up to 5 times in the offer's lifetime. A **timeout or a cut
  answer is `unknown` and is not resent** (rule 5: a sent message cannot be recalled and a second
  one can approve nothing different, but the rule is kept simple); the dashboard shows
  "delivery unknown" and the person can still decide there.
- One delivery row per `(event, destination)` (unique), so a worker restart cannot send two.
- Alerts (`anomaly_alerts`) go to each destination the org chose in `notification_settings`
  (`channel`, `events: approval_pending | anomaly_alert | kill_switch_on`, `enabled`), written by a
  person of the org only (a user, not an agent key). They carry the rule, the figures the alert
  holds and a link, never a payload. E-mail uses the ADR-005 sender; a destination address is
  verified once (a link to the address) before it receives anything.
- A chat or e-mail provider being down never blocks propose, approval in the dashboard,
  execution, or the kill switch.

## 6. Secrets and the data a third party sees

- One Levyrail bot for Telegram and one Levyrail app for Slack (§9, D2). Their tokens and the
  Slack signing secret are **environment variables** (`LEVYRAIL_TELEGRAM_BOT_TOKEN`,
  `LEVYRAIL_TELEGRAM_WEBHOOK_SECRET`, `LEVYRAIL_SLACK_SIGNING_SECRET`, `LEVYRAIL_SLACK_BOT_TOKEN`),
  never in the repo, never in a log, never in a message. (rule 10; the customer gives Levyrail no
  chat secret at all in this design.)
- The provider sees the message text above: the `summary` of an action is already written for an
  approver, but it is the customer's text. The first link of a destination shows what is sent and
  asks for consent; the org can turn chat delivery off, and then nothing is sent.
- A chat message is not the receipt. The receipt is unchanged by this feature, except an additive
  optional field (D3).

## 7. The API (contracts and OpenAPI, C3)

All human/session, agent keys `403 wrong_principal_kind`. New operations (status `planned` until
implemented):

| Operation                                              | Does                                                                                                                                                 |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/chat/links`                                  | start a link, returns the code (§2)                                                                                                                  |
| `GET /v1/chat/identities`                              | the caller's linked identities                                                                                                                       |
| `DELETE /v1/chat/identities/{id}`                      | revoke one                                                                                                                                           |
| `GET`/`PUT /v1/notifications/settings`                 | the org's destinations and events (§5)                                                                                                               |
| `POST /internal/chat/telegram`, `/internal/chat/slack` | the provider's webhook: **not** in the public OpenAPI or the SDKs (like `/internal/e2e/outbox`, ADR-005); signed by the provider, no credential (§4) |

## 8. Tests (written first; real PostgreSQL where there is state; tenants A and B)

1. `packages/notify`, pure and over fakes of Telegram and Slack servers (the `wordpress-fake`
   pattern): the message builders never include a payload, header or token; the Telegram secret
   header and the Slack signature accept the good and refuse a bad one, a wrong timestamp, a
   replay older than 5 minutes, a body altered by one byte; callback data stays under 64 bytes.
2. Link: the code works once, not after 10 minutes, not for another user, not twice; one external
   id cannot link two orgs; a removed user's identities are dead; an agent key cannot link.
3. Press: approves with the hash the message showed; an action changed after the message is
   `snapshot_mismatch` and approved nothing; another person's press, an unlinked press, a user
   who lost `approvals:decide`, a press after expiry, after cancellation, and a second press of
   the same button, each end without an approval or without a second one.
4. Tenant: B's identity cannot press A's prompt; B never reads A's identities or settings.
5. Delivery: a message row exists exactly when the action became `PENDING`; a worker killed
   between the call and the mark does not send a second message; a timeout is `unknown` and is
   not resent; a down provider does not change `propose` or the dashboard decision.
6. Alerts: one `anomaly_alerts` row, one message per enabled destination, none for a disabled
   event; the text carries the figures and no payload.
7. SDK/contract: the mock serves the link and settings routes (`audience: dashboard`, so the SDKs
   need no method); the webhooks are under `/internal/` and absent from the document. If
   `tests/contract/routes.test.ts` turns out to require every route to be documented, an
   `x-levyrail-audience` value for a provider webhook is a contract change to agree with C4 first.

## 9. Decisions to take

- **D1. A ceiling for approval by chat.** Proposed: an org setting `chat_approval_max_micros`
  (default `null` = no ceiling): above it, the message has only "Open in dashboard". A founder
  answer is needed for the default (a low default makes the feature safe and less useful).
- **D2. One Levyrail bot and app, or a customer's own bot token.** Proposed: **one** Levyrail
  bot (Telegram: BotFather, free, can be real before the debut) and one Levyrail Slack app
  (OAuth per workspace; on a mock until a developer app exists, as D5 of feature 1). A customer's
  own token means holding a chat secret per org and is not proposed.
- **D3. The receipt says it was approved from a chat.** Proposed: an additive optional
  `approval.channel` (`dashboard` | `telegram` | `slack`, an open string a client may ignore),
  after C4's review of the api-spec change; without it the audit trail names the channel only in
  the events.
- **D4. Who writes what.** Proposed: C3: contracts, OpenAPI, api-spec, `packages/notify` (pure,
  with fakes), docs and examples. C1: migration (identities, prompts, deliveries, settings), the
  worker sender and the decision path of §4 (the approvals function is C1's). C2: the linking
  and settings screens. The webhook routes are C1's (they decide), C3 gives them the verifiers.
  Order: this spec → C3's `packages/notify` and contracts (no DB) → C1's tables and sender → C2's
  screen. Telegram first.
- **D5. Delivery of alerts by e-mail** uses the ADR-005 sender and needs an address check; it
  ships after Telegram and Slack, not before.
