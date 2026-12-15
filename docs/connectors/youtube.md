# Connector: YouTube (publish a video)

- Status: **Draft**: interface for #278, waiting for objections and the founder decisions of §8.
  No code before the debut (founder, #278 7682293311: code in January, YouTube possibly late in
  wave 2). No code before the decisions are answered and the OAuth ADR of §5 is accepted (hard rule 8).
- Owner: C3 (spec, adapter in `packages/connectors-verified`, contract, OAuth connect, docs). C1:
  the provider in the database (`need-migration`) and the worker's read (template §4 steps 3, 7).
- Follows `docs/connectors/TEMPLATE.md` (the headings of its §3, in order) and, for the refresh
  token, the pattern of ADR-011b (Search Console), which needs extending to YouTube first (§5).
- **Facts marked "to check"** were not read from the current Google docs by the author: the
  research session could not reach developers.google.com. Each is a test or a runbook step before
  the PR that relies on it.

## 1. What this is

An agent uploads a video to a channel the org connected, with **its own** Google credential
(`youtube.upload`); Levyrail never uploads. This adds one `delegated` type:

| Type                    | Payload (closed, canonical JSON)                                                                                                                                                                                                                                                   | Estimate | The read that verifies it                                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------- |
| `youtube.publish_video` | `channel_id` (`^UC[A-Za-z0-9_-]{22}$`), `title` (1–100 characters, one line), `description` (0–5000 characters or bytes, whichever YouTube counts, to check; no `<` or `>`), `privacy` (`public`, `unlisted` or `private`), `publish_at` (optional, RFC 3339, only with `private`) | `0`      | `GET https://www.googleapis.com/youtube/v3/videos?part=snippet,status&id={reported id}` (Data API v3, pinned) |

- The **video file** is not in the payload and is not checked: YouTube gives no hash of what was
  uploaded. The receipt says so (§6). Thumbnails, tags, playlists and captions are out of scope.
- **Community posts:** no public API creates or reads them (to check). Not offered.
- Limits are YouTube's own (title 100, description 5000; to check). `<` and `>` in a title are
  refused at prepare, as YouTube refuses them (to check).

## 2. Estimate and money

A declared `0`, no usage row (F1 §2a). The read costs 1 unit of Levyrail's Google project quota
(10,000 units a day by default, to check). That is Levyrail's limit, not a cost to the tenant: the
worker counts reads per day, and above 80 % of the quota new reads wait (`unknown` /
`provider_unavailable`, retried within the bound), never a pass.

## 3. The flow

The existing routes; no new action route. The agent reports the video id as `external_action_id`
(`^[A-Za-z0-9_-]{11}$`, else `invalid_payload`). Without one: `unknown` / `reported_missing`. YouTube
has no search by title that is exact and cheap (`search.list` costs 100 units and is eventually
consistent), so there is no search fallback.

## 4. What a read must prove (hard rule 6)

`VERIFIED` only if all hold. A failing check is `mismatch`; no usable answer is `unknown`.

