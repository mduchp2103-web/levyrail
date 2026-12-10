# Approve from Slack

> **Status: partly implemented, not live.** On `main` today:
>
> - The webhook `POST /internal/chat/slack` checks Slack's signature, answers Slack's
>   `url_verification` challenge, and decides an **Approve** or **Reject** press through the same
>   path as Telegram. It exists only when `LEVYRAIL_SLACK_SIGNING_SECRET` and
>   `LEVYRAIL_CHAT_CODE_KEY` are set.
> - The database part: the installation tables and their sealed bot token (migrations 0087 and
>   0091), and Slack in `redeem_chat_link_code` and `resolve_chat_press` (0088).
> - The install routes of api-spec §4.15 (`implemented`): an org can install the Levyrail Slack app
>   in one workspace, on a server that has sign-in, the connector key and the Slack app's pair
>   (see [Installing the app in a workspace](#installing-the-app-in-a-workspace)).
>
> Coming: linking a Slack account from Slack, sending the approval message to Slack, and the
> dashboard's Slack screens (an install button included). Until linking ships, every press is
> answered "This button cannot be used by you." The design is [docs/debut/f2-chat-approval-spec.md](../debut/f2-chat-approval-spec.md)
> (F2).

A person who approves agent actions will be able to do it from Slack instead of the dashboard.
Levyrail will send the person a message with the action and two buttons, **Approve** and
**Reject**. A press will go through the same checks as an approval in the dashboard (F2 §4).

Only `http.request`, `stripe.refund` and `shopify.refund_order` get Approve and Reject (F2 §3, D5);
every other type, WordPress included, gets only **Open in dashboard**. For those three types, a
decisive field that cannot be shown in full also removes the buttons.

## What the person sees

- **The approval message.** A title, the action's fields, and, if the agent wrote a summary, a
  section marked _"The agent's own words"_. The agent's name and summary are cleaned of control
  characters and cut to 80 and 300 characters. Everything the agent wrote is escaped (`&`, `<`, `>`) and
  put in a code span, so it cannot mention `@channel`, a user or a link, and is not formatted. Link
  previews are off. A message with buttons also carries the line "Chat limit: checks the declared
  estimate only" (D1).
- **Buttons.** `Approve` (action id `lr_approve`) and `Reject` (`lr_reject`); each carries only the
  opaque prompt id as its value. `Open in dashboard` is always there while the action is open. When
  a message has no Approve or Reject buttons, it says "This action must be read in the dashboard: no buttons here."
- **After a press** (implemented). Only the presser sees the answer (an ephemeral message); the prompt itself is
  not replaced. The answers are a closed list, for example "Approved.", "Already decided: nothing
  more was done." or "The action changed: nothing was approved. Open the dashboard."
- **When the action ends** (coming). The buttons go and one line says why, for example "Expired: nothing was
  approved." or "Decided in the dashboard."

## How a request from Slack is checked

`POST /internal/chat/slack` checks every request before its body is read:

1. `X-Slack-Signature` must be `v0=` followed by 64 lower-case hex digits: the HMAC-SHA256, with the app's
   signing secret, of `v0:<timestamp>:<raw body>`. The raw body is the bytes as received, never a
   re-serialised object.
2. The request's timestamp (Unix seconds, digits only) must be within 300 seconds (five
   minutes) of the server's clock, either side.
3. The two signatures are compared in constant time (both are hashed to equal-length digests, then
   compared with `timingSafeEqual`), so neither length nor content leaks by timing.
4. An empty signing secret, or a missing timestamp or signature, fails the check.

The secret is `LEVYRAIL_SLACK_SIGNING_SECRET` (F2 §6): 32 to 256 letters and digits, different
from the other keys, and it needs `LEVYRAIL_CHAT_CODE_KEY`. Without it the route does not exist.
A body over 64 KiB or a bad signature answers `401`, and nothing is read or written. After the
check, the route answers Slack's `url_verification` challenge. A request Slack retries
(`X-Slack-Retry-Num`) is acknowledged and not read again.

## Which identity is trusted

Identity comes only from Slack's own fields in the signed payload, never from text a person typed.
Every parser (button press, Connect press, code submission) reads it the same way:

- `team.id`: the workspace, `T` and 2 to 20 upper-case letters or digits;
- `user.id`: the person, `U` or `W` and 2 to 20 upper-case letters or digits;
- `user.team_id` (the person's home workspace) must equal `team.id`.

So a Slack Connect guest, an Enterprise Grid user homed in another workspace, and an org-wide Grid
install (`team: null`) are refused: an installation is per workspace (F2 §6). The body must be a
form with exactly one field, `payload`, holding a JSON object. A button press must be
`type: "block_actions"` with exactly one action, one of our two action ids, and a well-formed
prompt id. Anything else answers `null`, and the route acknowledges it and does nothing.

`response_url` is used only if it is on `https://hooks.slack.com/actions/`. The route posts the
answer there once, after its `200`, with redirects refused, a 2.5-second limit and no retry.

## Installing the app in a workspace

**Implemented** (api-spec §4.15), not yet offered in the dashboard. An org installs the Levyrail
Slack app once, for one workspace (OAuth v2). The bot asks only for `chat:write`, `im:write` and
`im:history`, and no user scope; an answer granting anything else is refused. The bot token is
sealed with the connector key and stored per org; it is never logged or returned. A press or a
link code counts only from the org's own live installation.

The four routes are `POST /v1/chat/slack/install` (session, CSRF; answers Slack's `authorize_url`),
its callback `GET /v1/chat/slack/install/callback`, and `GET` and `DELETE`
`/v1/chat/slack/installation` (session, CSRF). They exist only on a server that has all of:

- sign-in configured (its dashboard origin, `LEVYRAIL_APP_ORIGIN`);
- the connector key, `LEVYRAIL_CONNECTOR_SECRET_KEY`;
- the Slack app's pair, `LEVYRAIL_SLACK_CLIENT_ID` and `LEVYRAIL_SLACK_CLIENT_SECRET`: both or
  neither (half a pair, a value that is not 8 to 512 printable characters without spaces, or the
  secret equal to the id stops the start-up).

With the pair set but sign-in off or no connector key, the routes are absent (`404`) and the
start-up prints one line saying which (`slack install off: …`), never a value.

The Slack app's redirect URL must be `<LEVYRAIL_APP_ORIGIN>/v1/chat/slack/install/callback`: the
server builds it from that origin, never from the request. The dashboard serves `/v1/*` from the
API on the same origin (ADR-002), so this is also the API's address of the callback. The callback
ends on the dashboard's `/settings/notifications`, with `?slack=installed` or `?error=<code>`
(`oauth_failed`, `provider_unavailable`, `slack_already_installed`, `slack_team_taken` or
`account_locked`). A second install of an org with a live installation is
`409 slack_already_installed`; a workspace installed by another org is `slack_team_taken`.
`DELETE` revokes the org's installation and its Slack identities of that workspace; removing the
app from the workspace stays the workspace admin's act.

## Linking a Slack account

**Coming.** `POST /v1/chat/links` accepts `slack` today, but the webhook does not handle the Slack
side of linking yet, so a Slack code cannot be redeemed. The steps below are the design (F2 §2)
and can still change.

A press counts only from a linked Slack account. Linking goes like this:

1. The person makes a link code (route `POST /v1/chat/links` with `provider: "slack"`, api-spec
   §4.15). The route accepts Slack today; the dashboard's Notifications screen makes only Telegram
   codes so far, and its Slack button is planned. A code works once, for 10 minutes.
2. In Slack, the Levyrail app's **Home tab** explains what the app does and shows one **Connect**
   button (action id `lr_connect`). It shows no data of the org.
3. Connect opens a modal, **Link to Levyrail**, with one input "Code from the dashboard" (at most
   64 characters).
4. On submit, Levyrail will answer within Slack's 3 seconds with one of:
   - **pending**: the modal changes to "This Slack account is linked. Confirm it in the Levyrail
     dashboard (Settings, Notifications) before it can approve anything.";
   - **invalid**: an error under the input, "This code is not valid. A code works once, for 10
     minutes: make a new one in the Levyrail dashboard.";
   - **throttled**: the modal closes and says nothing.
5. The person confirms the new identity in the dashboard; only then can it approve.

The typed code is trimmed and length-checked in the parser; normalising it and checking its HMAC is
the route's job (planned).

## Coming

- Linking from Slack: reading the person's code in the webhook, and the Home tab and modal
  (`views.publish`, `views.open`; only their rendering exists, in `packages/notify`).
- Sending the approval message to Slack, and removing its buttons when the action ends. The worker
  sends Telegram only today.
- The dashboard's Slack parts: an install button, a Slack link-code button, Slack identities
  labelled Slack (not Telegram) in "Your chat accounts", and Slack channels in alert settings
  (these screens exist for Telegram).
