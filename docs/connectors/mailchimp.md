# Connector: Mailchimp (create a campaign draft)

- Status: **Decisions D-m1 to D-m4 approved as proposed (maintainer decision of 18/12/2026)**; the
  adapter (`packages/connectors-verified/src/mailchimp-create-campaign.ts`, template §4 step 6) is
  written against this text. The contract (step 4), the connect routes (step 5) and the worker's
  read (step 7) are later PRs of C3 and C1.
- Owner: C2 (spec, adapter in `packages/connectors-verified`, runbook). C3: the receipt contract
  (template §4 step 4) and the connect routes. C1: the provider in the database and the stored
  data center, account id and audience ids of the account (`need-migration`), and the worker's read (template §4 steps 3 and 7).
- Follows `docs/connectors/TEMPLATE.md` (headings of its §3, in order), builds on F1
  (`docs/debut/f1-connectors-spec.md` §2a, §4, §4a, §5) and F1c, and takes the lessons of the
  HubSpot and Airtable specs (no new evidence field, a used-once key without time, the Slack time
  rule, every unconfirmed provider fact marked "to check").
- **Mailchimp is one of the three providers whose credential cannot be read-only** (decision
  recorded in `docs/audit/scope.md` §4 item 11 and TEMPLATE §2 item 1). This connector is therefore
  `core`, with C4 as gate, and §5 lists the five guards.
- Facts about Mailchimp marked "to check" were read in Mailchimp's public documentation through
  search excerpts only (the developer site was not opened directly), or not at all. Each one is a
  test or a runbook step before the PR that relies on it. Nothing here was confirmed against a live
  account. **Unmarked statements about Mailchimp are the contract Levyrail wants, not facts about
  Mailchimp.**

## 1. What this is

Agencies prepare newsletters for clients, and agents create the campaign in Mailchimp. Today
Levyrail can approve that only as `http.request`, which ends `self_reported`. This adds one
`delegated` type whose result Levyrail checks by an independent read:

| Type                        | Payload (closed, canonical JSON)                                                                                      | Estimate | The read that verifies it                                                                                                                     |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `mailchimp.create_campaign` | `list_id` (the audience id, 1–20 letters or digits, to check), `subject_line` (1–150, one line), `account` (optional) | `0`      | `GET /3.0/campaigns/{reported id}?fields=id,status,create_time,settings.subject_line,recipients.list_id` (the `fields` parameter is to check) |

- The type creates a **draft**. Sending a campaign is a separate act with a separate, later type
  (`mailchimp.send_campaign`, its own spec rows and its own approval): this spec never verifies, and
  Levyrail never claims, that anything was sent or delivered.
- `account` is optional: the org's only live account of that provider if absent (F1 §2); the beta
  has one account per provider (F1 §5). The account stores the **data center** (the part of the
  API host before `.api.mailchimp.com`, for example `us19`) read from the credential at connect
  (the key's suffix, or the `dc` field of the OAuth metadata call, never its `api_endpoint`), checked
  against the form of §5, and **at read time taken only from the account row**, never from a payload
  or a response. The account also stores Mailchimp's own `account_id` (read once at connect) and
  **the audience ids the person entered** at connect (at most 20; a `need-migration` for C1, template
  §4 step 3). Prepare refuses a `list_id` that is not on that list with `422 invalid_payload` /
  `account_mismatch` (nothing is sent, hard rule 2), and the worker re-checks it before the read:
  a list removed meanwhile is `unknown` / `account_mismatch`, nothing sent. Levyrail never lists
  audiences from Mailchimp, so the credential's reach is not widened by the connector (D-m4).
- The agent writes with **its own** Mailchimp credential (delegated, F1 §1). Levyrail never writes.

## 2. Estimate and money

Nothing is spent (F1 §2a): the estimate is a declared `0` in the org's budget currency and no usage
row is written. Hard rule 7 is untouched. Mailchimp's own plan limits are not Levyrail's cost.

## 3. The flow

The existing routes: propose → policy → approval → execution token → the agent writes → the agent
reports (`POST /v1/actions/{id}/result`, with the campaign id as `external_action_id`) → the worker
reads → receipt. No new route. No reported id: `unknown` / `reported_missing`.

## 4. What a read must prove (hard rule 6)

`VERIFIED` only if all of these hold. A failing check is `mismatch`; no usable answer is `unknown`,
never a pass and never a fail. The API is pinned to the `/3.0/` path.

1. **Found.** The reported campaign id must match `^[A-Za-z0-9]{1,20}$` before the URL is built (any
   other form, `../` included, is `unknown` / `malformed` and nothing is sent; the real length is
   to check). The read returns one campaign whose own `id` equals the reported one; `404` (to check)
   is `unknown` / `item_not_found` (a deleted campaign, or one in another Mailchimp account: the read
   goes only to the account's own data center, and a campaign of another account is not found, to
   check); a body that is not one campaign is `unknown` / `malformed`.
2. **Belongs to the payload and the account.** The payload's `list_id` is on the account's stored
   list (§1: refused at prepare, and re-checked before the read), and `recipients.list_id` equals it
   (`mismatch` / `wrong_parent`). A campaign with no recipients yet (a null or missing
   `recipients.list_id`; Mailchimp allows it, to check) is `mismatch` / `wrong_parent`, not
   `malformed`. The data center comes from the account row (§1).
3. **Made for this action.** `create_time` (to check the resolution; ISO with an offset, parsed to
   an instant) is compared with the moment the execution token was issued, as the Slack read does
   (F1 §4a.1): at or after the token passes; in an **earlier second** it is `mismatch` /
   `object_older_than_token`; before the token but **inside the token's own second** is `unknown` /
   `same_second_as_token`. A campaign that was already there before the token proves nothing, even
   with the right subject.
4. **What was approved.** `settings.subject_line` equals the payload's exactly (a missing or null one is `mismatch` / `title`), compared as
   Mailchimp returns it (to check whether it trims or encodes it): a difference is `mismatch` /
   `title`. `status` is the draft status (`save`, to check the name): any other status (`sent`,
   `sending`, `schedule`, `paused`) is `mismatch` / `status`, so a campaign that has already left
   draft never passes as "created".
5. **Used once.** The evidence key is `(org_id, "mailchimp", "<data center>/campaign/<campaign id>")`
   (F1 §4a.3) with **no time** in it (a campaign id never changes, to check). Campaign ids are
   unique per data center, to check; if they are not, the key is qualified by the account's
   `account_id` stored at connect, which also catches a reconnect with another account's key (the
   qualified `object_id` is then `<data center>/<account id>/campaign/<campaign id>`, and its
   length bound is stated before that form ships; it needs the contract's amendment first). A second action naming
   a campaign already verified is `mismatch` / `object_reused`.

A `401` or `403` is `unknown` / `no_credential` only when Mailchimp's error body says the key is
invalid or revoked (to check the wording); any other refusal is `unknown` / `read_failed`. A token
time that cannot be read is `unknown` / `invalid_plan`. The port's own failures (time-out, 429,
5xx, cut or oversized answer) keep their codes (F1 §4).

