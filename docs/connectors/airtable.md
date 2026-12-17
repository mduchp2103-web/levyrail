# Connector: Airtable (create a record)

- Status: **Draft**: interface for the ops tracker, waiting for objections and the decisions of §8.
  No code before they are answered (hard rule 8).
- Owner: C2 (spec, adapter in `packages/connectors-verified`, runbook). C3: the receipt contract
  (template §4 step 4) and the connect routes. C1: the provider in the database and the stored
  base list with its prepare-time check and connect input (`need-migration`), and the worker's read (template §4 steps 3 and 7).
- Follows `docs/connectors/TEMPLATE.md` (headings of its §3, in order), builds on F1
  (`docs/debut/f1-connectors-spec.md` §2a, §4, §4a, §5) and F1c, and takes the lessons of
  `docs/connectors/woocommerce.md` (no time in the used-once key; no new evidence field).
- Facts about Airtable marked "to check" were read in Airtable's public documentation through
  search excerpts only (the developer site was not opened directly), or not at all. Each one is a
  test or a runbook step before the PR that relies on it. Nothing here was confirmed against a live
  base. **Unmarked statements about Airtable are the contract Levyrail wants, not facts about
  Airtable.**

## 1. What this is

Agencies keep client work (content calendars, lead lists, task boards) in Airtable, and agents add
rows there. Today Levyrail can approve that only as `http.request`, which ends `self_reported`.
This adds one `delegated` type whose result Levyrail checks by an independent read with the org's
own read-only credential:

| Type                     | Payload (closed, canonical JSON)                                                                                                                            | Estimate | The read that verifies it                                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------- |
| `airtable.create_record` | `base_id` (`app` + 14 letters or digits), `table_id` (`tbl` + 14), `primary_field_id` (`fld` + 14), `primary_value` (1–500, one line), `account` (optional) | `0`      | `GET /v0/{base_id}/{table_id}/{reported id}?returnFieldsByFieldId=true&fields[]={primary_field_id}` |

- The ids are Airtable's own ids, never names: a table or field name can be renamed by a person, an
  id cannot (to check: the id formats and whether `fields[]` takes a field id with
  `returnFieldsByFieldId`).
- `account` is optional: the org's only live account of that provider if absent (F1 §2); the beta
  has one account per provider (F1 §5), so an agency with several client workspaces uses **one
  token to which the person adds each base** (to check that a personal access token can hold
  several bases). **The account stores the list of base ids the person entered at connect** (at most
  50; a `need-migration` issue for C1, template §4 step 3). Prepare refuses a `base_id` that is not
  on that list with `422 invalid_payload` / `account_mismatch` (the guarded function of C1, as for
  the other connectors), and nothing is sent (hard rule 2). The worker re-checks the list before
  the read (F1 §5): a base that was removed from it meanwhile is `unknown` / `account_mismatch`
  and nothing is sent. Levyrail learns no base
  list from Airtable: listing bases needs a schema scope (to check), which §5 does not take. Airtable
  itself enforces the real grant at read time (§4 check 2).
- Not in the payload: any other field value, linked records, attachments. A second type
  (`airtable.update_record`) is a later PR with its own rows.
- The agent writes with **its own** Airtable token (delegated, F1 §1). Levyrail never writes.

## 2. Estimate and money

Nothing is spent (F1 §2a): the estimate is a declared `0` in the org's budget currency and no usage
row is written. Hard rule 7 is untouched. Airtable's own rate limit is not Levyrail's cost.

## 3. The flow

The existing routes: propose → policy → approval → execution token → the agent writes → the agent
reports (`POST /v1/actions/{id}/result`, with the record id (`rec` + 14) as `external_action_id`) →
the worker reads → receipt. No new route. No reported id: `unknown` / `reported_missing`.

## 4. What a read must prove (hard rule 6)

`VERIFIED` only if all of these hold. A failing check is `mismatch`; no usable answer is `unknown`,
never a pass and never a fail. The API is the `v0` path (to check that it is still the current one
at launch).

1. **Found.** The read by the reported record id (`rec` + 14; any other form is `unknown` /
   `malformed`) returns one record whose own `id` equals the reported one; `404` (to check) is
   `unknown` / `item_not_found` (a deleted record, or a record in another base or table; that the
   path binds both base and table is to check, because the answer carries no table id, and it is a
   test against the real API before launch); a body that is not one record is `unknown` /
   `malformed`.
