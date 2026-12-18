# Teams verifier app: setup and live check (ADR-030)

For the maintainer. Done once per environment (staging, production). The verifier reads one Teams
channel message back with an app that **cannot write**. No step below needs a secret in an issue,
a chat or a file of the repository: the client secret goes only into Render (and a password
manager).

Needs: a Microsoft 365 test tenant with at least one team you own, and a second user who is a
member (not an owner) of that team.

## 1. Register the Entra application

1. In the Entra admin center: **App registrations** → **New registration**. Name: `Levyrail
Verifier`. Supported account types: **Accounts in any organizational directory (multitenant)**.
   No redirect URI yet (the connect route adds its own).
2. Copy the **Application (client) ID**. It is not secret; it becomes `LEVYRAIL_TEAMS_CLIENT_ID`.
3. **Certificates & secrets** → **New client secret**. Copy the **value** at once into a password
   manager. It becomes `LEVYRAIL_TEAMS_CLIENT_SECRET`.
4. **API permissions**: the list must show **no application permission of Microsoft Graph**. Only
   the sign-in delegated ones (`openid`, `profile`, and what the connect PR names) may be listed.
   If anything with `ChannelMessage`, `Group`, `Team` or `Teamwork` in its name is listed, remove
   it: a tenant administrator's consent would grant it (ADR-030 §2.1).

## 2. Build and install the Teams app

1. Make a Teams app manifest with the application id of step 1 as `webApplicationInfo.id` and, in
   `authorization.permissions.resourceSpecific`, exactly one entry:
   `{ "name": "ChannelMessage.Read.Group", "type": "Application" }`. Declare no other permission.
2. Zip the manifest with its two icons and upload it in Teams: **Apps** → **Manage your apps** →
   **Upload an app**, then add it to your test team (a team owner or administrator does this; the
   install is the consent).

## 3. Put the keys in Render

`levyrail-worker` → Environment: add `LEVYRAIL_TEAMS_CLIENT_ID` and `LEVYRAIL_TEAMS_CLIENT_SECRET`
**together** (the worker stops at start-up if only one is set), then restart. Do not use these
names on `levyrail-api`.

## 4. The two live checks (condition of ADR-030 §2.2)

Use the Graph Explorer or `curl` with a token you get yourself; paste **only** the answers named
below, never a token.

1. **Form of `body.content`.** As the owner, post `Levyrail check 1` to a channel of the test team
   as plain text (the Graph `channel-post-messages` call with `body.contentType` `text`, or the
   Teams client). Read it back with the app token:
   `GET https://graph.microsoft.com/v1.0/teams/{team}/channels/{channel}/messages/{message}`.
   Paste: `body.contentType` and `body.content` exactly as returned (the message is yours and
   public to the team). The worker's hash rule depends on it.
2. **The app token cannot send.** With the same app token, `POST` a message to that channel.
   Paste: the HTTP status and the error `code` only. Anything but `401`/`403` means ADR-030 §2.1
   is wrong: stop and say so on the tracker.

Do not paste the token, the secret, ids of the team or channel, or the
name of the tenant.

## 5. After the answers

The answers are recorded here (§6) by a docs PR, and only then can the Teams types leave
`self_reported`. Until then every Teams receipt says what the agent reported.

## 6. Recorded answers

_Not yet recorded._
