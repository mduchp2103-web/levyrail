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

## 1. What this is

Agencies let agents add leads to a client's HubSpot CRM. Today Levyrail can approve that only as
`http.request`, which ends `self_reported`. This adds one `delegated` type whose result Levyrail
checks by an independent read with the org's own read-only credential:

| Type                     | Payload (closed, canonical JSON)                                                                                                        | Estimate | The read that verifies it                                                                                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `hubspot.create_contact` | `email` (one address, lower case, at most 254 characters), `firstname` and `lastname` (optional, 1–100, one line), `account` (optional) | `0`      | `GET /crm/v3/objects/contacts/{reported id}?properties=email,firstname,lastname,createdate` (the version path is pinned, §4) |

- `account` is optional: the org's only live account of that provider if absent (F1 §2). An agency
  has one HubSpot portal per client, so **one account per portal**; the account stores the portal id
  and the read goes only to the account's own portal (§4 check 2).
- Not in the payload: any other contact property, any company, deal or list. A second type
  (`hubspot.create_note`, `hubspot.update_contact`) is a later PR with its own spec rows.
- The agent writes with **its own** HubSpot token (delegated, F1 §1). Levyrail never writes.
- Two spellings of an address are refused, not folded: upper case is `invalid_payload` / `email`
  (HubSpot lower-cases addresses, to check; the comparison in §4 check 4 uses the lower-case form
  of what HubSpot returns).

## 2. Estimate and money

Nothing is spent (F1 §2a): the estimate is a declared `0` in the org's budget currency and no usage
row is written. Hard rule 7 is untouched. HubSpot's own API limits are not Levyrail's cost.

## 3. The flow

The existing routes: propose → policy → approval → execution token → the agent writes → the agent
reports (`POST /v1/actions/{id}/result`, with the contact's record id as `external_action_id`) → the
worker reads → receipt. No new route. No reported id: `unknown` / `reported_missing`.

## 4. What a read must prove (hard rule 6)

`VERIFIED` only if all of these hold. A failing check is `mismatch`; no usable answer is `unknown`,
never a pass and never a fail. The API is pinned to the `/crm/v3/` path (the latest HubSpot docs show
dated paths such as `/crm/objects/2026-09/…`; which one to pin, and whether `v3` is still served
at launch, is D-h3).

1. **Found.** The read by the reported record id returns one contact; `404` is `unknown` /
   `item_not_found`; a body that is not one contact is `unknown` / `malformed`.
2. **Belongs to the account.** The portal id of the credential equals the account's portal id (read
   once at connect and re-read here, how: D-h2, to check). Another portal's contact id finds nothing
   in this portal (`item_not_found`); a credential for another portal than the account's is refused
   before any read (`account_mismatch`, hard rule 2).
3. **Made for this action.** `createdate` is after the execution token, by the millisecond HubSpot
   returns; the same instant is `unknown` / `same_second_as_token` at the token's resolution (the
   same rule as F1 §4a.1). A contact older than the token is `mismatch` / `object_older_than_token`
   even with the right address: creating it again is not proven. `lastmodifieddate` is never part
   of the proof.
4. **What was approved.** `email` equals the payload's (`email`); `firstname` and `lastname` equal
   the payload's when given (`properties`); the contact is not archived (`status`; the read asks for
   live records only, to check).
5. **Used once.** The evidence key is `(org_id, provider, record id)` with a value that never moves
   after the write, `<record id>@<createdate>` (F1 §4a.3). The same contact reported by two actions
   cannot verify both.

**Known limits, stated.** A person who creates a contact by hand in the CRM after the token, with
the same address, makes the check pass; Levyrail proves a contact with that address was made after
the approval in that portal, not that the agent made it. The check says nothing about consent,
marketing status or whether the lead is real, and the receipt does not claim any of it. The
contact's other properties are not read back.

## 5. The credential and its scope