2. **Belongs to the account.** The `base_id` is on the account's stored list (§1: refused at
   prepare, and re-checked before the read). The read goes to that base only. A base the token was not granted answers
   `403` or `404` (to check), which is `unknown` / `read_failed` or `item_not_found` by the rule at
   the end of this section.
3. **Made for this action.** `createdTime` is compared with the moment the execution token was
   issued, as the Slack read does (F1 §4a.1): at or after the token passes; in an **earlier second**
   it is `mismatch` / `object_older_than_token`; before the token but **inside the token's own
   second** is `unknown` / `same_second_as_token`, because the two clocks may differ. Airtable's
   resolution is to check (its examples show a time with a fractional second that may always be
   zero): if it is whole seconds, a record made in the same second as the token is
   `same_second_as_token` too, and the spec's limit is one second.
4. **What was approved.** The primary field's value, read by its field id, equals `primary_value`
   exactly, compared as Airtable returns it (to check: whether Airtable trims it). A field absent
   from `fields` (Airtable leaves empty cells out, to check) is `mismatch` / `title`, because the
   approved value is never empty; a value that is not a string (a number, a list, an object) is
   `unknown` / `malformed`, as Levyrail does not guess how other types are rendered (D-a3). A different string is `mismatch` / `title`.
5. **Used once.** The evidence key is `(org_id, "airtable", "<base_id>/<record id>")`
   (F1 §4a.3), without the table until it is checked that the request path binds the table (a
   record id is unique in its base, to check), and with **no time** in it (a record id never changes, and `createdTime` cannot be
   written by a client; both to check). A second action naming a record already verified is
   `mismatch` / `object_reused`.

A `401` or `403` is `unknown` / `no_credential` only when Airtable's error type says the token is
invalid or revoked (to check the type names); any other refusal, a base the token cannot reach
included, is `unknown` / `read_failed`. A token time that cannot be read is `unknown` /
`invalid_plan`. The port's own failures (time-out, 429, 5xx, cut or oversized answer) keep their
codes (F1 §4).

**Known limits, stated.** Without a schema scope Levyrail cannot confirm that `primary_field_id` is
the table's primary field or that it is single-line text: any field whose value comes back as a
string (long text, single select, email, URL, a text formula) is compared as a string, and the
agent can name any field. The approval shows the field id and value, and the receipt says only that
that field held that value. A person who adds a row by hand after the token, with the same primary
value, in the same table, makes the check pass: Levyrail proves a record with that value was made
there after the approval, not that the agent made it. Only the primary field is read: the other
fields the agent wrote are not checked, and the receipt says so. A table whose rows are made by an
automation inside Airtable proves nothing about the agent.

## 5. The credential and its scope

- **How the person gets it:** a personal access token, pasted (spec §6.6a, ADR-011), or OAuth
  (§6.6b, to check whether Airtable needs a reviewed integration for it). Which of the two ships
  first is D-a1.
- **Scope:** `data.records:read` only (it covers list and get record, per Airtable's scopes page, to check),
  on the one base or the few bases the person adds to the token. The adapter reads with `GET` only
  through `packages/bounded-http` (host allowlist `api.airtable.com`, to check; address pinning,
  one deadline, a size cap, no redirect).
- **Refusing a credential that can write.** A personal access token carries the scopes the person
  ticked. Whether Airtable lets a client list a token's scopes with `GET` (a user-info read such as
  `/v0/meta/whoami`, to check) decides whether Levyrail can prove a token is read-only. Where it
  cannot, template §2 item 1 says the store refuses it. Airtable is **not** one of the three
  providers exempted in `docs/audit/scope.md` §4 item 11. Adding it would need a new decision, a
  fourth entry in that item, and all five guards of template §2 item 1 (the fixed method-and-path
  allowlist, the CI test that goes red on a write or an unlisted path, the `core` gate, the
  scope.md entry and the sentence shown before connect). That is D-a2.
- **Missing scope:** `unknown` / `scope_missing`, no read is sent. Revoked connection: `unknown` /
  `no_credential`. OAuth refresh tokens stop the slice until ADR-011b applies (F1b §4.2).
- **Exception of the template §2 item 1:** does not apply unless D-a2 is decided that way.

