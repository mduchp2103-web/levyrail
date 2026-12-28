# LEV-013 — Adapters, the `http.request` payload and the `http_check` verifier (spec)

- Ticket: LEV-013 (verifiers), with LEV-012 (adapter registry; Brief 34 A4)
- Owner: C1 Core · Gate: C4 for the `core` slices (A4.3, A4.4), a session on another model for
  the others
- Source: ADR-006 (§2.2 names "the A4 spec" and §2.6 "the LEV-013 spec": both are this file),
  ADR-007 §2.4, ADR-001c §3–§4, `docs/lev-003/spec.md` §3
- Rule 8: this file is merged before any code below. **§4 and §5 are public contract** (C3's
  `docs/api-spec-v1.md` §5.1 refers to them) and freeze with API v1.

## 1. Slices

One new package, `packages/actions-core` (no network code, no database code), then its users.
No migration: types and checks are registries in code (ADR-006 §2.1).

| Slice | Content                                                                                      | Label  |
| ----- | -------------------------------------------------------------------------------------------- | ------ |
| A4.1  | Canonical payload rules, the `levyrail.action.v1` snapshot, digest and propose fingerprint   | —      |
| A4.2  | Adapter interface, registry, the `custom` adapter, the `http.request` adapter (pure parts)   | —      |
| A4.3  | `http_check`: the bounded anonymous read, its evidence, `observe_result` of `http.request`   | `core` |
| A4.3a | Migration: the verification plan of an action in the database (§5a). Before A4.3             | `core` |
| A4.4  | The `cms.publish_post` wrapper; the worker calls the registry (LEV-002/003 suites unchanged) | `core` |

## 2. Canonical payload and snapshot (A4.1)

```ts
export type PayloadErrorCode =
  | "not_json" // undefined, function, symbol, bigint, non-plain object, non-finite number
  | "number_not_integer" // a number that is not an integer within ±(2^53 − 1)
  | "string_invalid" // a string or key with a lone surrogate
  | "duplicate_key" // two keys of one object equal after NFC
  | "too_deep" // nesting above 16 (the payload object is depth 1)
  | "too_large"; // canonical (JCS, UTF-8) size above 65 536 bytes

export class PayloadError extends Error {
  readonly code: PayloadErrorCode;
  readonly path: string; // JSON path of the first violation, e.g. "$.items[3].price"
}

/** Returns the canonical payload: same structure, every string and key in NFC. Never repairs. */
export function canonicalPayload(payload: unknown): Json;

export const ACTION_SNAPSHOT_SCHEMA = "levyrail.action.v1";

export type Estimate =
  | {
      state: "known";
      amount_micros: string;
      currency: string;
      basis: "customer_estimate" | "server_cap";
    }
  | { state: "not_applicable"; note: string };

export interface ActionSnapshotInput {
  action_type: string;
  execution_mode: "managed" | "delegated";
  org_id: string;
  agent_id: string;
  payload_schema: string;
  payload: Json; // already canonical (from the adapter's prepare)
  target: { host: string; url: string } | null;
  estimate: Estimate;
  expires_at: string; // RFC 3339, UTC, as stored
}

/** The snapshot of ADR-006 §2.8 (`client_id` = `org_id`) and its hash, `jcsSha256`. */
export function actionSnapshot(input: ActionSnapshotInput): {
  snapshot: ActionSnapshot;
  hash: string;
};

/** ADR-006 §2.8: jcsSha256 of { type, execution_mode, payload, estimate } after canonicalPayload. */
export function proposeFingerprint(input: {
  type: string;
  execution_mode: "managed" | "delegated";
  payload: unknown;
  estimate: unknown;
}): string;
```

- The top level of a payload is an object. An own `__proto__` key is data and is kept (C3's
  spec §4.1); objects are built without a prototype chain lookup.
- `amount_micros` is a decimal string `0` or `[1-9][0-9]{0,18}` within the bigint range;
  `currency` is three upper-case letters. A `delegated` snapshot has a `known` estimate
  (ADR-007 §2.6); the builder refuses otherwise.
- Duplicate keys in the **raw request text** are the route's check (`JSON.parse` hides them);
  this package sees the parsed value and catches keys that collide after NFC.
