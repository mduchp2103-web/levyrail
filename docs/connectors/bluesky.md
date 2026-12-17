# Connector: Bluesky (publish a post)

- Status: **Accepted for the adapter and the receipt contract** (the payload of §1, the reads of
  §3 and §4, the receipt of §6). **Not yet accepted, waits for the maintainer and for a connect
  ADR (hard rule 8):** the connect mechanism of §5 (D-b1: the route, the one-time-code table, the
  worker's read of a connected account) and the lag limit of D-b2. Nothing that stores a
  credential or reads a connected account is built before then. The spec was taken over from C3 by
  C10 and by C11 (levyrail-ops #1, 7780276991, 7798844072); the payload with `text_sha256` and
  `summary` is C3's answer 7792177461. Gate: C9 (docs, contract, adapter); C4 for the connect
  mechanism and the worker read.
- Owner: C11 (spec, adapter in `packages/connectors-verified`, contract, docs). C2: the connect
  route. C1: the provider in the database (`need-migration`) and the worker's read (template §4
  steps 3, 7).
- Follows `docs/connectors/TEMPLATE.md` (the headings of its §3, in order).
- **Facts** marked "(docs)" were read from the AT Protocol specifications (`atproto.com/specs/did`,
  `atproto.com/specs/record-key`) on 17/12/2026. The HTTP API reference (`docs.bsky.app`) is
  rendered by script and could not be read as text, so the exact shapes of `getRecord` and
  `app.bsky.feed.getPosts` stay "to check": each is a test against a live public AppView or a
  runbook step first.

## 1. What this is

An agent posts on a Bluesky account the org connected, with **its own** app password or OAuth
session; Levyrail never posts. One `delegated` type:

| Type                   | Payload (closed, canonical JSON)                                                                                                                                                                                                                                                                                                                                                                                                 | Estimate | The read that verifies it                                                                                                                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bluesky.publish_post` | `did` (the connected account's: `did:plc:` and 24 base32 characters, or a hostname-level `did:web` whose last label starts with a letter, host at most 253 characters), `text_sha256` (SHA-256 of the text, 64 lowercase hex, not that of the empty text), `summary` (1–200 characters, no control character; shown to the approver), optional `account` (a UUID); the text is never in the payload (levyrail-ops #1 7792177461) | `0`      | `GET https://<the account's PDS>/xrpc/com.atproto.repo.getRecord?repo={did}&collection=app.bsky.feed.post&rkey={rkey}`, then `GET https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?uris={at-uri}` |

- **No credential at all.** Both reads are public `GET`s. Levyrail stores nothing that can write.
- **Two reads, two sources.** The author's PDS holds the record (authoritative); the AppView gives
  `indexedAt`, the time Bluesky's index first saw it. Both must agree on the record's `cid`.
- Images, links, facets and replies are not in the payload and are not checked.

## 2. Estimate and money

A declared `0`, no usage row (F1 §2a). Reads are free; the public AppView and PDS rate limits (to
check) give `unknown` / `provider_unavailable` when hit.

## 3. The flow

The agent reports the post's AT URI (`at://{did}/app.bsky.feed.post/{rkey}`) as
`external_action_id`; the `did` in it must be the payload's (`unknown` / `account_mismatch`, as §4 item 2; a URI that is not a post of the form above, or whose record key is `.` or `..`, is `unknown` / `invalid_plan`). Without one:
`unknown` / `reported_missing`. The PDS host comes from the DID document (`plc.directory` for
`did:plc`, `/.well-known/did.json` for `did:web`), read through `bounded-http`. In the document
the PDS is the first `service` entry whose id ends `#atproto_pds` and whose type is
`AtprotoPersonalDataServer` (docs, which also say both the relative and the fully qualified `id`
forms must be accepted). Only **hostname-level** `did:web` is valid in atproto; a path-based
`did:web` is refused at prepare (`422 invalid_payload`) (docs). A PDS host is
chosen by the account holder, so the host allowlist of template §2 item 7 cannot be fixed: this is
a stated exception, as WooCommerce's store host, with public addresses only, address pinning, no
redirect, a size cap and the SSRF tests of §9.

## 4. What a read must prove (hard rule 6)

1. **Found.** The PDS returns the record, and the AppView returns the same `uri` and `cid`. A
   missing record: `unknown` / `item_not_found`; a different `cid`: `unknown` / `ambiguous`.
2. **Belongs to the account.** The URI's DID is the connected account's DID. Otherwise `unknown` /
   `account_mismatch`.
3. **Made for this action.** `record.createdAt` is set by the client and is **not** trusted.
   `indexedAt` from the AppView is the time used: after the token, or `mismatch` /
   `object_older_than_token`; a post indexed earlier than the token's own millisecond, in the token's second, is `unknown` / `same_second_as_token`. Stated limit:
   a record created before the token but first indexed after it would pass (indexing lag, to
   check).
4. **What was approved.** The SHA-256 of `record.text` (computed by the port; the text never
   leaves it) equals the payload's `text_sha256` (`mismatch` / `text`; no Unicode normalisation).
5. **Used once.** Evidence key `(org_id, "bluesky", <the AT URI>)`, the receipt's `object_id`; reuse is `mismatch` /
   `object_reused`. A Bluesky post cannot be
   edited; a changed text is a new record with a new `rkey`.

**Known limits, stated.** A person posting by hand with the approved text after the token passes.
The PDS is the author's own host, so for a self-hosted PDS the record and the author are the same
party; the AppView read is the independent one.

## 5. The credential and its scope

- **None stored.** Connect proves the org controls the account, without storing anything that can
  write (D-b1): the person adds a one-time code that Levyrail shows them to the account's profile
  description, Levyrail reads the profile (`app.bsky.actor.getProfile`, public) and records the
  DID, and the person may then remove the code.
- **This connect is a new mechanism**: a one-time code with a 30-minute life needs a table with RLS
  and a two-tenant test (a migration by C1) and an ADR (or an ADR-011 amendment) before the
  connect PR. A DID connects to one org only.
- A handle change does not matter: the account is the DID.
- `scope_missing` cannot occur. Template §2 item 1's exception does not apply.

## 6. What the receipt says

Provider `bluesky`, check `connector_read`, the existing evidence fields only: `object_id` (the AT
URI), `posted_at` (`indexedAt`: for this provider, the time Bluesky first recorded the post), `failed` or `error`, `fetched_at`. No new receipt field and no
hash. The contract change is the provider value and the type → provider row; every code used is
already in the closed enums.

The receipt line, closed and derived from the type: "Bluesky shows a post with the approved text
on the account, first indexed after the execution token. Images and links were not compared."

## 7. Sandbox and policy

A sandbox key gets `422 sandbox_type_unsupported`. Default policy (ADR-008): `approval_required`.

## 8. Open decisions (needs maintainer approval)

- **D-b1: connect by a one-time code in the profile** (no credential stored). Proposal: yes. Open.
- **D-b2: `indexedAt` as the time, with the lag limit stated.** Proposal: yes. Open; the adapter uses `indexedAt` as §4 item 3 says, which does not decide the limit.
- **D-b3: first of this group to build?** Overtaken: the build order is the coordinator's (7780276991), Discord, Teams, WooCommerce, Telegram channel, then Bluesky; the adapter and the contract are built in that order, the connect waits for D-b1.

## 9. Tests (written first)

Template §5 items 1–10 (item 4 and item 9 read as "no credential exists"), and:

1. A PDS `cid` different from the AppView's is `ambiguous`.
2. A `createdAt` in an earlier second than the token with an `indexedAt` after it passes; a
   `createdAt` after it with an `indexedAt` in an earlier second than the token fails
   `object_older_than_token`; a post at the token's own millisecond passes.
3. A DID document pointing at a private address or redirecting is refused before any read.
4. The connect code is read once, expires after 30 minutes, and another DID's profile with the
   same code does not connect.
5. A SHA-256 of the post text that differs from the plan's `text_sha256` is `mismatch` on `text`.
6. A `did:web` with a path (`did:web:host:path`) is `422 invalid_payload`.
7. A record key of `.` or `..` is `invalid_plan`.
8. A truncated list, an unreadable token time, no plan, an item not found and an item not seen
   each end `unknown` with their own reason.

## 10. Runbook for the maintainer

`docs/runbook/bluesky.md`: a test account, an app password for the agent (never for Levyrail),
connecting with the profile code, a test post and what the receipt says, disconnecting.

## 11. Audit row

| Area    | Test evidence or interface                                                              | Remaining coverage                            | Audit risk                                                  |
| ------- | --------------------------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------- |
| Bluesky | `docs/connectors/bluesky.md`; `packages/connectors-verified/test/bluesky-*.test.ts`; C1 | `indexedAt` lag on the live AppView; DID SSRF | Low: no credential; the PDS host is customer-chosen (SSRF). |
