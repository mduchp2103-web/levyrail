# Connector: Meta (Facebook Page post; Instagram post)

- Status: **Draft**: interface for #278, waiting for objections and the founder decisions of §8.
  No code before the debut (founder, #278 7682293311: code in January). No code before the
  decisions are answered and the OAuth ADR of §5 is accepted (hard rule 8).
- Owner: C3 (spec, adapters in `packages/connectors-verified`, contract, OAuth connect, docs). C1:
  the providers in the database (`need-migration`) and the worker's reads (template §4 steps 3, 7).
- Follows `docs/connectors/TEMPLATE.md` (the headings of its §3, in order).
- **Facts marked "to check"** were not read from the current Meta docs by the author: the research
  session could not reach developers.facebook.com. Most of §5 is "to check". Each is a test or a
  runbook step before the PR that relies on it. **The Graph API version** is pinned in the adapter
  PR to the newest one then (to check), never "latest", as a constant with a test that fails when
  a read is built without it (template §2 item 7). Meta retires each version after about two years
  (to check); moving to a newer one is a C3 PR with the reads re-tested.
- The agent posts with **its own app**. `page_id` and `ig_user_id` select the org's account
  (template §2 item 4): another org's or an unconnected one is refused at prepare.

## 1. What this is

An agent posts on a Facebook Page or an Instagram professional account the org connected, with
**its own** Meta credential (`pages_manage_posts`, `instagram_business_content_publish`); Levyrail
never posts. This adds two `delegated` types:

| Type                     | Payload (closed, canonical JSON)                                                                              | Estimate | The read that verifies it                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| `facebook.publish_post`  | `page_id` (digits, 1–20), `message` (1–5000), `link` (optional, an `https` URL, at most 2000)                 | `0`      | `GET graph.facebook.com/<pinned>/{reported id}?fields=id,from{id},message,created_time,is_published,permalink_url`   |
| `instagram.publish_post` | `ig_user_id` (digits, 1–20), `caption` (0–2200), `media_type` (`IMAGE`, `VIDEO`, `CAROUSEL_ALBUM` or `REELS`) | `0`      | `GET graph.instagram.com/<pinned>/{reported id}?fields=id,caption,media_type,media_product_type,timestamp,permalink` |

- The **image or video** itself is not in the payload and is not checked: Meta gives no hash of the
  media. The receipt says so (§6).
- Field names and limits (5000, 2200; `REELS` as `media_product_type`) are to check.
- Scheduled Page posts (`scheduled_publish_time`) and Stories are out of scope.

## 2. Estimate and money

A declared `0`, no usage row (F1 §2a). Reads are free and rate-limited per Page or account by
Meta's Business Use Case limits (to check); a `429`-like answer (codes 4, 17, 32, 613, to check)
is `unknown` / `provider_unavailable`.

## 3. The flow

The existing routes; no new action route. The agent reports the post id (Facebook
`{page_id}_{post_id}`, `^[0-9]{1,20}_[0-9]{1,20}$`) or the media id (Instagram,
`^[0-9]{1,30}$`) as `external_action_id`; another form is refused at report (`invalid_payload`).
Without one: `unknown` / `reported_missing`. No search fallback: listing a Page's feed to find a post by text is costly and a post can match twice.

## 4. What a read must prove (hard rule 6)

`VERIFIED` only if all hold. A failing check is `mismatch`; no usable answer is `unknown`.

**`facebook.publish_post`**

1. **Found.** The read returns the post. Error 100 / subcode 33 (no such object, to check):
   `unknown` / `item_not_found`.
2. **Belongs to the account.** `from.id` equals the payload's `page_id` and the connected Page;
   the id's prefix is the same Page. Otherwise `unknown` / `account_mismatch`.
3. **Made for this action.** `created_time` (ISO 8601 with offset, by the second, to check) is
   after the token: earlier is `mismatch` / `object_older_than_token`, the same second `unknown` /
   `same_second_as_token`.
4. **What was approved.** `message` equals the payload's exactly (`mismatch` / `text`; line ends `\r\n` become
   `\n`, no Unicode normalisation). With `link`, the post's
   link is not compared: Meta rewrites and wraps links (to check), so `link` is for the approver
   only, stated in the receipt.
5. **Published.** `is_published` is `true`; `false` is `unknown` / `not_published`.
6. **Used once.** Evidence key `(org_id, "facebook", "<page_id>/post/<id>")`.

**`instagram.publish_post`**

1. **Found.** As above.
2. **Belongs to the account.** The media is read with the connected account's token, which reads
   only its own media (to check); the read's `owner` or the account id at connect equals
   `ig_user_id`. Otherwise `unknown` / `account_mismatch`. If the read cannot show the owner (to
   check), this check rests on the token alone: the account id fixed at connect.
3. **Made for this action.** `timestamp` after the token, by the second: earlier is `mismatch` /
   `object_older_than_token`, the same second `unknown` / `same_second_as_token`.
4. **What was approved.** `caption` equals the payload's exactly (`mismatch` / `text`, the same rule; an absent caption is
   `""`). `media_type` (with `media_product_type` for `REELS`) equals the payload's (`mismatch` / `status`).