- The API answers every `PayloadError` with `422 invalid_payload`; `code` and `path` go to the
  problem's detail fields, the offending value never does.

Tests (`packages/actions-core/test/payload.test.ts`, `snapshot.test.ts`): ADR-006 §5 item 5 in
full — key order and NFC/NFD give one hash; a changed value, target, estimate, verification
check or `expires_at` gives another; a float, `1e21`, `-0` (accepted as `0`), a duplicate key
after NFC, depth 16 accepted and 17 refused, 65 536 bytes accepted and 65 537 refused, a lone
surrogate, a `Date`, a `Map`, `undefined` in an array; `__proto__` kept and never polluting;
a known-answer vector for one snapshot (fixed input → fixed hex) so the format cannot drift;
`levyrail.cms_publish.v1` hashes are untouched (existing contract tests).

## 3. Adapter interface and registry (A4.2)

```ts
export interface Capabilities {
  execute: boolean;
  observe: boolean;
  verify: boolean;
  report_cost: boolean;
}

export interface Prepared {
  payload_schema: string;
  payload: Json; // canonical
  target: { host: string; url: string } | null;
}

export interface PlannedCheck {
  check: string;
  params: Json;
} // check: ^[a-z][a-z0-9_]{0,63}$

export type ExecuteResult =
  | { kind: "succeeded"; external_action_id?: string }
  | { kind: "failed"; code: string } // certainly not applied
  | { kind: "unknown"; code: string }; // may have been applied

export type ObserveResult =
  | { kind: "present"; evidence: Json; external_action_id?: string }
  | { kind: "not_seen"; evidence: Json }
  | { kind: "inconclusive"; code: string };

export type ReportedCost =
  | { state: "not_applicable"; note: string }
  | {
      state: "measured";
      provider_id: string;
      provider_request_id: string;
      amount_micros: string;
      currency: string;
    };

/** What an adapter call receives: always from the stored action, never from a request. */
export interface AdapterContext {
  org_id: string;
  action_id: string;
  snapshot: ActionSnapshot | CmsPublishSnapshot;
  credential_ref: string | null;
  ports: AdapterPorts; // bounded reader, CMS reader/writer: supplied by the worker
}

export interface Adapter {
  readonly types: readonly string[] | { readonly domain: string };
  readonly modes: readonly ("managed" | "delegated")[];
  readonly capabilities: Capabilities;
  prepare(payload: Json): Prepared; // pure; throws AdapterPayloadError (closed codes)
  estimate(prepared: Prepared, declared: Estimate | null): Estimate;
  verification_plan(snapshot: ActionSnapshot | CmsPublishSnapshot): readonly PlannedCheck[]; // pure
  execute?(ctx: AdapterContext): Promise<ExecuteResult>; // managed only; one mutating call, no retry
  observe_result?(ctx: AdapterContext): Promise<ObserveResult>; // read-only
  report_cost?(ctx: AdapterContext): Promise<ReportedCost>;
}

export function createRegistry(adapters: readonly Adapter[]): {
  /** The adapter for a type in a mode, or a refusal: unknown_action_type | execution_mode_not_allowed. */
  resolve(
    type: string,
    mode: "managed" | "delegated",
  ): Adapter | { refused: "unknown_action_type" | "execution_mode_not_allowed" };
};
```

- `createRegistry` refuses at start-up: two adapters for one type, a type outside the format
  of ADR-006 §2.1, `managed` without `capabilities.execute` and an `execute` method, a
  capability set to true without its method.
- A capability is fixed per adapter. Whether **this action** can be observed or verified is the
  capability **and** a non-empty `verification_plan` for its snapshot (ADR-006 §2.3 note 2):
  `effectiveCapabilities(adapter, snapshot)` is what the receipt shows.
- `custom` adapter: domain `custom`, `delegated` only, every capability false. `prepare` keeps
  the canonical payload as it is (`payload_schema` `levyrail.custom.v1`), target null;
  `estimate` returns the declared estimate with basis `customer_estimate`; empty plan.
- No adapter method opens a transaction, and none is called inside one when it touches the
  network (ADR-001c §2): the worker and the routes enforce this, the interface states it.
