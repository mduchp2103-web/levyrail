# LEV-005 — managed proposal from the worker group (operator script)

Issue #237 item 2, decision of 3/12/2026 (#278): option (c) for the demo of 18–21/12. Owner: C1.
Review: `core`, C4. After beta the script is replaced by a worker `prepare` step (option (a), own
issue and ADR); option (b), a CMS credential in the API group, is rejected.

## 1. Why

A managed `cms.publish_post` proposal reads the customer's draft (the approval snapshot contains
it, hard rule 4). The WordPress credential lives only in the `levyrail-worker` environment group
(spec §1.5: "the WordPress and provider credentials never reach the API"), so the public API has
no CMS reader and answers `403 execution_mode_not_allowed` (#738). Until the worker has a
`prepare` step, an operator makes the proposal from inside the worker group. Everything after the
proposal — policy, approval, dispatch, verification, cost, receipt — runs on the real path.

Said plainly in the demo: managed proposals do not go through the public API yet; delegated ones
do.

## 2. The command

`tsx apps/worker/src/propose-managed.ts --org <uuid> --agent <uuid> --site <uuid> --key <text>
--title <text> --content-file <path> [--expires-in-hours <1..168>, default 24]`

Run in the shell of the `levyrail-worker` service: same image, same `DATABASE_URL` (runtime
login), the same site credentials as dispatch (the sealed row; `LEVYRAIL_CRED_<REF>` only in development and without one). No new environment variable (the daily quota is the API's own `LEVYRAIL_FREE_DAILY_ACTIONS`, set on the worker group to the API's value), no migration, no API,
contract or receipt change.

1. `checkRuntimeEnv`, then the worker's role guard (`awaitRuntimeLogin`): a privileged login is
   refused exactly as at worker start-up.
2. Arguments are validated before any connection: three UUIDs, key 1–200 printable characters,
   title and content non-empty and within the limits of `ProposeActionRequest`, hours an integer.
3. `withOrg(org)`: `openWorkflow({orgId, agentId}, {idempotencyKey: key + ":workflow", siteId})`.
   The org's row-level security and the function's own checks decide whether the agent and the
   site belong to the org; a foreign or missing id is `not_found`, nothing is written. The agent
   is looked up in the org first, since here it is typed and not taken from a key.
4. The route's three steps, unchanged (docs/lev-008/spec-propose-cms-read.md): `prepareProposal`
   in `withOrg`; `readProposalDraft` with the worker's own reader (`cmsForJob` +
   `sealedFirstSource` + `wordPressFactory`, as dispatch reads a site since #1234) and **no
   transaction open**; `commitProposal` in
   a second `withOrg`. Input as the route builds it: `refuseUnderKillSwitch: true`,
   `maxExpiresAt = now + 7 days`, the org's daily quota read as the API reads it
   (`LEVYRAIL_FREE_DAILY_ACTIONS`, 0 to 999 999, 100 when unset; ADR-005 §2.10: per org per UTC
   day, shared with the API),
   `apiKeyId: null` (no key made this proposal), `idempotencyKey: key`.
5. One line on stdout, JSON: `action_id`, `workflow_id`, `post_id`, `decision`, `created`. Exit 0.
   The same command again (same key and content) prints the same ids with `created: false` and
   never reads the CMS.

Failure: one line on stderr, `propose-managed failed: <code>`, exit 1, where the code is
`invalid_arguments`, `content_file_unreadable`, the
`ActionError` code, `kill_switch_active`, `action_already_open`, `cms_unavailable` (the reader
threw), `database_unavailable` (the login check got no answer in 30 s), a credential error
(`CredentialError:<code>`, its code naming no secret) or configuration error class, or `error`
for anything else. "Nothing written" below means no action: a refusal after step 3 leaves the
workflow of step 3, which a run again with the same key reuses. Never a
message, URL, credential, title or content. Nothing is retried: a second run is the operator's
decision and is idempotent by key.

## 3. Scope and limits

- An operator tool, not an API: the tenant scope is what the operator types, checked by RLS under
  `withOrg`. Whoever can open a shell in the worker group already holds the runtime login and the
  CMS credentials; the script grants nothing new.
- No tenant, site, agent or count is assumed or hard-coded (hard rule 16); the demo values come
  from the runbook (C2 adds the command there after merge).
- The action is recorded with `api_key_id` null, as a proposal made by a session is (#453).
- It makes no mutating external call: one read of the draft. Hard rule 5 is not in play.

## 4. Tests (`apps/worker/test/propose-managed.pg.test.ts`, real PostgreSQL, runtime role)

Tenants A and B, A with two sites, a fake CMS behind the same reader interface.

1. A proposal for A is made: the line printed, one action in A with `api_key_id` null and the
   snapshot of the draft that was read (its version and digest; one read); B's rows unchanged. A
   proposal on A's second site is bound to that site.
2. Replay: same key → same ids, `created: false`, no second CMS read; same key with other content
   → `idempotency_conflict`, nothing written.
3. Foreign ids: A's org with B's agent, A's org with B's site, a missing org → `not_found`,
   exit 1, no row in either tenant.
4. Kill switch on for A → `kill_switch_active`, nothing written; B still proposes.
5. The reader throws → `cms_unavailable`, nothing written, and no transaction was open during
   the read (the reader itself queries the database through another connection and is answered).
6. Output: stdout and stderr of every case contain neither the content, the title, the
   credential nor a URL.
7. Argument validation: each bad argument, and a bad quota value, is refused before a connection
   is made (the command's login and pool are counted: zero).
8. The command: a privileged login with `LEVYRAIL_ENV=production` → `RoleGuardError`, no pool;
   success prints one JSON line and closes the pool; a quota of 0 → `quota_exceeded`.
9. `action_already_open` and `error` are printed as fixed text.
