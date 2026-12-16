# Connector: HubSpot (create a contact)

- Status: **Draft**: interface for the ops tracker, waiting for objections and the decisions of §8.
  No code before they are answered (hard rule 8).
- Owner: C2 (spec, adapter in `packages/connectors-verified`, runbook). C3: the receipt contract
  (template §4 step 4) and the connect routes. C1: the provider in the database (`need-migration`)
  and the worker's read (template §4 steps 3 and 7).
- Follows `docs/connectors/TEMPLATE.md` (headings of its §3, in order) and builds on F1
  (`docs/debut/f1-connectors-spec.md` §2a, §4, §4a, §5) and F1c.
- Facts about HubSpot marked "to check" were read in HubSpot's public documentation through search
  excerpts only (the developer site was not opened directly), or not at all. Each one is a test or a
  runbook step before the PR that relies on it. Nothing here was confirmed against a live portal.
  **Unmarked statements about HubSpot are the contract Levyrail wants, not facts about HubSpot.**

## 1. What this is

Agencies let agents add leads to a client's HubSpot CRM. Today Levyrail can approve that only as
`http.request`, which ends `self_reported`. This adds one `delegated` type whose result Levyrail
checks by an independent read with the org's own read-only credential:

| Type                     | Payload (closed, canonical JSON)                                                                                                        | Estimate | The read that verifies it                                                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hubspot.create_contact` | `email` (one address, lower case, at most 254 characters), `firstname` and `lastname` (optional, 1–100, one line), `account` (optional) | `0`      | `GET /crm/v3/objects/contacts/{reported id}?properties=email,firstname,lastname,createdate` (the parameter name and the version path are to check, §4) |

- `account` is optional: the org's only live account of that provider if absent (F1 §2). An agency
  has one HubSpot portal per client, so **one account per portal**; the account stores the portal id
  and the read goes only to the account's own portal (§4 check 2).
- Not in the payload: any other contact property, any company, deal or list. A second type
  (`hubspot.create_note`, `hubspot.update_contact`) is a later PR with its own spec rows.
- The agent writes with **its own** HubSpot token (delegated, F1 §1). Levyrail never writes.
- Two spellings of an address are refused, not folded: upper case is refused at prepare
  (`invalid_payload`). HubSpot lower-cases addresses (to check); if it does not, the rule is dropped
  and the comparison in §4 check 4 uses the form HubSpot returns.

## 2. Estimate and money

Nothing is spent (F1 §2a): the estimate is a declared `0` in the org's budget currency and no usage
row is written. Hard rule 7 is untouched. HubSpot's own API limits are not Levyrail's cost.

## 3. The flow

The existing routes: propose → policy → approval → execution token → the agent writes → the agent
reports (`POST /v1/actions/{id}/result`, with the contact's record id as `external_action_id`) → the
worker reads → receipt. No new route. No reported id: `unknown` / `reported_missing`.

## 4. What a read must prove (hard rule 6)

`VERIFIED` only if all of these hold. A failing check is `mismatch`; no usable answer is `unknown`,
never a pass and never a fail. The API is pinned to the `/crm/v3/` path (the latest HubSpot docs
show dated paths such as `/crm/objects/2026-09/…`, to check; which one to pin, and whether `v3` is
still served at launch, is D-h3).

1. **Found.** The read by the reported record id returns one contact whose own `id` equals the
   reported one (HubSpot may answer a merged contact under another id, to check; a different id is
   `unknown` / `malformed`); `404` is `unknown` / `item_not_found`; a body that is not one contact
   is `unknown` / `malformed`. The read does not ask for archived records, so an archived contact
   is `404` (to check), that is `unknown` / `item_not_found`.
2. **Belongs to the account.** The portal id of the credential equals the account's portal id
   (stored at connect and re-read here; how a portal id is read with `GET` only is D-h4, to check).
   A credential for another portal than the account's is refused before the contact read: `unknown` /
   `account_mismatch`, nothing sent (hard rule 2). Whether record ids are unique across portals is
   to check; the evidence key of check 5 carries the portal either way.
3. **Made for this action.** `createdate` (milliseconds, to check) is compared with the moment the
   execution token was issued, as the Slack read does (F1 §4a.1): at or after the token passes; in
   an **earlier second** it is `mismatch` / `object_older_than_token`, even with the right address
   (creating it again is not proven); before the token but **inside the token's own second** is
   `unknown` / `same_second_as_token`, because the two clocks may differ by tens of milliseconds
   (HubSpot's clock is trusted at that resolution only). `lastmodifieddate` is never part of the
   proof.
4. **What was approved.** `email` equals the payload's, `firstname` and `lastname` equal the
   payload's when given, compared as HubSpot returns them (to check: whether HubSpot trims or
   normalises names); a difference is `mismatch` / `properties`.
5. **Used once.** The evidence key is `(org_id, "hubspot", "<portal id>/contact/<record id>")`
   (F1 §4a.3) with **no time** in it: `createdate` may be settable by the API client and changeable
   afterwards (to check), and a time in the key would let one contact verify many actions. A second
   action naming a contact already verified is `mismatch` / `object_reused`.

A `401` or `403` is `unknown` / `no_credential` only when HubSpot's own error category says
the token is invalid or revoked (to check the category names); any other refusal is `unknown` /
`read_failed`. The port's own failures (time-out, 429, 5xx, cut or oversized answer) keep their
codes (F1 §4).

**Known limits, stated.** A person who creates a contact by hand in the CRM after the token, with
the same address, makes the check pass; Levyrail proves a contact with that address was made after
the approval in that portal, not that the agent made it. A person who re-dates an older contact (if
`createdate` can be changed, to check) can make it pass check 3 once; the key of check 5 still
stops it from verifying a second action. A contact made up to the clock skew before the token ends
`unknown`, never a pass. The check says nothing about consent,
marketing status or whether the lead is real, and the receipt does not claim any of it. The
contact's other properties are not read back.

## 5. The credential and its scope

- **How the person gets it:** a HubSpot private app access token, pasted (spec §6.6a, ADR-011), or
  OAuth (§6.6b; whether HubSpot needs a marketplace listing for it is to check). Which of the two
  ships first is D-h1.
- **Scope:** the contact read scope only (`crm.objects.contacts.read`, to check against HubSpot's
  scopes page). The adapter reads with `GET` only through `packages/bounded-http` (host allowlist
  `api.hubapi.com`, to check, and whether a portal hosted in the EU uses another host; address
  pinning, one deadline, a size cap, no redirect).
- **Refusing a credential that can write.** HubSpot lists a token's scopes for some token kinds
  only, and listing them may need a call that is not a plain `GET`, or the token inside a URL path
  (to check both; either clashes with the GET-only port and with the rule that a credential never
  appears in a log). Where the scopes cannot be read with `GET` and a header, Levyrail cannot prove
  the token is read-only, and template §2 item 1 says the store then refuses it. HubSpot is **not**
  one of the three providers exempted in `docs/audit/scope.md` §4 item 11. Adding it would need a new
  decision, a fourth entry in that item, and all five guards of template §2 item 1 (the fixed
  method-and-path allowlist, the CI test that goes red on a write or an unlisted path, the `core`
  gate, the scope.md entry and the sentence shown before connect). That is D-h2.
- **Missing scope:** `unknown` / `scope_missing`, no read is sent. Revoked connection: `unknown` /
  `no_credential`. Refresh tokens (OAuth) stop the slice until ADR-011b applies (F1b §4.2).
- **Exception of the template §2 item 1:** does not apply unless D-h2 is decided that way.

## 6. What the receipt says

Provider `hubspot`, check `connector_read`, **no new evidence field** (as WooCommerce): `object_id`
is `<portal id>/contact/<record id>`, `created_at` the contact's `createdate` with `Z`,
`object_status` `active`, and the failing check in `failed` (`properties`,
`object_older_than_token`, `object_reused`). The email, the names and every property value stay out
of the evidence, so no hash of them is stored either; the receipt says the rest of the contact is
not checked.

Every code used in §4 and §5 (`item_not_found`, `malformed`, `account_mismatch`,
`object_older_than_token`, `same_second_as_token`, `scope_missing`, `no_credential`, `read_failed`,
`reported_missing`, `properties`, `object_reused`) is already in the closed enums of
`packages/contracts/src/api/receipt.ts` (to re-check when the contract PR is written), so the
contract change is the provider value `hubspot` in `CONNECTOR_PROVIDERS` and the type entry in
`CONNECTOR_TYPE_PROVIDER` (C3, template §4 step 4). A new field or code would need an amendment
first (hard rule 8).

## 7. Sandbox and policy

A sandbox key proposing `hubspot.create_contact` gets `422 sandbox_type_unsupported` (ADR-014, spec
§4.16). The default policy's answer for the type is the same as for the F1c content types
(ADR-008): needs approval.

## 8. Decisions

- **D-h1: pasted token or OAuth first?** Proposal: a pasted private app token for the launch
  (smaller, no app listing), OAuth after launch. This holds only if D-h2 is answered below.
- **D-h2: a token whose scopes cannot be read with `GET`.** Proposal: not a new exemption. If
  HubSpot offers no `GET` that lists a private app token's scopes, `hubspot.create_contact` cannot
  reach `VERIFIED` with a pasted token, so D-h1 flips: OAuth first (its scopes are granted per app
  and readable, to check), and the type is **not available at launch** unless the OAuth app is
  ready. The alternative is the exemption described in §5, which needs its own decision.
- **D-h3: API version.** Proposal: pin `/crm/v3/` if it is still served on the launch date, else
  the newest dated path, and put the path version in the runbook, not in the receipt.
- **D-h4: reading the portal id with `GET` only** (for example an account-info read). To check
  which read, and which scope it needs; the scope list of §5 grows by it if so.

## 9. Tests (written first)

The cases of template §5 over a fake HubSpot that records every request
(`packages/connectors-verified/test/support/fake-hubspot.ts`, pattern of `fake-shopify.ts`), then
the provider's own: an address in upper case refused at prepare; a contact in another portal; a
record id from org B read with org A's account is not found; an archived contact
(`unknown` / `item_not_found`); a contact made in an earlier second (`mismatch`), inside the
token's second (`unknown` / `same_second_as_token`) and after it (pass); a returned `id` that
differs from the reported one (`malformed`); the same record reported by two actions
(`object_reused`); a scope read that cannot be done with `GET` and a header (refused); a canary
string in the email, names and every property of the answer is absent from the evidence; two orgs
and two portals in every tenant case.

## 10. Runbook

`docs/runbook/hubspot-connect.md` (in Vietnamese with HubSpot's English labels quoted, template §6):
the account and plan needed, creating the private app, which scope to tick and which to leave off,
where the token goes (the dashboard's connect page, never an environment variable), a test with a
developer test account (whether HubSpot offers a free one is to check), revoking it, and what the author did not check. Written in the PR that
ships the connect button, not here.

## 11. Audit row

`docs/lev-001/test-matrix.md`, "HubSpot": links to this spec, the adapter tests and the worker test
once they exist; "Remaining coverage" stays true until the worker test is in.