- Error codes are closed lists exported by the package; provider text is never returned.

Tests (`registry.test.ts`, `custom.test.ts`, `http-request.test.ts`): ADR-006 §5 item 4 at the
package level (unknown type; `custom.anything` delegated yes, managed no); every start-up
refusal; two tenants: the context an adapter receives for A's action never carries B's site,
target or credential reference (item 9, with a recording adapter); `custom` never yields a plan
(item 8, with the database rule that an empty plan stays `NOT_CHECKED`).

## 4. `http.request` — payload `levyrail.http_request.v1` (public contract)

The customer performs the request; Levyrail never sends it. The payload says what will be done
so that policy can decide on the target and an approver can read it.

```jsonc
{
  "method": "POST", // GET | HEAD | POST | PUT | PATCH | DELETE, upper case
  "url": "https://api.example.com/v1/orders", // absolute https URL
  "summary": "Create order 1234 for ACME", // 1–500 characters, shown to the approver
  "body_sha256": "<64 hex>", // optional: binds the body the customer will send, without storing it
  "verification": {
    // optional; without it the result is self-reported
    "check": "http_check",
    "url": "https://shop.example.com/orders/1234", // public https URL, read anonymously
    "expect": {
      "status": 200, // integer 200–299
      "body_contains": "Order 1234", // optional, 1–256 characters
      "body_sha256": "<64 hex>", // optional
    },
  },
}
```

- **Closed shape.** Any other key, at any level, is refused. There is no header, cookie, token
  or body field: a secret has no place to go, so none is stored or hashed.
- `url` and `verification.url`: parsed by the WHATWG URL rules; scheme `https` only; no
  userinfo; no fragment; **no query string** (changed 30/11, issue #298: a query is where API
  keys and signed tokens travel, and the URL is hashed, shown to the approver and kept in
  append-only rows and on the receipt; what the request asks for goes in `summary`, and
  `body_sha256` binds the body); at most 2 048 characters. The canonical value is the parser's `href`
  (host lower-cased, IDN as punycode, default port dropped). Nothing else is rewritten: a URL
  that needs repair is refused.
- `verification.url` additionally: the host is a DNS name (an IP literal and `localhost` are
  refused at propose). The read itself applies the address rules of ADR-001 §8 on every hop.
- The **target** is `{ host, url }` of `url`: `host` is the canonical host with a non-default
  port (`api.example.com`, `api.example.com:8443`). Policy conditions read it (ADR-008 §2.3).
  `url` may point anywhere the customer can reach, a private address included: Levyrail does
  not call it.
- `estimate`: the customer's declared figure, basis `customer_estimate`.
- Capabilities: `execute` false, `observe` and `verify` true, `report_cost` false. The plan is
  `[{ check: "http_check", params: verification }]` when `verification` is present, else empty.
- Refusals are `422 invalid_payload` with a closed `code`: `unknown_field`, `missing_field`,
  `invalid_method`, `invalid_url`, `invalid_summary`, `invalid_hash`, `invalid_verification`.

## 5. `http_check` — evidence and result (public contract)