## 6. What the receipt says

Provider `airtable`, check `connector_read`, **no new evidence field**: `object_id` is
`<base_id>/<record id>` (two ids of 17 characters and a slash: 35 characters, inside the 255 cap), `created_at` the record's `createdTime` with `Z`, `object_status` null (a record has no status), `matched_by` `reported`, and the
failing check in `failed` (`title`, `object_older_than_token`, `object_reused`). The primary value
and every other field value stay out of the evidence; the receipt says the rest of the record is
not checked.

Every code used in §4 and §5 (`item_not_found`, `malformed`, `account_mismatch`,
`object_older_than_token`, `same_second_as_token`, `scope_missing`, `no_credential`, `read_failed`,
`invalid_plan`, `reported_missing`, `title`, `object_reused`) is already in the closed enums of
`packages/contracts/src/api/receipt.ts` (to re-check when the contract PR is written), so the
contract change is the provider value `airtable` in `CONNECTOR_PROVIDERS` and the type entry in
`CONNECTOR_TYPE_PROVIDER` (C3, template §4 step 4). A new field or code would need an amendment
first (hard rule 8).

## 7. Sandbox and policy

A sandbox key proposing `airtable.create_record` gets `422 sandbox_type_unsupported` (ADR-014, spec
§4.16). The default policy's answer for the type is the same as for the F1c content types
(ADR-008): needs approval.

## 8. Decisions

- **D-a1: pasted token or OAuth first?** Proposal: a pasted personal access token for the launch,
  OAuth after launch. This holds only if D-a2 is answered below.
- **D-a2: a token whose scopes cannot be read with `GET`.** Proposal: not a new exemption. If
  Airtable offers no `GET` that lists a personal access token's scopes, `airtable.create_record`
  cannot reach `VERIFIED` with a pasted token, so D-a1 flips: OAuth first (its scopes are granted
  per integration and readable, to check), and the type is **not available at launch** unless the
  OAuth integration is ready. The alternative is the exemption described in §5, which needs its
  own decision. Airtable is first on the coordinator's drop list if time is short.
- **D-a3: the type of the primary field.** Proposal: a value that comes back as a string is compared as a string, and one that does not (a number, a
  list, an object) gives `unknown` / `malformed`; the connector does not guess how such a value is
  rendered. Without a schema read it cannot know the field is the primary one or single-line text:
  that is a stated limit (§4), not a refusal.
- **D-a4: the stored base list.** Proposal: the person enters the base ids on the connect page and
  the account row stores them; the migration is C1's (`need-migration`). The alternative, a schema
  scope to list bases, widens the credential for no gain.

## 9. Tests (written first)

The cases of template §5 over a fake Airtable that records every request
(`packages/connectors-verified/test/support/fake-airtable.ts`, pattern of `fake-shopify.ts`), then
the provider's own: an id given as a name refused at prepare; a base id not on the account's list
(`account_mismatch`, nothing sent); a record in another base or table (not found, against the real
API before launch); a `403` for a base the token cannot reach (`unknown` / `read_failed`); an empty
primary field and a different primary value (`mismatch` / `title`); a primary field that is a
number (`unknown` / `malformed`); a reported id not of the form `rec` + 14 (`unknown` /
`malformed`); a record deleted after the write (`unknown` / `item_not_found`); a
record made in an earlier second (`mismatch`), inside the token's second (`unknown` /
`same_second_as_token`) and after it (pass); a returned `id` that differs from the reported one
(`malformed`); the same record reported by two actions (`object_reused`); a scope read that cannot
be done with `GET` and a header (refused); a canary string in the primary value and in every other
field of the answer is absent from the evidence; two orgs and two bases in every tenant case.

## 10. Runbook

`docs/runbook/airtable-connect.md` (in Vietnamese with Airtable's English labels quoted, template
§6): the account and plan needed, creating the token, which scope to tick and which to leave off,
which base to add, where the token goes (the dashboard's connect page, never an environment
variable), a test with a base on a free plan (to check that one exists), revoking it, and what the author did
not check. Written in the PR that ships the connect button, not here.

## 11. Audit row

`docs/lev-001/test-matrix.md`, "Airtable": links to this spec, the adapter tests and the worker
test once they exist; "Remaining coverage" stays true until the worker test is in.
