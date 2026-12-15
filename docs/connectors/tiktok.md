# Connector: TikTok (post a video)

- Status: **Draft**: interface for #278, waiting for objections and the founder decisions of §8.
  No code before the debut (founder, #278 7682293311: code in January). No code before the
  decisions are answered and the ADR of §1 is accepted (hard rule 8).
- Owner: C3 (spec, the ADR of §1, adapter in `packages/connectors-verified`, contract, OAuth
  connect, docs). C1: the provider in the database (`need-migration`), the port change and the
  worker's read (template §4 steps 3, 6, 7).
- Follows `docs/connectors/TEMPLATE.md` (the headings of its §3, in order).
- **Facts marked "to check"** were not read from the full TikTok docs by the author: the research
  session saw only search summaries of developers.tiktok.com. Each is a test or a runbook step
  before the PR that relies on it.

## 1. What this is

An agent posts a video to a TikTok account the org connected, with **its own** TikTok app and the
Content Posting API (`video.publish`); Levyrail never posts. This adds one `delegated` type:

| Type                   | Payload (closed, canonical JSON)                                                                    | Estimate | The read that verifies it                                                                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tiktok.publish_video` | `description` (0–2200), `account` (optional; required when the org has two or more TikTok accounts) | `0`      | `POST https://open.tiktokapis.com/v2/video/query/?fields=id,create_time,video_description,title,share_url,duration` with body `{"filters":{"video_ids":["{reported id}"]}}` |

- **The read is a `POST`.** TikTok's Display API reads a video by id only with
  `POST /v2/video/query/`. Template §2 item 1 says a read with another method than `GET` **needs an ADR
  and a port change first**. That ADR (C3, with C1 for `port.ts`) allows exactly this method and
  path, with a fixed body shape, for this provider, and nothing else; a CI test is red on any other
  `POST`. It is the first step of the code plan, and it is `core`.
- The **video file** is not in the payload and is not checked. Privacy level, music, duet and
  stitch settings are not returned by the read (to check), so they are not in the payload.
- The 2200 limit is to check.

## 2. Estimate and money

A declared `0`, no usage row (F1 §2a). The read is rate-limited at 600 a minute per app (TikTok's
rate-limit page, to check; `429` `rate_limit_exceeded` is `unknown` / `provider_unavailable`).

## 3. The flow

The existing routes; no new action route. The agent reports the video id (digits, 1–30, to check) as
`external_action_id`. The id comes from the agent's own publish-status call
(`publicaly_available_post_id`, TikTok's spelling, to check); it may appear only after TikTok's
moderation. Without one: `unknown` / `reported_missing`. The worker's backoff covers a video still
in moderation (`unknown` / `pending`, then read again within the bound).

## 4. What a read must prove (hard rule 6)

`VERIFIED` only if all hold. A failing check is `mismatch`; no usable answer is `unknown`.

1. **Found.** `data.videos` holds exactly one video with the reported id. None: `unknown` /
   `item_not_found` (the query returns only the authorised user's videos, so another account's
   video is also none).
2. **Belongs to the account.** The read uses the connected account's token, and the query checks
   ownership (TikTok's doc). An `open_id` is per app (to check), so the agent's posting app and Levyrail's
   read app see different ids for the same person: the payload carries no `open_id`, and the
   account is the org's TikTok account (by `account`). A video of another person is not returned.
   A wrong `account` is refused at prepare; otherwise `unknown` /
   `account_mismatch`.
3. **Made for this action.** `create_time` (Unix seconds, to check) after the token:
   earlier is `mismatch` / `object_older_than_token`, the same second `unknown` /
   `same_second_as_token`.
4. **What was approved.** `video_description` equals the payload's `description` exactly (`mismatch` / `text`; line ends `\r\n` become `\n`, no Unicode normalisation;
   whether TikTok adds or reorders hashtags is to check, and any rule is written and tested).
5. **Public or private.** Not readable; stated. An agent's app that is not audited by TikTok can
   only post private videos (TikTok's docs): such a video still verifies, and the receipt says
   "TikTok shows the video on the account", never "public".
6. **Used once.** Evidence key `(org_id, "tiktok", "<account id>/video/<id>")`.

**Known limits, stated.** A person posting by hand after the token with the approved description
passes. The video is not compared. Visibility is not checked.

## 5. The credential and its scope

- **OAuth (Login Kit), scopes `user.info.basic` and `video.list` only** (to check that `video.list`
  cannot post: posting needs `video.publish` or `video.upload`). The callback refuses a grant with
  any other scope (`scope_refused`), and does not store it.
- **A separate TikTok app** for Levyrail's reads, never the agent's posting app.
- **Tokens:** the access token is short-lived (24 hours, to check) and the refresh token long-lived.
  The worker uses `expires_in` and `refresh_expires_in` from each token answer, never a fixed
  lifetime. The refresh token is sealed, rotated and fails closed (template §2 item 8).
- **OAuth ADR first (template §2 item 8).** ADR-011b is written for Search Console only (provider
  `search_console`, the exact scope `webmasters.readonly`, an account cap, `invalid_grant`). The
  connect PR for TikTok waits for an amendment of ADR-011b or a new ADR that names this provider,
  its exact scopes, its account cap and what a failed refresh does, accepted before that PR.
- **App review:** the Display API needs TikTok's app review (a website, a privacy policy, terms, a
  demo video; to check). Whether a registered business is needed is to check (D-t2).
- A scope missing: `unknown` / `scope_missing`, no read sent. Template §2 item 1's exception does
  not apply; its **method** rule does, through the ADR of §1.

## 6. What the receipt says

Provider `tiktok`, check `connector_read`, the existing evidence fields only: `object_id` (the
video id), `created_at` (`create_time`), `failed` or `error`, `fetched_at`. **No new receipt field
and no hash** (`receipt.ts`, `connector_read`). The contract change (template §4 step 4) is the
provider value and the type → provider row; every code used is already in the closed enums.

The receipt line, closed and derived from the type: "TikTok shows a video with the approved
description on the account, made after the execution token. The video and its visibility were not
compared."

## 7. Sandbox and policy

A sandbox key gets `422 sandbox_type_unsupported`. Default policy (ADR-008): `approval_required`.

## 8. Founder decisions

- **D-t1: the read by `POST` (§1).** Proposal: allow it through a short ADR, for this one path and
  body shape, with the CI guard.
- **D-t2: app review and a business.** Proposal: Đức checks on the TikTok developer portal whether
  an individual can pass review for the Display API, before any code.
- **D-t3: does a private video verify?** Proposal: yes, with the receipt line of §6.

## 9. Tests (written first)

Template §5 items 1–10, with item 2 read as "only the allowed `POST` to `/v2/video/query/` with the
fixed body, and `GET`", and:

1. A body other than one video id in `filters.video_ids`, or another path, is refused before
   sending.
2. A grant with `video.publish` or `video.upload` is refused at callback.
3. A video still in moderation reads `pending`, then passes when it appears, within the bound.
4. The refresh uses `expires_in`; a failed refresh fails closed.

## 10. Runbook for Đức

`docs/runbook/oauth-apps.md`, a TikTok section, in the PR of template §4 step 11: the developer
account, a new app with Login Kit and the Display API only, the scopes to tick, the redirect URI,
app review and what it asks for, a sandbox or test account, what the receipt says, revoking (the
account's "Manage app permissions"). Screens not seen by the author are marked so.

## 11. Audit row

| Area   | Test evidence or interface                                                            | Remaining coverage                                      | Audit risk                                                  |
| ------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------- |
| TikTok | `docs/connectors/tiktok.md`; `packages/connectors-verified/test/tiktok-*.test.ts`; C1 | The `POST` read guard (D-t1); the "to check" items live | Medium: a read by `POST`; visibility and video not checked. |
