# Discord verifier bot: setup and live check (ADR-029)

For the maintainer. Done once per environment (staging, production). The verifier reads one
Discord channel message back with one shared bot that must **not** be able to write in the
channel. No step below needs a secret in an issue, a chat or a file of the repository: the bot
token goes only into Render (and a password manager) and into your own shell for the check.

## 1. Create the bot

1. In the Discord developer portal create one application, **Levyrail Verifier**, and add a bot
   user to it (Bot tab).
2. Bot tab: turn **Message Content Intent** on (a toggle until the app is in 100 servers). Turn
   **Public Bot** off for now. Under OAuth2 turn on **Requires OAuth2 Code Grant** (the connect
   route needs it).
3. Reset and copy the bot token **once**; keep it in the password manager only.

## 2. Put the keys in Render

On the service `levyrail-worker`, set `LEVYRAIL_DISCORD_BOT_TOKEN` (the token) and
`LEVYRAIL_DISCORD_BOT_USER_ID` (the bot user's id: Developer Mode on, right-click the bot, Copy
User ID). **Both or neither**: the worker stops at start-up on one without the other. Never set
them on `levyrail-api`.

## 3. The live check (condition of ADR-029 §2.2)

1. Make a test server of your own with two text channels, `#guard-open` and `#guard-closed`.
   Invite the bot with `https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot&permissions=66560`
   (66560 = View Channel + Read Message History).
2. **Case 1, the guard must refuse.** Leave `#guard-open` as Discord made it (`@everyone` can send
   there). In your own shell, with the token in a variable that is not echoed or saved:
   `curl -s -H "Authorization: Bot $TOKEN" https://discord.com/api/v10/channels/<ID of #guard-open>/permissions/member/<bot user id>`.
   Paste **only the answer** (`{"permissions":"<number>"}`). Expected: bit 11 (Send Messages, 2048) is set.
3. **Case 2, the guard must pass.** In `#guard-closed`: Edit Channel → Permissions → add the bot
   as a member → set each of these to ✗ for the bot: Send Messages, Send Messages in Threads,
   Create Public Threads, Create Private Threads, Manage Messages, Manage Threads, Manage
   Webhooks and Pin Messages. All of them are always shown, and `@everyone` grants the first four
   by default, so denying only Send Messages leaves the guard refusing a correct setup. Run the
   same call for `#guard-closed` and paste the answer. Expected: none of the eighteen write bits
   of ADR-029 §2.2 is set. If one is still set, paste which: that is a set-up slip, not a failure
   of the guard.
4. Also paste the HTTP status of each call (`curl -s -o /dev/null -w "%{http_code}" …`). With View
   Channel on for the bot, a `404` or `403` on this endpoint means it does not behave as
   documented: ADR-029 needs an amendment and the type stays `self_reported`. (A `403` with View
   Channel denied is a set-up slip.)
5. Rotate the token after the check if it was typed in a shell history you do not control.

## 4. After the answers

The answers are recorded in §5 by a docs PR, and only then can the Discord types leave
`self_reported`. Until then every Discord receipt says what the agent reported.

## 5. Recorded answers

_Not yet recorded._
