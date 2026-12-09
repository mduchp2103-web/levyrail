# Approve from Slack

> **Status: planned.** Only the pure parts exist today, in `packages/notify`: the signature check,
> the approval message, the reading of a button press, and the views and parsers of account linking.
> No route serves Slack yet (`POST /internal/chat/slack` is not wired), nothing Slack-specific is
> stored yet (there is no installation table), and the app cannot be installed in a workspace. The
> dashboard's linking routes of api-spec §4.15 are `implemented`, but a Slack code cannot be
> redeemed until the Slack route exists. This page says what the feature will do; it changes to
> "live" only when `POST /internal/chat/slack` is wired and a Slack workspace can install the app.
> Do not rely on any of this until the work tracked in issue #947 ships. The design is
> [docs/debut/f2-chat-approval-spec.md](../debut/f2-chat-approval-spec.md) (F2).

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
- **After a press.** Only the presser sees the answer (an ephemeral message); the prompt itself is
  not replaced. The answers are a closed list, for example "Approved.", "Already decided: nothing
  more was done." or "The action changed: nothing was approved. Open the dashboard."
- **When the action ends.** The buttons go and one line says why, for example "Expired: nothing was
  approved." or "Decided in the dashboard."

## How a request from Slack is checked

Every request Slack sends will be checked before its body is read:

1. `X-Slack-Signature` must be `v0=` followed by 64 lower-case hex digits: the HMAC-SHA256, with the app's
   signing secret, of `v0:<timestamp>:<raw body>`. The raw body is the bytes as received, never a
   re-serialised object.
2. The request's timestamp (Unix seconds, digits only) must be within 300 seconds (five
   minutes) of the server's clock, either side.
3. The two signatures are compared in constant time (both are hashed to equal-length digests, then
   compared with `timingSafeEqual`), so neither length nor content leaks by timing.
4. An empty signing secret, or a missing timestamp or signature, fails the check.

The spec names the secret's environment variable `LEVYRAIL_SLACK_SIGNING_SECRET` (F2 §6); no code
reads it yet.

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
prompt id. Anything else answers `null`, and the route will acknowledge it and do nothing.

`response_url` is used only if it is on `https://hooks.slack.com/actions/`; the route is to post
to it with redirects refused.

## Linking a Slack account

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

## Not done yet

- The webhook route `POST /internal/chat/slack` and its wiring of the checks above.
- The database part for Slack: `slack_installations`, and Slack support in `resolve_chat_press`
  (issue #947). `redeem_chat_link_code` already takes `slack`; binding a code to the workspace's
  installation is part of #947. The shared tables for identities, link codes and prompts already
  exist and accept `slack`.
- Deciding a Slack press: `resolve_chat_press` for Slack and the checks of F2 §4 steps 2–5 (C1).
- Installing the app in a workspace (OAuth, per-workspace bot token held as a `credential_ref`).
- Sending the message and the views (`views.publish`, `views.open`) and posting to `response_url`.
- The dashboard's Slack parts: a Slack link-code button, Slack identities labelled Slack (not
  Telegram) in "Your chat accounts", and Slack channels in alert settings (these screens exist for
  Telegram).

Scopes, the exact install flow and the remaining environment variables are to be decided; follow
issue #947.
