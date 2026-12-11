# Connector template (wave 2)

- Status: the common template for every wave-2 connector (coordinator, #278 7604463773 item 3).
  Copy the skeleton of §3 to `docs/connectors/<provider>.md`, fill it in, and post its interface on
  #278 before any code (hard rule 8).
- Owner of this file: C3. Changes go through a PR with one subagent review (docs only).
- Built from F1, F1b and F1c (`docs/debut/f1-connectors-spec.md`,
  `f1b-google-webflow-connectors-spec.md`, `f1c-notion-shopify-content-spec.md`). When this file
  and those specs disagree, the specs win for the connectors they cover, and this file is fixed.

## 1. What a connector is, and what it is not

A **verified connector** adds one or more `delegated` action types whose result Levyrail checks with
an **independent read** of the provider, using a credential the org connected. The agent writes
with **its own** credential; Levyrail never writes (ADR-007, F1 §1). The flow is the existing one:
propose → policy → approval → execution token → the agent writes → the agent reports → the worker
reads → receipt. A connector adds **no route**.

Not covered here:

- **Approval channels** (Teams, Discord): they show a pending approval and take a person's decision,
  like Slack (F2, §4.15 of the API spec, ADR-013). They follow F2, not this file.
- **Filing systems** (KSeF): sending an invoice is a legal act and Levyrail makes no tax or invoice
  claim (hard rule 10). KSeF needs its own ADR before a spec.

## 2. The rules every connector keeps

1. **Read only (hard rule 10).** Levyrail stores only a credential that cannot write: a read-only
   key, or OAuth scopes that only read. The store refuses anything else (as Stripe `rk_`, Shopify's
   `read_*` subset, F1 §5b).
   - **The exception** (founder, #278 7626503868), only where the provider has no read-only
     credential (today: Mailchimp, QuickBooks, Google `drive.file`):
     1. the adapter's read goes through a **fixed allowlist of method + path**, and anything else is
        refused before it is sent;
     2. a CI test is red on any `POST`, `PUT`, `PATCH`, `DELETE` or path outside the allowlist;
     3. the PR is `core` and C4 reviews it, whoever wrote it;
     4. `docs/audit/scope.md` lists the connector, why its credential can write, and the guard;
     5. the connect page tells the person that the grant is wider than what Levyrail uses, and that
        Levyrail only reads.
2. **VERIFIED needs stored evidence of an independent read (hard rule 6).** A provider `200` to the
   agent proves nothing. No usable answer is `unknown`, never a pass and never a fail.
3. **Never resend (hard rule 5).** A read may be retried; it changes nothing. Levyrail sends no
   write, so there is nothing to resend.
4. **Tenant scope from the credential (hard rule 2).** The account comes from the org's own
   connected accounts. A payload's `account`, shop, site or workspace is checked against that
   account at prepare; another org's or another account's is refused, and nothing is sent.
5. **No customer content in the evidence.** The evidence holds ids, states, times and hashes of what
   was approved, never a body, a title, an address or a property value. A canary test proves it.
6. **Money (hard rule 1).** An amount is a string of the provider's minor unit, read into `bigint`;
   never a JS `number`. The estimate of a connector action is a declared `0` (F1 §2a) unless the
   spec says otherwise; then the money rules of `packages/money` apply.
7. **Bounded reads.** Every outside call goes through `packages/bounded-http` (host allowlist,
   address pinning, one deadline, a size cap, no redirect). A provider version is pinned.
8. **Two tenants, two accounts, in every test that touches tenant data (hard rule 16).**

## 3. The spec skeleton (`docs/connectors/<provider>.md`)

Use these headings, in this order. A heading that does not apply says so in one line; it is never
left out.

1. **What this is.** The types, one row each: type, payload (closed, canonical JSON, every field with
   its limits), estimate, the read that verifies it (method and path, pinned version).
2. **Estimate and money.** Usually: a declared `0`, no usage row.
3. **The flow.** Name the reported id (`external_action_id`) the read uses, or say none is needed.
4. **What a read must prove.** A numbered list, F1c §4 style: found; belongs to the payload and the
   account; the approved values; the state (published, succeeded…); **made after the execution
   token** (an object older than the token is `object_older_than_token`). For each check: the code
   when it fails, and whether it is `mismatch` or `unknown`. Then **known limits, stated**: what a
   person acting by hand could make pass.
5. **The credential and its scope.** How the person gets it (pasted key or OAuth, ADR-011); the exact
   scopes; how the store refuses a credential that can write; what the read does when a scope is
   missing (`unknown` / `scope_missing`). Say whether the exception of §2 item 1 applies.
6. **What the receipt says.** Provider, check `connector_read`, the evidence fields. A new receipt
   field or code changes the receipt's meaning: it needs a contract change (C3) and C4's gate.
7. **Founder decisions.** Each as `D-<x>: <question>`, with the proposal; "decided" with the #278
   comment once answered.
8. **Tests (written first).** At least the cases of §5 of this file, then the provider's own.
9. **Runbook for Đức.** The link to `docs/runbook/connectors/<provider>.md` (§6).
10. **Audit row.** The row for `docs/lev-001/test-matrix.md`, "Wave 2 connectors" (§7).

## 4. Checklist, in PR order (hard rule 11: one concern per PR)

| #   | Step                                                                                                                                 | Where                                                                          | Owner                          | Gate                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | ------------------------------ | ----------------------- |
| 1   | Spec of §3, interface posted on #278; founder decisions asked                                                                        | `docs/connectors/<provider>.md`                                                | connector's author             | objections on #278      |
| 2   | Provider in the database: the provider value, its credential check (read-only or the allowlisted exception), scopes                  | migration, `packages/db`                                                       | C1 (or `need-migration` issue) | core: C4                |
| 3   | Connect: pasted key (spec §6.6a) or OAuth connect (§6.6b, ADR-011); the credential check at connect                                  | `apps/api` connector routes, `packages/db`                                     | C1 / C2                        | core: C4                |
| 4   | Receipt contract: the provider in `CONNECTOR_PROVIDERS`, each type in the type → provider map, any new reason code; spec and OpenAPI | `packages/contracts/src/api/receipt.ts`, `docs/api-spec-v1.md`, `apps/api/src` | C3                             | core: C4                |
| 5   | Adapter: payload schema and its `invalid_payload` codes, the plan, the judge; pure, over a fake server                               | `packages/connectors-verified/src/<provider>-<verb>.ts`, `test/support/`       | connector's author             | core (an external read) |
| 6   | The read: the port's request and answer types, the bounded read, the account and scope checks                                        | `packages/connectors-verified/src/port.ts`, `apps/worker/src/verify/`          | C1                             | core: C4                |
| 7   | The adapter in the registries, so a proposal is accepted and the worker reads it                                                     | `apps/api/src/routes/delegated.ts`, `apps/worker/src/run.ts`                   | C1                             | core: C4                |
| 8   | Public docs: the payload, the scopes, what verified means, the limits                                                                | `docs/integrations/connectors.md`                                              | C3                             | C7 (docs)               |
| 9   | Dashboard: connect button, the scope sentence of §2 item 1.5 where it applies                                                        | `apps/web`                                                                     | C5                             | C7                      |
| 10  | Runbook for Đức (§6) and the audit row (§7)                                                                                          | `docs/runbook/connectors/`, `docs/lev-001/test-matrix.md`                      | connector's author             | with step 1 or 8        |

Steps 2–7 are `core` (contracts, worker, external calls). A step that needs a schema change waits for
C1's migration. Never stack more than two PRs deep.

## 5. Tests every connector has

Over a fake of the provider's server that **records every request** (as
`packages/connectors-verified/test/support/fake-*.ts`):

1. **Each check of the spec's §4 alone:** a pass, and every failing case with its exact code and
   `mismatch` or `unknown`.
2. **Reads only.** Only `GET` (or the allowlisted read methods) appears in the recorded requests. For
   the §2 item 1 exception: a test that is red when the allowlist gains a write method or a path
   outside it.
3. **No content in the evidence.** A canary string in every text field of the payload and of the
   provider's answer is absent from the serialised evidence.
4. **Prepare refuses** an unknown field, a missing one, and each malformed field, with its code.
5. **Two tenants, two accounts.** An object verified for org A does not count for org B; a payload
   naming another account's shop, site or workspace is refused at prepare and nothing is sent; org
   B's object read with org A's account is not found.
6. **Time.** An object made before the execution token is not `VERIFIED`
   (`object_older_than_token`); one made in the same second is `unknown`
   (`same_second_as_token`), as F1.
7. **Bad answers.** A malformed body, an oversized body, a timeout and a 5xx each give `unknown`
   with their code, never a pass.
8. **Scope missing.** A credential without the type's scope gives `unknown` / `scope_missing`, and
   no read is sent.
9. **Worker, on PostgreSQL** (C1): the read stores evidence for org A only, and a second org's
   action with the same object id is judged on its own.

A reusable kit for items 2, 3 and 5 (a recording fake with a method check, a canary helper and a
two-org fixture) is the next C3 PR in `packages/connectors-verified/test/support/`; until it is
merged, copy the pattern of `fake-shopify.ts` and `shopify-publish-content.test.ts`.

## 6. Runbook for Đức (`docs/runbook/connectors/<provider>.md`)

Written for a person clicking through the provider's site, in Vietnamese with the provider's
English labels quoted:

1. The account or plan needed, and what it costs (say "free" only if the provider's page says so).
2. Creating the app or key: each screen, the exact button labels, and **which scopes to tick and
   which to leave off**.
3. Where each value goes: an environment variable of a Render service (name only, never a value) or
   the dashboard's connect page.
4. A test with a sandbox or test account: what to do, and what the receipt should then say.
5. How to revoke it.
6. What can go wrong: review queues, waiting times, regions, card checks.
7. What was **not checked** by the author (a screen not seen, a label from memory) is marked as such.

## 7. Audit row (`docs/lev-001/test-matrix.md`, "Wave 2 connectors")

Replace "Awaiting connector interface and shared suite." with links to the spec, the adapter tests
and the worker test, and keep the "Remaining coverage" and "Audit risk" columns true.