**Known limits, stated.** A person who creates a draft by hand after the token, with the same
subject in the same audience, makes the check pass: Levyrail proves such a draft was made after the
approval, not that the agent made it. Only the audience, subject and status are read: the content,
the sender, the segment and the schedule are not checked, and the receipt says so. Nothing is
claimed about consent of the recipients, deliverability, or whether the audience is lawful to mail.

## 5. The credential and its scope (the exception of template §2 item 1)

- **How the person gets it:** a Mailchimp API key (`<key>-<data center>`), pasted (spec §6.6a,
  ADR-011), or OAuth (§6.6b; Mailchimp's OAuth gives a token plus a metadata call that names the
  data center, to check). Which ships first is D-m1.
- **Why it is the exception:** neither offers a read-only credential (the key and the OAuth token
  both act as the user; decision relayed in `docs/audit/scope.md` §4 item 11). The adapter holds
  read-only by itself. The five guards:
  1. **Fixed allowlist of method, host, path and query.** The adapter's only read is `GET` of
     `/3.0/campaigns/{id}` with a **fixed** `fields` value (the key and the value are constants); any
     other method, host, path, query key or query value is refused before it is sent, at the point
     of the final send, so a retry wrapper checks it again. Pagination links, redirects and a
     configurable base URL cannot get around it: there is no pagination in this read, the port
     follows no redirect, and the host is built exactly as `https://<data center>.api.mailchimp.com`
     from the account's stored data center, which must match `^[a-z]{2,3}[0-9]{1,2}$` (to check the
     form) before it is used. **Connect time (decided, API spec §6.6g):** the one call made with the key at connect is
     `GET https://<data center>.api.mailchimp.com/3.0/?fields=account_id`, with Basic authentication, the user
     name `levyrail` and the key as the password. The data center is the key's suffix (`^[0-9a-f]{32}-(us[0-9]{1,2})$`)
     and nothing else in the request, the call follows no redirect, and its `account_id` (`^[0-9a-z]{1,64}$`) is
     the account id that is stored. It is in the allowlist for connect only; the route's PR adds it to guard 2's test. The
     OAuth token exchange of the first draft does not apply: Mailchimp connects by a pasted key.
  2. **A CI test** that goes red on any `POST`, `PUT`, `PATCH` or `DELETE`, on a path outside the
     allowlist, on a query key or value outside the fixed one, and on a host outside the allowlist of guard 1
     (the read is pinned to exactly `<data center>.api.mailchimp.com`; a base URL, a redirect or a
     data center of the wrong form leave it).
  3. **`core`:** the PR is `core` and C4 reviews it, whoever wrote it.
  4. **`docs/audit/scope.md`** lists the connector, why its credential can write, and the guard.
  5. **The sentence shown before connect:** "Mailchimp issues no read-only key. Levyrail only reads
     one campaign at a time and never writes, but the key itself can do more than that, including
     sending email to your audiences; revoke it in Mailchimp to remove the access." It ships in or before the PR that lets Mailchimp connect.
