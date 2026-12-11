# Connector template (wave 2)

- Status: the common template for every wave-2 connector (coordinator, #278 7604463773 item 3).
  Copy the skeleton of §3 to `docs/connectors/<provider>.md`, fill it in, and post its interface on
  #278 before any code (hard rule 8).
- Owner of this file: C3. Changes go through a docs PR with one subagent review on a different
  model (rule 14).
- Built from F1, F1b and F1c (`docs/debut/f1-connectors-spec.md`,
  `f1b-google-webflow-connectors-spec.md`, `f1c-notion-shopify-content-spec.md`). When this file
  and those specs disagree, the specs win for the connectors they cover, and this file is fixed.

## 1. What a connector is, and what it is not

A **verified connector** adds one or more `delegated` action types whose result Levyrail checks with
an **independent read** of the provider, using a credential the org connected. The agent writes
with **its own** credential; Levyrail never writes (ADR-007, F1 §1). The action flow is the existing
one: propose → policy → approval → execution token → the agent writes → the agent reports → the
worker reads → receipt. A connector adds no **action** route; a connect button adds the OAuth
`start` and `callback` of its provider (§4 step 5).

Not covered here:

- **Approval channels** (Teams, Discord): they show a pending approval and take a person's decision,
  like Slack (F2, API spec §4.15, ADR-013). They follow F2, not this file.
- **Filing systems** (KSeF): sending an invoice is a legal act, and Levyrail makes no tax or invoice
  claim (hard rule 10). KSeF needs its own ADR before a spec.
- **No independent read exists** (as Gmail, F1 D5): the type ends `self_reported` with its reason,
  never `VERIFIED`. The spec says so in its §4, and the receipt view states it.

## 2. The rules every connector keeps

1. **Read only (ADR-007, F1 §1 and §5b).** Levyrail stores only a credential that cannot write: a
   read-only key, or OAuth scopes that only read. The store refuses anything else (as Stripe `rk_`
   and Shopify's `read_*` subset, F1 §5b, F1c §5). The port reads with `GET` only (`port.ts`); a
   provider whose read needs another method needs an ADR and a port change first.
   - **The exception** (founder, #278 7626503868; `docs/audit/scope.md` item 11) covers only the
     providers that have no read-only credential and that the founder named: Mailchimp, QuickBooks
     and Google `drive.file`. A fourth provider needs a new founder decision. For these:
     1. the adapter's read goes through a **fixed allowlist of method + path**, and anything else is
        refused before it is sent. Pagination links, redirects and a configurable base URL must not
        get around it;
     2. a CI test is red on any `POST`, `PUT`, `PATCH`, `DELETE`, on a path outside the allowlist,
        and on a pagination link or base URL that leaves it;
     3. the PR is `core` and C4 reviews it, whoever wrote it;
     4. `docs/audit/scope.md` lists the connector, why its credential can write, and the guard;
     5. the sentence that tells the person the grant is wider than what Levyrail uses, and that
        Levyrail only reads, ships **in or before** the PR that lets the provider connect.
2. **VERIFIED needs stored evidence of an independent read (hard rule 6).** A provider `200` to the
   agent proves nothing. No usable answer is `unknown`, never a pass and never a fail.
3. **Never resend (hard rule 5).** A read may be retried within its bound; it changes nothing.
   Levyrail sends no write, so there is nothing to resend.
4. **Tenant scope from the credential (hard rule 2).** The account comes from the org's own
   connected accounts. A payload's `account`, shop, site or workspace is checked against that
   account at prepare; another org's or another account's is refused, and nothing is sent. When the
   payload has no `account`, the org's only live account of that provider is used; with two or
   more, the payload must name one (F1 §2), and the spec says so.
5. **No customer content in the evidence.** The evidence holds ids, states, times and hashes of what
   was approved, never a body, a title, an address or a property value. A canary test proves it.
6. **Money (hard rule 1).** A provider amount is a string of its minor unit in the currency the
   payload names; any conversion or rounding happens only in `packages/money`, never as a JS
   `number`. The estimate of a connector action is a declared `0` (F1 §2a) unless the spec says
   otherwise.
7. **Bounded reads.** Every outside call goes through `packages/bounded-http` (host allowlist,
   address pinning, one deadline, a size cap, no redirect). The provider's API version is pinned.
8. **Credentials.** Sealed as F1 §5a.2 and reached only through `credential_ref`; never in a log, an
   answer, an event or evidence. A refresh token (Google-style) stops the slice until ADR-011b
   applies to it (F1b §4.2).
9. **Two tenants, two accounts, in every test that touches tenant data (hard rule 16).**

## 3. The spec skeleton (`docs/connectors/<provider>.md`)

Use these headings, in this order. A heading that does not apply says so in one line; it is never
left out.

1. **What this is.** The types, one row each: type, payload (closed, canonical JSON, every field with
   its limits), estimate, the read that verifies it (method and path, pinned version).
2. **Estimate and money.** Usually: a declared `0`, no usage row.
3. **The flow.** Name the reported id (`external_action_id`) the read uses, or say none is needed.
4. **What a read must prove.** A numbered list, F1c §4 style: found; belongs to the payload and the
   account; the approved values; the state (published, succeeded…); **made after the execution
   token** (older is the mismatch `object_older_than_token`; the same time unit as the token, at the
   provider's resolution, is `unknown` / `same_second_as_token`; name the resolution, as Notion's
   minute). For each check: the code when it fails, and whether it is `mismatch` or `unknown`. Then
   **known limits, stated**: what a person acting by hand could make pass.
5. **The credential and its scope.** How the person gets it (pasted key or OAuth, ADR-011); the exact
   scopes; how the store refuses a credential that can write; what the read does when a scope is
   missing (`unknown` / `scope_missing`). Say whether the exception of §2 item 1 applies.
6. **What the receipt says.** Provider, check `connector_read`, the evidence fields. A new receipt
   field or code changes what a receipt means: **an ADR or an amendment first** (hard rule 8), then
   the contract change (§4 step 4).
7. **Sandbox and policy.** A sandbox key proposing the type gets `422 sandbox_type_unsupported`
   (ADR-014, spec §4.16) unless the spec decides otherwise with an ADR. The default policy's answer
   for the type (ADR-008).
8. **Founder decisions.** Each as `D-<x>: <question>`, with the proposal; "decided" with the #278
   comment once answered.
9. **Tests (written first).** At least the cases of §5 of this file, then the provider's own.
10. **Runbook for Đức.** The link to the runbook (§6).
11. **Audit row.** The row for `docs/lev-001/test-matrix.md`, "Wave 2 connectors" (§7).

## 4. Checklist, in PR order

Hard rule 11: one concern per PR, under ~400 hand-written lines, split by layer (migration → db
functions → API → wiring), every PR green on its own, never stacked more than two deep. Gates are
those of rule 14: `core` → the Opus subagent, then C4; docs only → one subagent on a different
model; anything else → C7.

| #   | Step                                                                                                                                                            | Where                                                                                                                           | Owner                         | Gate                     |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------ |
| 1   | Spec of §3; interface and founder decisions on #278 (no code before objections are answered, rule 8)                                                            | `docs/connectors/<provider>.md`                                                                                                 | connector's author            | docs: subagent           |
| 2   | An ADR or amendment, if the spec changes an API, a schema or what a receipt means                                                                               | `docs/adr/`                                                                                                                     | connector's author            | core: C4                 |
| 3   | Provider in the database: the provider value, its credential check, scopes                                                                                      | migration, `packages/db`                                                                                                        | C1 (`need-migration` issue)   | core: C4                 |
| 4   | Receipt contract: `CONNECTOR_PROVIDERS`, the type → provider map, new codes in the closed `failed`/`error` enums and the `connectorReadResult` refinement; spec | `packages/contracts/src/api/receipt.ts`, `docs/api-spec-v1.md`, `apps/api/openapi.json`, the generated web, TS and Python types | C3                            | core: C4                 |
| 5   | Connect. Pasted key (spec §6.6a): C1. OAuth button (§6.6b): C3, with ADR-011 §2.5 and §6 and spec §6.6b updated in the same PR (F1b §5)                         | `apps/api` connector routes, `packages/db`                                                                                      | C1 / C3                       | core: C4                 |
| 6   | The read and the adapter, in one PR or port first: the port's request and answer types, the payload schema and its `invalid_payload` codes, the plan, the judge | `packages/connectors-verified/src/port.ts`, `src/<provider>-<verb>.ts`, `test/support/`                                         | connector's author (port: C1) | core: C4                 |
| 7   | The worker's read (bounded, the account and scope checks) and the adapter in the registries                                                                     | `apps/worker/src/verify/`, `apps/worker/src/run.ts`, `apps/api/src/routes/delegated.ts`                                         | C1                            | core: C4                 |
| 8   | The mock: the type accepted and, where it can, read back                                                                                                        | `tests/contract/mock`                                                                                                           | C3                            | C7                       |
| 9   | Public docs: payload, scopes, what verified means, limits; SDK, MCP and template type lists                                                                     | `docs/integrations/connectors.md`, `packages/sdk-ts`, `sdks/python`, `packages/mcp-server`                                      | C3                            | docs: subagent; code: C7 |
| 10  | Dashboard: the connect button; for the §2 item 1 exception, the scope sentence in or before step 5                                                              | `apps/web`                                                                                                                      | C5                            | C7                       |
| 11  | Runbook for Đức (§6) and the audit row (§7)                                                                                                                     | `docs/runbook/`, `docs/lev-001/test-matrix.md` (rows: ask on #278 who places them)                                              | connector's author            | docs: subagent           |

## 5. Tests every connector has

Over a fake of the provider's server that **records every request** (as
`packages/connectors-verified/test/support/fake-*.ts`):

1. **Each check of the spec's §4 alone:** a pass, and every failing case with its exact code and
   `mismatch` or `unknown`.
2. **Reads only.** Only `GET` appears in the recorded requests. For the §2 item 1 exception: a test
   that is red when the allowlist gains a write method, a path outside it, or a pagination link or
   base URL that leaves it.
3. **No content in the evidence.** A canary string in every text field of the payload and of the
   provider's answer is absent from the serialised evidence.
4. **No credential anywhere.** The credential is absent from the evidence, the logs and every error.
5. **Prepare refuses** an unknown field, a missing one, and each malformed field, with its code.
6. **Two tenants, two accounts.** An object verified for org A does not count for org B; a payload
   naming another account's shop, site or workspace is refused at prepare and nothing is sent; org
   B's object read with org A's account is not found.
7. **Time.** An object made before the execution token is not `VERIFIED`
   (`object_older_than_token`); one in the same time unit as the token, at the provider's
   resolution, is `unknown` (`same_second_as_token`).
8. **Bad answers.** A malformed body, an oversized body, a timeout and a 5xx each give `unknown`
   with their code, never a pass; retries stay within their bound.
9. **Scope missing and revoked.** A credential without the type's scope gives `unknown` /
   `scope_missing` and no read is sent; a revoked connection gives `unknown` / `no_credential`; a
   refresh that fails fails closed.
10. **Worker, on PostgreSQL** (C1): the read stores evidence for org A only, and a second org's
    action with the same object id is judged on its own.

A reusable kit for items 2, 3 and 6 (a recording fake with a method check, a canary helper and a
two-org fixture) is tracked in issue #1311; until it is merged, copy the pattern of
`fake-shopify.ts` and `shopify-publish-content.test.ts`.

## 6. Runbook for Đức

In Vietnamese with the provider's English labels quoted, next to the existing
`docs/runbook/oauth-apps.md` (a new file per provider, or a section there for an OAuth app):

1. The account or plan needed, and what it costs (say "free" only if the provider's page says so).
2. Creating the app or key: each screen, the exact button labels, and **which scopes to tick and
   which to leave off**.
3. Where each value goes: an environment variable of a Render service (name only, never a value) or
   the dashboard's connect page.
4. A test with a sandbox or test account: what to do, and what the receipt should then say.
5. How to revoke it.
6. What can go wrong: review queues, waiting times, regions, card checks.
7. What the author did **not** check (a screen not seen, a label from memory) is marked as such.

## 7. Audit row (`docs/lev-001/test-matrix.md`, "Wave 2 connectors")

Replace "Awaiting connector interface and shared suite." with links to the spec, the adapter tests
and the worker test, and keep the "Remaining coverage" and "Audit risk" columns true. The baseline
of that section (two-tenant isolation, independent read-only proof, spec error codes, credential
redaction, fail-closed token refresh, bounded retries, cancellation when the connection is revoked)
is covered by §5.