5. **Published.** A media id is returned only once published (to check); there is no draft state
   to read.
6. **Used once.** Evidence key `(org_id, "instagram", "<ig_user_id>/media/<id>")`.

**Known limits, stated.** A person posting by hand after the token with the approved text passes.
The media is not compared. Meta may change a message's whitespace or emoji encoding (to check); if
so, the adapter writes the rule and tests it, never a loose match. An edit after the read is not
seen.

## 5. The credential and its scope

- **OAuth, read permissions only** (ADR-011):
  - Facebook: Facebook Login, `pages_show_list` and `pages_read_engagement` (to check). The Page
    token comes from `/me/accounts`; Levyrail stores the **Page token** (long-lived, no expiry when
    derived from a long-lived user token, to check), never the user token.
  - Instagram: Instagram API with Instagram Login, `instagram_business_basic` only (to check).
    Its long-lived token lasts 60 days and is refreshed by the worker (template §2 item 8:
    a 60-day token exchanged, not a Google refresh token, so the OAuth ADR below covers it).
- **How the store refuses a token that can write.** At callback, `GET /debug_token` (to check) gives
  the granted permissions. Any of `pages_manage_posts`, `pages_manage_engagement`,
  `instagram_business_content_publish`, `instagram_content_publish`, or any `*_manage_*`, refuses
  the token (`scope_refused`); it is not stored. The worker checks again before each read, as the
  person can widen a grant later.
- **Whether a Page token can be read-only at all is to check.** If Meta always attaches the
  person's Page-role abilities to a Page token whatever the scopes, the token can write, and this
  connector needs the template §2 item 1 exception (a founder decision, D-m1).
- **App Review and Business Verification.** Serving Pages and accounts of people who are not app
  roles needs Advanced Access, through App Review with a screencast, and usually Business
  Verification with documents of a legal entity (to check). See D-m2.
- **OAuth ADR first (template §2 item 8).** ADR-011b is written for Search Console only (provider
  `search_console`, the exact scope `webmasters.readonly`, an account cap, `invalid_grant`). The
  connect PR for Facebook and Instagram waits for an amendment of ADR-011b or a new ADR that names this provider,
  its exact scopes, its account cap and what a failed refresh does, accepted before that PR.
- A permission missing: `unknown` / `scope_missing`, no read sent.

## 6. What the receipt says

Providers `facebook` and `instagram`, check `connector_read`, the existing evidence fields only:
`object_id`, `object_status` (`published`, or the media type in lower case), `created_at`, `failed`
or `error`, `fetched_at`. **No new receipt field and no hash** (`receipt.ts`, `connector_read`).
The contract change (template §4 step 4) is the two provider values and the type → provider rows;
every code used is already in the closed enums.

The receipt line, closed and derived from the type: "Facebook (or Instagram) shows a post with the
approved text on the Page (or account), made after the execution token. The image, video and link
were not compared."

## 7. Sandbox and policy

A sandbox key gets `422 sandbox_type_unsupported`. Default policy (ADR-008): `approval_required`.

## 8. Founder decisions

- **D-m1: if a Page token cannot be read-only, do we take the §2 item 1 exception for Meta?**
  Proposal: decide after the check of §5 on a test Page; until then, no code. Taking the
  exception means all of its list: the method + path allowlist, the CI test, the row in
  `docs/audit/scope.md`, and the scope sentence shipped in or before the connect PR.
- **D-m2: Business Verification.** It likely needs a registered business (to check). Proposal: Đức
  checks whether his sole-trader registration is accepted, before any code; if not, Meta waits.
- **D-m3: Facebook and Instagram in one PR series?** Proposal: Instagram first (its read
  permission is narrower), then Facebook.

## 9. Tests (written first)

Template §5 items 1–10, and:

1. A grant holding any write or manage permission is refused at callback and not stored; a grant
   widened later is refused before the read.
2. A Page post whose id prefix is another Page is `account_mismatch`.
3. `is_published: false` is `not_published`.
4. Each Meta error code of §2 and §4 gives its `unknown` code.
5. The Instagram token refresh fails closed (`no_credential`).
6. Instagram: media of another account read with this token is `item_not_found` or
   `account_mismatch`, never a pass.
7. A `link` in the payload never changes the verdict.
8. `debug_token` failing at callback stores nothing; failing before a read sends no read
   (`unknown` / `no_credential`).

## 10. Runbook for Đức

`docs/runbook/oauth-apps.md`, a Meta section, in the PR of template §4 step 11: creating the app
(type "Business"), the use cases, the read permissions only, Business Verification and its
documents, App Review and the screencast, a test Page and a test Instagram professional account,
what the receipt says, revoking (Business Integrations settings). Screens not seen by the author
are marked so.

## 11. Audit row

| Area | Test evidence or interface                                                                                      | Remaining coverage                                                   | Audit risk                                                                       |
| ---- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Meta | `docs/connectors/meta.md`; `packages/connectors-verified/test/{facebook,instagram}-*.test.ts`; C1's worker test | The read-only Page token (D-m1); the "to check" items on a test Page | High: Page tokens may carry write abilities; Business Verification is a blocker. |