- **How the person gets it:** a HubSpot private app access token, pasted (spec §6.6a, ADR-011), or
  OAuth (§6.6b) once the product has a listed app. Which of the two ships first is D-h1.
- **Scope:** the contact read scope only (`crm.objects.contacts.read`, to check against HubSpot's
  scopes page). The adapter reads with `GET` only through `packages/bounded-http` (host allowlist
  `api.hubapi.com`, address pinning, one deadline, a size cap, no redirect).
- **Refusing a credential that can write.** HubSpot lists a token's scopes for some token kinds
  only (to check which). Where the scopes cannot be read, Levyrail cannot prove the token is
  read-only, and §2 item 1 of the template says the store then refuses it. HubSpot is **not** one
  of the three providers the founder exempted (`docs/audit/scope.md` item 11), so a token that may
  also write needs a new decision: that is D-h2, and it blocks the connect PR, not the spec.
- **Missing scope:** `unknown` / `scope_missing`, no read is sent. Revoked connection: `unknown` /
  `no_credential`. Refresh tokens (OAuth) stop the slice until ADR-011b applies (F1b §4.2).
- **Exception of the template §2 item 1:** does not apply unless D-h2 is answered "token may write".

## 6. What the receipt says

Provider `hubspot`, check `connector_read`, evidence fields: the record id, the portal id, the
`createdate`, a hash of the approved email (never the address, the name or any property value; hard
rule and template §2 item 5), the scope seen, the API path version. The receipt says the body of the
contact beyond the email and names is not checked. Every code used in §4 and §5 (`item_not_found`, `malformed`, `reported_missing`,
`account_mismatch`, `object_older_than_token`, `same_second_as_token`, `scope_missing`,
`no_credential`) is already in the closed enums of `packages/contracts/src/api/receipt.ts`, so the
contract change is the provider value `hubspot` in `CONNECTOR_PROVIDERS` and the type entry in
`CONNECTOR_TYPE_PROVIDER` (C3, template §4 step 4). A new code would need an amendment first.

## 7. Sandbox and policy

A sandbox key proposing `hubspot.create_contact` gets `422 sandbox_type_unsupported` (ADR-014, spec
§4.16). The default policy's answer for the type is the same as for the F1c content types
(ADR-008): needs approval.

## 8. Decisions

- **D-h1: pasted token or OAuth first?** Proposal: pasted private app token for the launch
  (smaller, no app listing), OAuth after launch.
- **D-h2: a token whose scopes cannot be read.** Proposal: connect only a token whose scopes
  HubSpot lets us list and refuse any with a write scope; if HubSpot offers no such list for private
  app tokens, use OAuth first (D-h1 flips) because OAuth scopes are granted per app and are
  readable. Not a new exemption.
- **D-h3: API version.** Proposal: pin `/crm/v3/` if it is still served on the launch date, else the
  newest dated path, and say so in the receipt's evidence.

## 9. Tests (written first)

The cases of template §5 over a fake HubSpot that records every request
(`packages/connectors-verified/test/support/fake-hubspot.ts`, pattern of `fake-shopify.ts`), then
the provider's own: an address in upper case refused at prepare; a contact in another portal; a
record id from org B read with org A's account is not found; an archived contact; a contact with
`createdate` before and at the token; the same record reported by two actions (used once); a
canary string in the email, names and every property of the answer is absent from the evidence;
two orgs and two portals in every tenant case.

## 10. Runbook

`docs/runbook/hubspot-connect.md` (in Vietnamese with HubSpot's English labels quoted, template §6):
the account and plan needed, creating the private app, which scope to tick and which to leave off,
where the token goes (the dashboard's connect page, never an environment variable), a test with a
free developer test account, revoking it, and what the author did not check. Written in the PR that
ships the connect button, not here.

## 11. Audit row

`docs/lev-001/test-matrix.md`, "HubSpot": links to this spec, the adapter tests and the worker test
once they exist; "Remaining coverage" stays true until the worker test is in.