- **Missing credential:** `unknown` / `no_credential`, no read sent. **Revoked key:** found only by
  the read's `401` (§4). `scope_missing` does not apply: Mailchimp keys have no scopes. A refresh token does not exist
  for Mailchimp OAuth tokens (to check): none to refresh.

## 6. What the receipt says

Provider `mailchimp`, check `connector_read`, **no new evidence field**: `object_id` is
`<data center>/campaign/<campaign id>` (at most 40 characters, inside the 255 cap), `created_at` the
campaign's `create_time` as an instant with `Z`, `object_status` the Mailchimp `status`
(`save`), `matched_by` `reported`, and the failing check in `failed` (`wrong_parent`, `title`,
`status`, `object_older_than_token`, `object_reused`). The subject, the audience id, the content and
every other value stay out of the evidence; the receipt says the content and the recipients are not
checked.

Every code used in §1, §4 and §5 (`account_mismatch`, `item_not_found`, `malformed`, `reported_missing`, `no_credential`,
`read_failed`, `invalid_plan`, `same_second_as_token`, `wrong_parent`, `title`, `status`,
`object_older_than_token`, `object_reused`) is already in the closed enums of
`packages/contracts/src/api/receipt.ts` (to re-check when the contract PR is written), so the
contract change is the provider value `mailchimp` in `CONNECTOR_PROVIDERS` and the type entry in
`CONNECTOR_TYPE_PROVIDER` (C3, template §4 step 4). A new field or code would need an amendment
first (hard rule 8).

## 7. Sandbox and policy

A sandbox key proposing `mailchimp.create_campaign` gets `422 sandbox_type_unsupported` (ADR-014,
spec §4.16). The default policy's answer for the type is the same as for the F1c content types
(ADR-008): needs approval.

## 8. Decisions

- **D-m1: pasted API key or OAuth first?** Approved: a pasted API key for the launch (no app to
  register), OAuth after launch.
- **D-m2: the data center.** Approved: stored on the account row at connect, parsed from the key's
  suffix (or from the OAuth metadata call), validated against the form of §5 guard 1, and shown to
  the person. Stored with the account id and the audience ids of D-m4, one `need-migration` for C1 (template §4
  step 3).
- **D-m3: scope of the type.** Approved: drafts only, as in §1. The send type waits for a decision
  of its own: it is irreversible and mails real people.
- **D-m4: the audience list.** Approved: the person enters the audience ids at connect and the
  account row stores them (the cap is 20; the migration is C1's). The alternative, listing audiences
  from Mailchimp, adds a second allowlisted read and pagination to guard 1 for no gain; a payload
  without a check at prepare would deviate from template §2 item 4 and §5 item 6 and is not
  proposed.

## 9. Tests (written first)

The cases of template §5 over a fake Mailchimp that records every request
(`packages/connectors-verified/test/support/fake-mailchimp.ts`, pattern of `fake-shopify.ts`), then
the provider's own: a `list_id` not on the account's list (`422 invalid_payload` / `account_mismatch`, nothing sent);
a list removed from the account between prepare and read (`unknown` / `account_mismatch`, nothing
sent); a `401` or `403` whose body says the key is invalid or revoked (`no_credential`) against any
other refusal (`read_failed`); an audience id entered at connect that is not of the form of §1; a
campaign with no recipients and one with no subject (`mismatch` / `wrong_parent` and `title`); a
reported id with `../` (`malformed`, nothing sent); the allowlist tests of §5 guard 2 (a write method, another path, a query key
outside `fields`, a data center that does not match the form, a redirect and a base URL that leave
`*.api.mailchimp.com`); an audience that differs from the payload's (`mismatch` / `wrong_parent`); a
campaign made in an earlier second (`mismatch`), inside the token's second (`unknown` /
`same_second_as_token`) and after it (pass); a campaign already sent or scheduled (`mismatch` /
`status`); a different subject (`mismatch` / `title`); a returned `id` that differs from the
reported one (`malformed`); the same campaign reported by two actions (`object_reused`); a canary
string in the subject and in every other field of the answer is absent from the evidence; two orgs
and two accounts (two data centers) in every tenant case.

## 10. Runbook

`docs/runbook/mailchimp-connect.md` (in Vietnamese with Mailchimp's English labels quoted,
template §6): the account and plan needed, creating the key, why it cannot be limited and what the
person should do instead (a key made only for Levyrail, revoked when the work ends), where the key
goes (the dashboard's connect page, never an environment variable), a test with a free account (to
check that one exists), revoking it, and what the author did not check. Written in the PR that
ships the connect button, not here.

## 11. Audit row

`docs/lev-001/test-matrix.md`, "Mailchimp": links to this spec, the adapter tests and the worker
test once they exist; and `docs/audit/scope.md` §4 item 11 gets the connector's row (guard 4).