One anonymous `GET` of `verification.url` through the bounded fetch of ADR-001 §8 / ADR-001c §4
(timeout, body cap, redirect limit, every hop's addresses checked, no credentials, no cookies),
outside any transaction, only after execution is `SUCCEEDED` (0028).

`verification_results.evidence` for `check = 'http_check'`:

```jsonc
{
  "fetched_at": "2026-12-10T10:00:04Z",
  "url": "https://shop.example.com/orders/1234",
  "final_url": "https://shop.example.com/orders/1234",
  "redirects": [], // [{ "status": 301, "location": "…" }]
  "http_status": 200,
  "address_class": "public", // "public" | "dev_allowed"; never the address
  "body_bytes": 18234,
  "body_sha256": "<hex of the bytes read>",
  "expected": { "status": 200, "body_contains": true, "body_sha256": false }, // which expectations were declared
  "checks": { "status": true, "body_contains": true, "body_sha256": null }, // null = not declared
  "error": null, // "blocked_host" | "blocked_address" | "redirect_limit" | "timeout" | "too_large" | "http_error" | "transport" | "invalid_url"
}
```

- No body and no expected text in the evidence (the expected text is in the snapshot).
- `body_contains` matches the UTF-8 bytes of the NFC string inside the bytes read.
- `address_class` follows the rules of `public_url` (`docs/lev-003/spec.md` §3): stored in the
  column on every outcome once a hop passed the checks; null never means public.
- **Result** (ADR-001c §3): `pass` when `error` is null and every declared check is true.
  `fail` only on positive evidence: the response has the expected status, the body was read
  completely, and a declared `body_contains` or `body_sha256` does not match. Everything else
  is `unknown`: any `error`, another status (the effect may not be visible yet), a body cut by
  the cap.
- `VERIFIED` needs this row stored with `pass` (hard rule 6); with `dev_allowed` the receipt is
  never publishable (ADR-005 §2.11).
- `observe_result` of `http.request` (leaving `UNKNOWN`, ADR-007 §2.4) runs the same read:
  `present` on `pass`, `not_seen` on `fail` or another status, `inconclusive` on an `error`.
  `not_seen` proves nothing and changes nothing.

As built (A4.3 first part, amendment of 4/12):

- **Allowed host.** The only host the read may touch is the host of `verification.url` itself;
  a redirect to any other host, to `http:` or to a URL with credentials is `blocked_host`, and
  every hop's addresses are checked again (`blocked_address`). There is no configured
  allowlist: the URL is what the approver saw in the snapshot (rule 4).
- **Statuses.** A final status outside 200–299 is `error: "http_error"` (body not read,
  `checks.status` false). A 2xx status other than the expected one has `error: null` and
  `checks.status` false. Both are `unknown`. Before a final response every check is null.
- One bounded read for both verifiers: `boundedGet` (`apps/worker/src/verify/bounded.ts`),
  moved out of `public_url` unchanged; `public_url` keeps its evidence and its tests.
- The verify job of a `generic` action reads the type, the stored plan and the snapshot of
  its own action under its org, resolves the adapter in the registry and runs the adapter's
  `verification_plan` for that snapshot. It records nothing (`skipped`, verification stays
  `NOT_CHECKED`) when the plan is empty or is not exactly `actions.planned_checks`, or when the
  action's type resolves to no adapter in this build. Such a job is left claimed for 5 claims (a
  rolling deploy's span, another build may still run it) and then ends (F16-52, R7API-3). A planned
  check this worker cannot run is stored as `unknown` with `error: "unsupported_check"`.
- `conclude` (`packages/db/src/verify/record.ts`) takes the plan: the stored one, or the two
  WordPress checks for a `cms_post` action that stores none (0034). The database rule of §5a
  decides again from the stored rows.
- Second part, with its migration: §5c.

Tests (A4.3; worker tests with a local HTTPS fixture, two tenants): each result of the list
above; a redirect to a private address refused with no request sent to it; a body one byte
above the cap → `unknown`, never `fail`; no `Authorization` or `Cookie` header ever sent; the
evidence never contains the body or the expected text; a `custom.*` action and an
`http.request` without `verification` never reach `VERIFIED`; tenant A's check never reads a
URL from tenant B's snapshot.

## 5c. Observation of a delegated action (A4.3 second part, `0057_action_observations`, added 4/12)

Source: ADR-007 §2.4 item 1, §2.8; `docs/lev-012/spec.md` §9.1 (last amendment). `core`.

- **Table `action_observations`** (append-only; RLS; the runtime role may read and insert, as
  for `verification_results`): `id`, `org_id`, `action_id`, `job_id` (**unique**, →
  `jobs`), `check`, `result` (`present` | `not_seen` | `inconclusive`), `address_class`,
  `evidence` (the evidence of the check that was run, §5: no body, no expected text),
  `checked_at`, `recorded_at` and `created_xact` (both stamped by the database). A trigger
  refuses, whoever inserts: an action that is not `delegated` or whose execution is not
  `UNKNOWN`; a job that is not a claimed `reconcile` job of that action; a check that is not in
  `actions.planned_checks`; a parent of another org. `present` needs an address class.
- **`UNKNOWN → SUCCEEDED` with source `reconcile`**, for a delegated action: only with actor
  `system` and `data.observation_id` naming a `present` row of this action written in the same
  transaction. A managed action keeps the rule of 0014 unchanged. `evidence_level` becomes
  `observed` (0024), then `verified` after a passing verify job.
- **The job.** When the execution of a delegated action with a non-empty stored plan becomes
  `UNKNOWN` — token expiry, revocation, a late or `unknown` report — `apply_action_event`
  queues one `reconcile` job, due at once. An action without a plan gets none.
- **The worker** (`apps/worker/src/observe.ts`): reads the type, mode, stored plan and snapshot
  of the job's own action under its org; resolves the adapter; runs `observe_result` with no
  transaction open; then `recordObservation` (`packages/db`), one transaction under the live
  claim: the row, and for `present` the event citing it, the job done and a `verify` job. For
  `not_seen` and `inconclusive`: the row, the job done and the next `reconcile` job after 1, 5,
  15, 60, 240 minutes (ADR-001c §1); after the sixth read nothing is scheduled. Never `FAILED`.
  - Nothing is stored and nothing is scheduled when the action cannot be observed: no adapter,
    no `observe_result`, no snapshot, an empty plan, or a plan that is not exactly the stored one.
  - The stored evidence and result come from the read itself: an adapter answer `present`
    without a passing read is stored as `inconclusive`.
  - **`connector_read`** (F16-13, 28/12): a passing read is stored with `address_class` `public`, or
    `dev_allowed` where development allows a private host. An object that another action of the org
    has verified, observed or reported as its own (a report other than `failed`) settles nothing: the read is stored as `not_seen`
    with `verdict: mismatch`, `failed: object_reused` (F1 §4a.3), and the schedule goes on.
- **`http.request`**: `capabilities.observe` is true; `observe_result` runs the read of §5
  through the port `http_check` the worker supplies (the package stays without network code):
  `pass` → `present`; `fail`, or a 2xx status other than the expected one → `not_seen`; any
  `error` → `inconclusive` with that code. `effectiveCapabilities` shows `observe` only for a
  snapshot with a plan.
- A report that arrives while the action is `UNKNOWN` is unchanged (§9.1 of LEV-012): stored,
  cost recorded, level `self_reported`; a later `present` observation raises it to `observed`.
- Not in this slice: the receipt and API fields that show observations (C3, with the contract).

Tests (`packages/db/test/action-observations.pg.test.ts`, `apps/worker/test/observe.pg.test.ts`,
`packages/actions-core/test/http-request-observe.test.ts`; real PostgreSQL, two tenants, two hosts):

1. Token expiry of an action with a plan queues one reconcile job; without a plan none; a
   second `UNKNOWN` source does not queue a second open job.
2. `present` → `SUCCEEDED`, `observed`, the event cites the row, a verify job is queued, and
   the verify job then reaches `VERIFIED` / `verified`.
3. `not_seen` and `inconclusive` → still `UNKNOWN`, the row stored, the next job at +1 min …
   +240 min, then none (`manual_check`).
4. The database refuses: `reconcile` → `SUCCEEDED` for a delegated action with no row, with a
   `not_seen` row, with a row of another action or of an earlier transaction, or with actor
   `user`; a row for a managed action, for an action that is not `UNKNOWN`, from a verify job,
   from an unclaimed job, for a check outside the plan, for another tenant's action or job;
   update, delete and truncate of rows.
5. A managed WordPress `UNKNOWN` action is reconciled as before (LEV-003 suites unchanged).
6. Tenant A's job never reads tenant B's URL and never writes to B's action.
7. `observe_result` of `http.request`: each mapping, no port, no plan.

## 5a. The verification plan in the database (A4.3a, added 30/11)

Found while preparing A4.3: the evidence rule of migration 0015 (`check_verification_event`)
names two checks. `VERIFIED` needs a passing `rest_readback` row **and** a passing `public_url`
row. A generic action verified by `http_check` could therefore never be `VERIFIED`, and
loosening the rule in code would be exactly the hole rule 6 forbids. The database has to know
which checks were planned, and the plan has to be what was approved.

- `actions.planned_checks text[]` (nullable; set at insert; immutable through `guard_actions`):
  the names of the checks of the adapter's `verification_plan` for the approved snapshot, in
  order, without duplicates, each matching `^[a-z][a-z0-9_]{0,63}$`, at most 8. An empty array
  means "this action cannot be verified".
  - `cms_post` rows written by the WordPress path: `{rest_readback, public_url}` from A4.4 on.
  - **Existing rows and `cms_post` rows that leave it null keep the rule of 0015 unchanged**
    (null = the two WordPress checks), so no existing row or test changes meaning.
  - **For any other target kind a null plan is an empty plan** (C4 review of #347): a generic
    action is verified by its own plan only, never by rows that carry the WordPress check
    names.
- `check_verification_event` (replaced, same error texts for the cases 0015 knew):
  - **An empty plan takes no verification event at all** (`VERIFIED`, `FAILED` and `UNKNOWN` are
    all refused): verification stays `NOT_CHECKED` (ADR-006 §2.6), so a receipt never says
    "checked" for an action with nothing to check.
  - `VERIFIED`: every planned check has a `pass` row of this verify job, **no row of a planned
    check is anything but `pass`** (a `pass` and an `unknown` row of one check is not verified),
    and no row of the job is `fail`.
  - `FAILED`: at least one row of the job is `fail` (unchanged).
  - `UNKNOWN`: no `fail`, and `VERIFIED` is not supported (unchanged in meaning).
  - A result row whose check is not in the plan does not count towards `VERIFIED`; its `fail`
    still refuses `VERIFIED` and supports `FAILED`.
  - A check name cannot contain a comma (the format check joins the names).
- The plan is derived from the snapshot by the adapter at propose and written by the propose
  code; the snapshot hash already binds the declared checks (rule 4), so a plan that names a
  check the snapshot does not declare is the propose code's bug, caught by the route's tests
  (two tenants) and by C4's `tests/critical`.
- Receipts and `evidence_level` are unchanged: `verified` still needs `VERIFIED` and execution
  `SUCCEEDED` (0024, 0028).

Tests (`packages/db/test/planned-checks.pg.test.ts`, real PostgreSQL, two tenants): a null plan
behaves exactly as 0015 (the LEV-003 suites pass unchanged); `{http_check}` with one passing
row → `VERIFIED`; with a passing `public_url` row instead → refused; an empty plan → never
`VERIFIED`, whatever rows exist; a plan of two with one pass → `UNKNOWN` only; a `fail` row →
`FAILED` only; the column is immutable (also for the owner with the session flag); a malformed
or duplicate check name is refused; rows of another job or another tenant's action do not count.

## 5b. Evidence is not older than its execution (issue #236, added 3/12)

Found by Codex (#236): `levyrail_app` may insert `verification_results` rows at any time, also
before the action ran, and 0028 and 0034 look only at the action's state when the verification
event is inserted. Rows stored early could therefore be cited later, once the execution was
`SUCCEEDED`, and the action became `VERIFIED` on "evidence" that no read after the execution
produced (rule 6). Founder decision of 3/12 (#278): close this now with the small rule below
(A); writing evidence only through a function and a separate worker role (B) is post-beta.

Migration 0048:

- `recorded_at` of every `verification_results` row **and of every `action_events` row** is the
  database's transaction time (`BEFORE INSERT` triggers `verification_results_stamp` and
  `action_events_stamp`), whatever the insert says and whoever inserts. An evidence row cannot
  be dated forward, and an execution's `SUCCEEDED` cannot be dated back behind rows that were
  already stored. (`occurred_at` stays the caller's business time.)
- `check_verification_event` refuses a verification event (`VERIFIED`, `FAILED` and `UNKNOWN`
  alike) when a cited row's `recorded_at` is earlier than the `recorded_at` of the action's
  latest execution event to `SUCCEEDED`. The error is a `check_violation` with the text
  `action <id>: verification evidence is older than the execution it speaks of`. Rows written
  in the transaction that records `SUCCEEDED`, or any later one, are accepted. Everything else
  of §5a is unchanged, and so are its error texts.
  - The moment compared is `now()`, the **start** of the transaction that records `SUCCEEDED`
    (PostgreSQL's transaction time), not its commit. The worker opens that transaction after
    the external call has returned (LEV-003 spec §1.1 D4: T1 records the attempt, then the
    call, then T2 `recordDispatchOutcome` records the outcome),
    so every row stored before the call returned is older and stays refused. A future path that
    records `SUCCEEDED` in a transaction opened before the call would weaken the rule and needs
    its own check.
- No privilege, contract, receipt field or `evidence_level` rule changes. The worker's path
  (`recordVerification`: rows and event in one transaction, after the claim) already satisfies
  the rule; no application code changes.

Not asked for, and why (measured on the branch before writing this): requiring the cited rows
to be written in the same transaction as the event, or the verify job to have been handed out
by `claim_jobs`, is stricter but the evidence check runs at commit, when the honest path has
already finished its job, and both variants need the set-up of 13 merged database tests to be
rewritten. They belong to (B).

What this does not close (B, post-beta): a caller with the runtime role can still, after the
execution, insert rows and the event itself. The rule here only guarantees that nothing stored
before the action ran can ever count as its verification.

Tests (`packages/db/test/evidence-after-execution.pg.test.ts`, real PostgreSQL, two tenants,
as the runtime role and as the owner): rows stored while the action was `DISPATCHING` are
refused after `SUCCEEDED` for `VERIFIED` and `UNKNOWN`; one old row among new ones is refused;
rows of a run after the execution are accepted for the same job; an insert that names a
`recorded_at` in the future is stamped with the database's time and refused later; a `SUCCEEDED`
event inserted with a `recorded_at` in the past (directly, and after `UNKNOWN` by
reconciliation) is stamped as well, and the early rows stay refused; one tenant's
rows and execution do nothing for the other's action. The existing suites pass unchanged.

## 6. `cms.publish_post` wrapper (A4.4)

As ADR-006 §2.4: `prepare` → the existing normalisation and `levyrail.cms_publish.v1`;
`estimate` → `not_applicable` (`no_per_publish_fee`); `execute` → `CmsWriter.publishPost`;
`observe_result` → `CmsReader.readPost`; plan → `rest_readback` + `public_url`. The worker
resolves the adapter from the registry instead of importing the WordPress package. No test
file of LEV-002 or LEV-003 is edited; ADR-006 §5 item 7 (the timeout case through the registry
ends with a write counter of 1) is a new test.

Two PRs (written out 30/11, before any code): **A4.4a** the adapter in `packages/actions-core`
(no worker change), **A4.4b** the worker resolves it from the registry (`core`).

### 6.1 A4.4a — the adapter (`packages/actions-core/src/adapters/cms-publish.ts`)

`cmsPublishAdapter`: types `["cms.publish_post"]`, modes `["managed"]`, capabilities
`{ execute: true, observe: true, verify: true, report_cost: false }`.

- **`prepare(payload)`** — closed shape `{ site_id, post_id, draft_version, title, content }`,
  all non-empty strings (`site_id` a UUID). Returns `payload_schema: "levyrail.cms_publish.v1"`,
  the payload with `title` and `content` through `normalizeText` (the same function
  `cmsPublishSnapshot` uses), and `target: null` (the site's address is not part of the
  approved snapshot; see the note below). Closed codes: `unknown_field`, `missing_field`,
  `invalid_field`. The adapter does not build the snapshot: the propose code keeps calling
  `cmsPublishSnapshot`, and a test proves that for the same input the prepared `title` and
  `content` are exactly the snapshot's.
- **`estimate`** → `{ state: "not_applicable", note: "no_per_publish_fee" }`, whatever was
  declared.
- **`verification_plan(snapshot)`** → `rest_readback` then `public_url` for a
  `levyrail.cms_publish.v1` snapshot (params: `{ post_id }` and `{}`); `[]` for anything else.
- **Ports** (typed, checked at run time): `{ cms_site: CmsSiteRef, cms_writer: CmsWriter,
cms_reader: CmsReader }`. The site (base URL and `credentialRef`) is read by the worker from
  the stored action's site, never from a request (rules 2, 16).
- **`execute(ctx)`** — exactly one `cms_writer.publishPost(site, { postId, title, content })`
  with the snapshot's fields, never a second call (rule 5):
  - `succeeded` → `{ kind: "succeeded", external_action_id: <post id> }`;
  - `failed` → `{ kind: "failed", code: <errorClass> }`;
  - `unknown` → `{ kind: "unknown", code: <reason> }`;
  - the writer throws → `{ kind: "unknown", code: "adapter_error" }` (only the writer can prove
    nothing was written; as the worker does today);
  - a snapshot of another schema, a context whose `org_id` is not the snapshot's, a `cms_site`
    whose id is not the snapshot's `site_id` (or without a base URL or a `credentialRef`), or a
    missing port → `failed` with code `adapter_misconfigured` **before** any call (nothing was
    sent, so `failed` is true). One tenant's snapshot is never written to another site,
    whatever the caller wired (rules 2, 16).
- **`observe_result(ctx)`** — one `cms_reader.readPost`; it throws → `inconclusive` with code
  `read_failed`; the misconfigurations listed for `execute` → `inconclusive` with code
  `adapter_misconfigured` and no read. Otherwise `present` when the post's status is `publish` and
  `cmsContentHash(title, content)` equals the snapshot's, else `not_seen`. Evidence holds
  `post_id`, `status`, `version`, `content_hash` only: no URL, no text, no header.
- **`detail` (interface change, additive).** `ExecuteResult` and `ObserveResult` gain an
  optional `readonly detail?: unknown`: the adapter's own full result (`CmsWriteResult`,
  `CmsPost`) for **its own attempt record** — ADR-006 §2.4 keeps `publish_attempts` as the
  attempt record of this adapter, and `recordDispatchOutcome` / `recordReconcile` need the
  full result to behave exactly as today. `detail` is never stored generically, never hashed and
  never shown; a generic caller ignores it.

Note for A6.2 (policy): with `target: null`, a `target` condition cannot be evaluated for
`cms.publish_post` (it is read against the caller). Whether the propose code may give the
evaluator the stored site's host as the target is decided with A6.2, not here.

Tests (`packages/actions-core/test/cms-publish.test.ts`, fake ports that count calls):

1. `prepare`: the closed shape; each missing, unknown and wrong-typed field gets its code;
   normalisation equals `cmsPublishSnapshot`'s for NFC/NFD and CR/LF inputs.
2. `estimate` is `not_applicable` with and without a declared figure.
3. Plan: the two checks in order for the CMS snapshot; empty for a `levyrail.action.v1`
   snapshot; `effectiveCapabilities` follows.
4. `execute`: each writer result maps as above with `detail` the writer's own object; the
   writer is called exactly once in every case, with the snapshot's post id, title and content
   and the port's site; a throwing writer → `unknown` / `adapter_error`, one call.
5. Misconfiguration (other snapshot schema, another org, another site, each port missing) → `failed` /
   `adapter_misconfigured`, **zero** writer calls.
6. `observe_result`: present, not seen (other content; status not `publish`), inconclusive
   (reader throws); evidence has exactly the four keys; the reader is called once and the
   writer never.
7. Registry: `createRegistry([cmsPublishAdapter, …])` resolves `cms.publish_post` for
   `managed` and refuses it for `delegated`.

### 6.2 A4.4b — the worker resolves the adapter (`apps/worker`, `core`)

- `WorkerDeps` gains `registry` (default: the three built-in adapters). `runDispatch` resolves
  the adapter of the stored action's type for `managed`; no adapter, or one without `execute`,
  ends the run **before** the attempt is recorded and before any write (the action is not
  dispatched; the job is reported `skipped`).
- The phases do not change (ADR-001a, ADR-001c): D1 read → T1 attempt committed → claim
  re-check → **`adapter.execute`** (no transaction open) → T2 `recordDispatchOutcome` with the
  adapter's `detail`. `runReconcile` calls `adapter.observe_result` and passes `detail` (the
  post, or null when inconclusive) to `recordReconcile`. Leases, fencing and the reconcile
  schedule are untouched.
- New tests only: ADR-006 §5 item 7 (a write that times out, through the registry: the fake's
  write counter ends at 1 and the action is `UNKNOWN`); a registry without the CMS adapter →
  zero writes, no attempt row; two tenants and two sites through the registry, each site's
  writer called with its own site. Every LEV-002 and LEV-003 test file passes unedited.