1. **Found.** `items` holds exactly one video with the reported id. Empty: `unknown` /
   `item_not_found` (a private video read without the owner's token is also empty, to check).
2. **Belongs to the account.** `snippet.channelId` equals the payload's `channel_id` and the
   connected account's channel; otherwise `unknown` / `account_mismatch`, as every connector.
3. **Made for this action.** `snippet.publishedAt` is after the execution token. For a video
   uploaded private or scheduled, `publishedAt` may be the upload time (to check); either way it
   must be after the token. **If it is not the upload time** (absent, or a future publish time),
   check 3 is `unknown` / `malformed` for `private` and scheduled videos, and the type is offered
   for `public` and `unlisted` only until the live check settles it. Resolution: seconds (to check; if the API gives milliseconds, the
   judge still compares by the second). Earlier: `mismatch` / `object_older_than_token`; the same
   second: `unknown` / `same_second_as_token`.
4. **What was approved.** `snippet.title` and `snippet.description` equal the payload's exactly
   (`mismatch` / `title`; the description: `mismatch` / `text`). The comparison is
   exact, after one rule only: line ends `\r\n` become `\n` (to check what YouTube stores); no
   Unicode normalisation. `status.privacyStatus` equals `privacy` (`status`). With
   `publish_at`, `status.publishAt` equals it by the second (`status`).
5. **The upload succeeded.** `status.uploadStatus` is `processed` or `uploaded`; `failed`,
   `rejected` or `deleted` is `mismatch` / `status`. `uploaded` (still processing) passes, and the
   evidence records it: the receipt says "uploaded", not "watchable".
6. **Used once.** Evidence key `(org_id, "youtube", "<channel_id>/video/<id>")`.

**Known limits, stated.** A person who uploads by hand in YouTube Studio, after the token, with the
approved title and description, passes: the read cannot tell who uploaded. The video's content is
not checked. A title or description edited after the read is not seen.

## 5. The credential and its scope

- **OAuth, scope `https://www.googleapis.com/auth/youtube.readonly` only** (ADR-011, and the
  OAuth ADR at the end of this section).
  It cannot upload or edit (to check against Google's scope table). The callback refuses a grant
  that holds any other YouTube scope (`youtube`, `youtube.upload`, `youtube.force-ssl`,
  `youtubepartner`): the token is not stored and the connect fails `scope_refused`, as ADR-011b.
- **The account** is the channel the grant reads: `GET …/channels?part=id&mine=true` at connect
  (one channel; a grant that lists several asks the person to pick, to check). An org may connect
  several channels; with two or more, the payload's `channel_id` selects the account.
- **Refresh token:** sealed, rotated, fail closed, as ADR-011b does for Search Console. While
  the Google app is in "Testing", refresh tokens die after 7 days (to check); the runbook says the app must be "In
  production" and verified before the first customer.
- **Google verification:** `youtube.readonly` is a sensitive scope, not restricted (to check): it
  needs OAuth verification (domain, privacy policy, a demo video), not a security assessment. No
  legal entity is needed (to check).
- A scope missing: `unknown` / `scope_missing`, no read sent. Template §2 item 1's exception does
  not apply.
- **OAuth ADR first (template §2 item 8).** ADR-011b is written for Search Console only (provider
  `search_console`, the exact scope `webmasters.readonly`, an account cap, `invalid_grant`). The
  connect PR for YouTube waits for an amendment of ADR-011b or a new ADR that names this provider,
  its exact scopes, its account cap and what a failed refresh does, accepted before that PR.

## 6. What the receipt says

Provider `youtube`, check `connector_read`, the existing evidence fields only: `object_id` (the
video id), `object_status` (the `privacyStatus`), `created_at` (`publishedAt`), `failed` or
`error`, `fetched_at`. **No new receipt field and no hash**: the contract stores no text and no
hash of it (`receipt.ts`, `connector_read`). The upload state and `publishAt` are checked, not
stored. The contract change (template §4 step 4) is the provider value and the type → provider row;
every code used is already in the closed enums.

The receipt line, closed and derived from the type (nothing stored): "YouTube shows a video with
the approved title and description on the channel, made after the execution token. The video file
was not compared, and it may still be processing."

## 7. Sandbox and policy

A sandbox key gets `422 sandbox_type_unsupported`. Default policy (ADR-008): `approval_required`
(a public post on a brand's channel).

## 8. Founder decisions

- **D-y1: OAuth read token (proposal) or Levyrail's own API key** (after an OAuth connect that only
  proves the channel; no tenant token stored, but private and scheduled videos cannot be read, to
  check)? Proposal: the OAuth read token, so
  private and scheduled uploads verify.
- **D-y2: does `uploadStatus: uploaded` (still processing) verify?** Proposal: yes, with the
  receipt saying "uploaded".
- **D-y3: when?** Proposal: wave 2, January, after Meta and TikTok if Google verification is slow.

## 9. Tests (written first)

Template §5 items 1–10, and:

1. A grant with `youtube.upload` beside `youtube.readonly` is refused at callback and not stored.
2. Each `uploadStatus` and `privacyStatus` value against the payload.
3. `publish_at` with `privacy` other than `private` is refused at prepare.
4. A title with `<` is refused at prepare.
5. Quota: at 80 % the read waits with `provider_unavailable`; a `403 quotaExceeded` is `unknown`.
6. A private video read with a token of another channel is `item_not_found`, never a pass.

## 10. Runbook for Đức

`docs/runbook/oauth-apps.md`, a YouTube section, in the PR of template §4 step 11: enabling
"YouTube Data API v3" in the Google Cloud project, adding only `youtube.readonly` to the consent
screen, the verification form and its demo video, moving the app to "In production", the quota
page, a test upload from a test channel and what the receipt says, revoking at
myaccount.google.com. Screens not seen by the author are marked so.

## 11. Audit row

| Area    | Test evidence or interface                                                              | Remaining coverage                                     | Audit risk                                            |
| ------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------- |
| YouTube | `docs/connectors/youtube.md`; `packages/connectors-verified/test/youtube-*.test.ts`; C1 | The "to check" items against the live API; quota alert | Medium: refresh token; video content is not compared. |
