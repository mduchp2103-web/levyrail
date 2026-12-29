# MCP server (LEV-016): what it does and what it does not

`packages/mcp-server` lets an MCP client (an agent runtime that speaks the Model Context Protocol)
use Levyrail's public API v1 through seven tools, two more, `verify` and `get_verification`, once
the API serves verifications, and `get_confirmations` once it serves confirmations (both below). It is a thin layer over the TypeScript SDK
(`packages/sdk-ts`): it adds no rule of its own, so the retry rule of
[`docs/api-spec-v1.md`](../api-spec-v1.md) §1.6–§1.8 and the types of the OpenAPI projection apply
unchanged. The contract is the spec and `apps/api/openapi.json`; where this page differs, they win.

## Scope

- **Transport:** stdio (the MCP client starts the process; `src/main.ts`) and, for agents that
  have no Node or no terminal, the **HTTP entry** below (`src/http-main.ts`). The stdio process
  opens no port.
- **Configuration:** environment variables only. `LEVYRAIL_API_URL` (https, or http to localhost,
  checked like the SDK's `baseUrl`; `LEVYRAIL_BASE_URL`, the name in the SDKs' examples, is read when
  it is not set) and `LEVYRAIL_API_KEY` (an **agent** key). A missing or invalid
  value stops the process at start with a message that never contains the key. Optional:
  `LEVYRAIL_MCP_VERIFY` (`auto`, `on` or `off`; see "verify", rule 2).
- **Tenant scope comes from the key and nowhere else.** No tool takes an org, client, agent or key
  as input, and every tool refuses extra input fields.
- **Not here, on purpose:** approving or denying (a person does that), the execution token as a
  separate step (the tool `report_result` asks for it and uses it inside one call), the kill switch,
  policy and usage. An agent that can propose and read must not be
  able to approve itself. They are in the SDK and the API; the MCP server does not claim to cover
  them. Resources, prompts and other MCP features are not offered.

## The HTTP entry (remote MCP, header version)

For a no-code user the agent is given a **URL and a header** instead of an install
(`docs/debut/install-spec.md` §3.0). The same seven tools, over the MCP "streamable HTTP"
transport, **stateless**: a `POST` carries one JSON-RPC message and the answer is one JSON reply.

- **Endpoint:** `POST /mcp` (JSON body, at most 1 MiB, `Content-Type: application/json`). `GET /healthz`
  answers `200 ok` for the host's health check. Every other path or method is `404`/`405`
  (`GET /mcp` is `405`: there is no event stream and no session to resume).
- **One message per request, on every protocol version.** An array body (a JSON-RPC batch, which MCP
  dropped in its 2025-06-18 version) is refused whole, also for a client on an earlier version:
  `400` with the JSON-RPC error `-32600`, and nothing is forwarded.
- **The key travels in `Authorization: Bearer <agent key>`** and nowhere else (not a query string,
  not a body field). The entry **forwards** it to `LEVYRAIL_API_URL`: it never verifies, stores or
  logs the key, and the API decides whether it is valid, its tenant and its scopes. A request with no
  such header, or one that is not `Bearer lr_…` (the key at most 255 characters), is `401` without a call
  (there is nothing to forward); a key the API refuses reaches the agent as the
  API's own error in the tool result, unchanged.
- **No state between requests.** Every request builds its own SDK client and its own server from its
  own key and drops them when it ends: request A then request B in one process never share a client,
  a key or an idempotency record. No `Mcp-Session-Id` is issued. Two things are kept in memory, and
  neither holds a tenant's data: the counters of the rate limits below, and whether the API serves
  confirmations ("`get_confirmations`", rule 1).
- **`Origin`.** A browser page cannot be allowed to drive a visitor's agent key through DNS
  rebinding: a request with an `Origin` header is refused (`403`) unless that origin is listed in
  `LEVYRAIL_MCP_ALLOWED_ORIGINS` (comma-separated, exact match). Agents and command-line clients
  send none and are not affected. The default list is empty.
- **Configuration, from the environment only:** `LEVYRAIL_API_URL` (the same check as for stdio; only this name is read), `PORT` (default
  3000), `LEVYRAIL_MCP_ALLOWED_ORIGINS` (default empty), `LEVYRAIL_MCP_VERIFY` (optional; see
  "verify", rule 2), `LEVYRAIL_MCP_FORWARD_SECRET` (optional; 32 or more visible ASCII characters,
  the same value as on `levyrail-api`, typed at the deploy and never in `render.yaml`; see point 6 of
  the rate limits). **No API key is configured here**: this entry holds none.
- **The tools are the same seven (plus `verify`, `get_verification` and `get_confirmations` when offered) and there is no approval tool.** Errors and results never contain
  the key (the redaction of the tools applies, and a transport error names no value).
- **Rate limits of this entry** (below): by the key first, by the client's address second. The API's
  own limits and quotas still apply to the key on top of these.
- **Only the path of the request line is read**; the client's `Host` header is never parsed, and a
  request that cannot be read is `400`, so no request can stop the process.

- **Bodies** are read before the API has checked any key, so what they can hold is bounded
  (`src/body-budget.ts`). A whole body has 10 seconds to arrive, else `408` `{"error":"body_timeout"}`.
  One address (an IPv6 client by its /64) may have 8 MiB of bodies in the process at once, and all
  callers together 32 MiB, else `503` `{"error":"too_many_bodies"}` with `Retry-After: 1`. The first
  64 KiB of a body may go to 12 MiB and 48 MiB, so large bodies do not refuse ordinary calls, and
  small ones are bounded too. A body counts until its answer is ready. On both answers the connection
  is closed; headers that do not end in about 10 seconds close it too. The numbers are per process,
  and are bytes as they arrive: in memory a body takes several times that.

Tests: the shell tests of `docs/debut/install-spec.md` §5.5 plus the rules above (`test/http.test.ts`):
two keys in one process see only their own data; the key appears in no response or captured output; a
foreign `Origin` is `403`; `GET`/`DELETE` are `405`; a body over 1 MiB is `413`; broken JSON is `400`;
no `Authorization` is `401`; an array body is `400` (`test/http-batch.test.ts`); `tools/list` returns the same seven tools (plus `verify`, `get_verification` and `get_confirmations` when offered) and none that approves; one run of
the real process (`test/http-process.test.ts`).

### Rate limits of the HTTP entry (#844)

Every request this entry accepts is one JSON-RPC message, so at most one tool call. That is one call
to the API for most tools, and two for `report_result` and wherever `verify` is looked for ("verify",
rule 2); each is sent again at most once, so **four at most**. A look at `/openapi.json`
(at most one every fifteen seconds per process, for `tools/list` or `get_confirmations`) never makes it more. All these calls come from **this service's one egress address**, so the
API's pre-auth per-IP bucket sees all MCP users as one client. The entry therefore limits by **who
is calling** before it spends an API call, and a burst of one tenant, or of key-shaped garbage, must
not refuse another tenant. Three buckets, all in the process's memory (a fixed window of
`LEVYRAIL_MCP_RATE_WINDOW_SECONDS`, default 60):

| Bucket                               | Counts                                                                                                                  | Default                                                                                                    | Applies to                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| **per key**                          | requests with `Bearer lr_…` of the accepted shape, keyed by the SHA-256 of the key (the key itself is never stored)     | 120 per window (`LEVYRAIL_MCP_RATE_PER_KEY`)                                                               | the tenant's own calls                                          |
| **per address, no or malformed key** | requests with no `Authorization`, or not `Bearer lr_…`                                                                  | 30 per window (`LEVYRAIL_MCP_RATE_PER_IP_ANONYMOUS`)                                                       | what is `401` anyway                                            |
| **per address, every call**          | all requests from that address                                                                                          | 600 per window (`LEVYRAIL_MCP_RATE_PER_IP`)                                                                | rotating junk keys, one client's flood                          |
| **keys not accepted yet** (F13-25)   | calls **to the API** with a key the API has not accepted in the last 24 hours, per address and in three pools (point 7) | 5 per address (`LEVYRAIL_MCP_RATE_UNPROVEN_PER_IP`), 10 per pool (`LEVYRAIL_MCP_RATE_UNPROVEN`) per window | junk keys spending the API's per-address budget of every tenant |

Rules:

1. **A request over a limit is `429`** with `Retry-After` (whole seconds to the end of its window, at
   least 1) and the body `{"error":"rate_limited"}`. Nothing is read, parsed or forwarded first, and
   neither the key nor its hash nor the address is in the answer or in any log.
2. **One tenant never spends another's allowance.** The per-key bucket is checked first for a keyed
   request; tenant A at its limit leaves tenant B (another key, even from the same address) served.
   Two keys behind one address each get their own per-key allowance, and share only the broad
   per-address cap. A request is counted only when **every** bucket that applies lets it through: a
   refusal by the address cap spends none of the tenant's own count, and a refusal by the tenant's
   count spends none of the address cap. A **quarter** of the address cap is closed to keys the API has not
   accepted (point 7), so junk keys sent from a hosted client's address leave that much to the
   accepted keys behind the same address. It helps only a key accepted before, in this process: during
   such a flood a key that is new, or not seen since a restart, waits like the junk (point 7).
3. **The address is read as the API reads it:** `LEVYRAIL_MCP_TRUSTED_PROXY_HOPS` (default `0`; with
   `NODE_ENV=production`, as the image sets, the process refuses to start without it) is the MCP's own
   number of proxies in front, set in `render.yaml` (levyrail-mcp), and the address is the element that many places **from the right** of
   `X-Forwarded-For`; with `0` it is the socket's own address and the header is ignored. Entries to
   the left are never trusted (a client can write them). Something that is not an IP literal is not
   an address, and one address has one text (IPv4-mapped IPv6 is its IPv4 form). An IPv6 client is bucketed by its **/64**: one client
   holds a whole /64, and a bucket per /128 would be 2^64 buckets. Behind Render's
   proxy the expected value is `2`, as for the API's `LEVYRAIL_TRUSTED_PROXY_HOPS`: the header there
   is `[client, Render edge]`, measured on the API on 7/12 (issue #871; not yet measured on the MCP,
   which has no echo route). With the default `0` the address is the socket, a Render edge address
   that changes from request to request: one client is spread over several buckets and different
   clients share one, and a keyed call still meets that shared per-address cap even though its
   per-key count is its own. Never set it **above** the measured chain: with no header from the
   caller there is then no address (point 4), but a caller that writes its own `X-Forwarded-For`
   entries lengthens the chain and chooses its address. Set it in the Blueprint (`render.yaml`,
   levyrail-mcp); re-measure when the MCP gets its own domain or another proxy in front.
4. **No address is no address bucket for a keyed call.** If the chain is shorter than the hops or
   holds no IP, a keyed request is limited by its key only, so a proxy that is set up wrong cannot put
   every tenant in one bucket. A request with no key and no address shares one bucket (it is `401`
   and hurts no tenant).
5. **Bounded memory.** Each map holds at most `LEVYRAIL_MCP_RATE_MAX_ENTRIES` (default 10000) entries
   and drops the **least recently used** when full, and an expired window is dropped when seen. A
   dropped entry only forgives an idle caller (its count restarts); it never refuses one. A flood of
   rotating junk keys therefore costs bounded memory, and is stopped by the per-address cap.
6. **Honest limits.** The buckets are per process: with N instances a caller gets up to N times the
   allowance. A fixed window lets a caller send up to twice its limit across the edge of two windows.
   A clock that steps back never holds a caller longer than one window. The API's own per-address
   bucket is the other half of #844 (ADR-005 §13 item 6): with `LEVYRAIL_MCP_FORWARD_SECRET` set on
   both services, every API call made for a user carries `X-Levyrail-Mcp-Secret` and
   `X-Levyrail-Client-Address` (the address counted here, in its raw form, not the /64 bucket), and the
   API counts that address instead of this service's egress. With no usable address, or no secret,
   neither header is sent and the API counts the egress, one bucket for every MCP user. The caller's
   own `X-Levyrail-*` headers never reach the API: the SDK builds every header it sends. Users behind
   one hosted client's address still share that address's bucket at the API.
7. **Keys the API has not accepted yet** (F13-25 / R7-2, #844). Every call this entry sends reaches
   the API from its one egress address, and the API counts that address before it reads the key.
   - **Accepted:** the API answered one of the key's calls with a `2xx`, or with a `4xx` problem of its
     own catalogue other than `unauthorized`, `rate_limited` and `not_found` (a `403`
     `forbidden_scope` is a live key without the scope). Anything a proxy or firewall in front of the
     API answers accepts nothing. An acceptance lasts 24 hours from the key's last accepted call, in
     this process's memory: a restart or deploy forgets it.
   - **Until then** each of the key's calls to the API takes one from its address's count
     (`LEVYRAIL_MCP_RATE_UNPROVEN_PER_IP`, default 5) and one from a global pool
     (`LEVYRAIL_MCP_RATE_UNPROVEN`, default 10) per window. There are three such pools:
     - **clean:** an address's (an IPv6 /64's) first call of a window;
     - **overflow:** its further calls in that window (a shared egress with several new keys);
     - **suspect:** every call of an address that sent a key the API refused in the last 10 windows
       (renewed on each refusal), and every call with no usable address (point 4).

     When a count is spent the call is answered here with a `429` `rate_limited` problem and is not
     sent; that refusal is a known outcome, never an unknown one, so nothing is resent (hard rule 5).

   - **A key the API answered `401`** is answered here with a `401` problem for the rest of the window
     and loses any acceptance it had (a revoked key).
   - **What it bounds:** junk keys reach the API at most three times the pool size a window, 30 of its
     120 a minute by default (per process and per fixed window: point 6 applies). Accepted keys do not draw
     on the pools.
   - **What it costs, honestly:** junk from addresses that already sent a refused key spends only the
     suspect pool. To hold the clean or overflow pool, an attacker must bring fresh addresses (or
     IPv6 /64s) every window: one per clean call, and one per few overflow calls (an address becomes
     suspect when its first refusal comes back). While it does, a key that is not accepted (a new key,
     or any key after a restart) gets `429` until the attack stops. A key on an address that an
     attacker shares (the same NAT, or a hosted client the attacker also uses) competes with the
     attacker's junk in the suspect pool for 10 windows after the last refusal from that address. A new
     key's parallel first calls beyond its address count are refused here.
   - The API still decides every call that is sent: nothing here lets through a call the API would
     refuse.
8. **Configuration** is from the environment only; an empty value is the default, and a value that is not a whole number from 1 to
   1000000 (hops: 0 to 10) stops the process at start with a message that names the variable and
   never a value.

Tests of point 7 (`test/unproven-keys.test.ts`, two tenants): 130 junk keys from 13 addresses reach
the API at most three times the pool while an accepted tenant is still served; one address spends at most
its own count and a new tenant elsewhere is still served; addresses that sent a refused key spend the
suspect pool, so a new tenant on a clean address is served, also when two fixed addresses send parallel
junk at the start of every window, and a shared address's second new key while three fixed
addresses send junk; a refused key is answered locally for the
rest of the window; only a `2xx` or a live-key problem of the API accepts a key, and a `401` takes the
acceptance away; a proposal refused here fails as a known refusal with nothing sent; one IPv6 /64 is
one address; memory stays bounded.

Tests (`test/rate-limit.test.ts`, a clock the test moves, no real waiting): tenant A at its limit gets
`429` with `Retry-After` while tenant B (another key, same address) is served, and the mock API saw no
call for A's refused request; two keys on one address have separate per-key counts; rotating junk
keys from one address stop at the per-address cap and the maps stay at `MAX_ENTRIES`; a window that
ends restarts the count; no key, hash or address in any `429` body or header; `X-Forwarded-For`
entries on the left are ignored, and with hops `0` the header is ignored altogether; a keyed request
with no usable address is limited by its key only; the least recently used entry is the one dropped;
bad configuration is refused.

## The tools

| Tool             | Calls                                        | Input                                                                                                                                                                                                                                                                                                                            | Result                                                                             |
| ---------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `propose_action` | `POST /v1/actions` (spec §4.1)               | the request body of `proposeAction` (`type`, `execution_mode`, `payload`, `estimate`, `expires_at`) plus optional `idempotency_key`                                                                                                                                                                                              | the API's reply as JSON: `action_id`, `snapshot_hash`, `policy.decision`           |
| `check_budget`   | `GET /v1/budget`                             | optional `currency` (`^[A-Z]{3}$`)                                                                                                                                                                                                                                                                                               | the API's `BudgetStatus` as JSON, untouched                                        |
| `get_receipt`    | `GET /v1/actions/{id}/receipt`               | `action_id` (a UUID)                                                                                                                                                                                                                                                                                                             | the API's `ActionReceiptV1` as JSON, untouched                                     |
| `get_action`     | `GET /v1/actions/{id}` (`getAction`)         | `action_id` (a UUID)                                                                                                                                                                                                                                                                                                             | the API's `ActionStatusV1` as JSON, untouched                                      |
| `list_actions`   | `GET /v1/actions` (`listActions`, spec §4.8) | optional `approval_status` (it filters the API's `authorization_status`, same values; `AUTHORIZED` may be by policy, not only by a person; the name avoids auth, which no tool field may contain), `execution_status`, `verification_status`, `execution_mode` (each one of the API's values), `type`, `limit` (1–100), `cursor` | the API's `ListActionsResponse` as JSON, untouched: one page and its `next_cursor` |

Where the API serves verifications, `verify` and `get_verification` (docs/integrations/agent-discovery.md §3)
stand before these in the list, because a client shows the tools in the server's order.

Rules for the results:

1. **Values come from the API, not from the server.** Amounts stay decimal strings of micro-units
   (spec §0); the server does no arithmetic, no rounding and no defaulting. Pending or unknown
   figures are passed through as the API states them, never turned into `0`.
2. **A proposal is not permission.** The `propose_action` text says so next to the decision:
   `ALLOW` means policy allows it, `REQUIRE_APPROVAL` means a person must still decide, `DENY`
   means do not do it. The tool never executes anything.
3. **API text is data.** Receipt and payload fields are returned as JSON text inside the tool
   result; the server adds no instruction derived from them.
4. **Size:** a result is the API reply, which the SDK already refuses above 1 MiB.
5. **Where an action stands, without the receipt.** `get_action` and `list_actions` are read-only
   (`readOnlyHint: true`) and show the three statuses of an action. `list_actions` reads **one page**:
   it never follows `next_cursor` by itself; the agent passes it back as `cursor` for the next one.
   Its filters are exactly the query of `listActions` in `apps/api/openapi.json` (a test compares the
   values), so a value the API would refuse is refused before any request. An agent key sees only
   its own actions and another key's id is the API's `404`; a key without `actions:read` gets the
   API's `403 forbidden_scope`, never an empty list.

## The fourth tool: `report_result` (decided 7/12, install-spec §7.5)

The first three tools stop at an authorized action: the agent proposes, a person approves (or the
policy allows), and the agent does the work with nothing to record it. For the no-code path to end in a
real receipt, a fourth tool reports the result. It is built: `tools/list` lists it, and the
function-calling definitions (`sdks/python/src/levyrail/tools.json`, run by `levyrail.tools`) carry the
same tool (their drift test is the guard). `cost` items take no `usage` field: a report that needs it
uses the SDK.

| Tool            | Calls                                                                                     | Input                                                                                                                                                                                           | Result                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `report_result` | `POST /v1/actions/{id}/execution-token`, then `POST /v1/actions/{id}/result` (§4.2, §4.3) | `action_id` (UUID), `outcome` (`succeeded`, `failed`, `unknown`), optional `external_action_id`, optional `cost` (see rule 8); no token field and no `ttl_seconds` (the server default applies) | the API's §4.3 reply as JSON, untouched (`execution_status`, `evidence_level`, `late`, `cost`) |

Rules:

1. **The execution token never reaches the agent.** The tool asks for the token and uses it inside
   one call. The token is not in the input, the result, an error text, a log or a problem `detail`.
   Code change that makes this true: `redact` takes a list of secrets (the key, and the token once it
   is known) instead of one, and `failure()` never prints the token. A model never holds a bearer secret
   it could paste somewhere.
2. **Retry-safe without state, while the token lives.** The tool derives both idempotency keys from
   `action_id` (`mcp-token-<action_id>` for §4.2, `mcp-result-<action_id>` for §4.3). A repeat of the
   same call gets the same token (§4.2 replay) and the same report (§4.3 replay), so an unknown outcome
   is repaired by calling the tool again with **the same input**. This holds for the life of the token
   (at most 600 s from the first call). After that the replay returns the stored token as it is now
   (expired), and a report that was not stored yet is stored with `late: true`: execution moves
   `DISPATCHING → UNKNOWN` and the evidence level is not raised (§4.3), so a person settles it (§4.7).
   The tool's description tells the agent to read `late` in the result.
3. **The first report stands.** `cost` and `external_action_id` are part of the report body. A repeat
   with another `outcome`, `cost` or `external_action_id` is `409 idempotency_key_mismatch`, and a
   result already reported under another key is `409 result_already_reported`. The agent must not try
   to "correct" a report with this tool: only a person changes it (§4.7). A token already issued under
   another key (the SDK or the `/start` path) is `409 token_already_issued`: the tool cannot report, the
   action ends `UNKNOWN` (`token_expired`), and the agent tells its user, who settles it. All of these
   reach the agent as the API's own error, unchanged.
4. **It does not approve and does not skip a gate.** The token step is the API's: no kill switch, the
   action `AUTHORIZED` and unexpired, the budget hold able to start. If any of them refuses, the tool
   returns that error unchanged and reports nothing. The tool never sets `verified`: a verification job
   may reach `verified` later for a type whose adapter has a plan (§4.3), and a `custom` action stays
   `self_reported` at most (install-spec §1; spec §4.9). The tool's description says so.
5. **No TTL race between the work and the report.** The token is requested when the agent reports, so a
   task longer than the token's lifetime (up to 600 s) cannot expire the permission before the report.
6. **The honest limit, written in the tool description:** permission is checked at report time, not
   before the work. The agent must still read the decision of `propose_action` and the receipt
   (`get_receipt`: the action is authorized) before it acts. If the report is refused afterwards (kill
   switch, expiry), the work is not recorded and the agent must tell its user that. A person who reads
   the receipt of an action reported this way sees when the result was **recorded**, not that permission
   came first: the execution moves to `DISPATCHING` at the report, after the work.
7. **Errors say which step failed, and the unknown-outcome text is this tool's own.** The text of
   `propose_action` (repeat with the same `idempotency_key`) does not fit: this tool has no
   `idempotency_key` input. An unknown outcome of either call reads: "repeat the same call with the
   same input; do not change `outcome` or `cost`", and the error says whether the token step or the
   report step failed.
8. **Input limits (§4.3, hard rule 1).** `cost` is `{state: "unknown"}` or `{state: "reported", items}`
   with at most 50 items; `amount_micros` is a canonical decimal **string** and the schema refuses a JSON
   number; `external_action_id` is 1–255 printable ASCII characters with no space. The `x402` block is
   **not** accepted: an `x402.payment` action cannot report its payment through this tool. Every input
   refuses extra fields.

9. **It answers before the client gives up.** An MCP client waits 60 s by default. Each of the two
   calls takes at most 35 s, so the tool starts the report only within 20 s of its own start: 55 s at
   most. After that it sends no report and returns `code: "report_not_sent"` with
   `outcome_unknown: false`, which is about this call alone: a report of an earlier call may have been
   stored, and the text says so. The agent repeats the same call with the same input, which rule 2 makes
   safe while the token lives (`test/report-time.test.ts`).

Tests that define done (in process, SDK mock API, real MCP client; `test/report-result.test.ts` and
`sdks/python/tests/test_report_result.py`): `tools/list` returns the tools
with strict inputs and no `execution_token` or `ttl_seconds` field; a report after an authorized action
returns `execution_status` `SUCCEEDED`; the same call twice returns the same reply, and the mock
**issued one token and stored one report** (the second pair of requests were replays); the same call
with another `outcome` or `cost` is the API's `idempotency_key_mismatch`; an expired token gives
`late: true` in the result; the token appears in no result, error or stderr line, on a success, a
refusal and a network failure; an unauthorized action, a blocked budget gate (the mock has no kill switch: its
`budget_blocked` stands for the API's gates), another tenant's id, `token_already_issued` and
`result_already_reported` each return the API's error, and the mock saw no report (a managed action
is the API's own test: the mock does not model the mode); a `cost` with a JSON number or an `x402` block is refused before any request; an unknown
outcome names the failed step; each of three mutations (the token left in an error text, a random
idempotency key per call, the token passed back to the agent) turns a test red, tried once by hand.

**Decided (7/12, #278 7485140286):** one tool, `report_result`, and no
`start_action`. A tool that asked for the token **before** the work would make the API's gates bite
earlier, but the token lives at most 600 s, so a long task would end in `UNKNOWN` (`token_expired`).

## The seventh tool: `undo_action` (ADR-020 §3.6)

An agent that did something wrong proposes its undo. The undo is a **new action** that reverses the
original, built by Levyrail from the original's snapshot and stored evidence (ADR-020 §3.1), never
from the tool's input; it goes through approval, execution and verification like any other action.
ADR-020 names the tool `levyrail_undo_action`; it is `undo_action` here, like the six shipped tools,
which carry no prefix (an MCP client already shows the server's name next to a tool's).

| Tool          | Calls                                              | Input                                                                                                                                                                                                                                 | Result                                                                                       |
| ------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `undo_action` | `POST /v1/actions/{id}/undo` (`undoAction`, §4.1b) | `action_id` (UUID), optional `summary` (one line: no C0 control character, DEL, U+2028 or U+2029 here; the API checks the rest of its text rule and the length, 1–500 characters after NFC), optional `idempotency_key`; nothing else | the API's `UndoActionResponse` as JSON, untouched (`action_id`, `policy.decision`, `undoes`) |

Rules:

1. **Like `propose_action`.** One `Idempotency-Key` per call, made by the server unless
   `idempotency_key` is given; the same note next to the decision; the same rule for an unknown
   outcome (repeat the same call with the same `idempotency_key`). A key that starts with `user:` is
   a person's, and the SDK refuses it before anything is sent (`invalid_request`).
2. **Never allowed without a person.** The API's decision for an undo is `REQUIRE_APPROVAL` or
   `DENY`, never `ALLOW` (ADR-020 §2.4); the note says a person must still decide, and an `ALLOW`
   reply would get the note for no known decision (treat as not allowed).
3. **A refusal says why.** `409 not_undoable` carries `reason` (`execution_not_succeeded`, `is_undo`,
   `type_has_no_undo`, `no_known_target`, `agent_must_propose`), and the error JSON of the tool
   carries it too, so the agent can tell its user.
4. **Only the agent's own actions.** The key's scope applies as for every other tool: another key's
   action is the API's `404`.

Tests: `test/undo-action.test.ts` and `sdks/python/tests/test_undo_tool.py`.

## `verify` and `get_verification` (ADR-032, agent-discovery §3)

For a write the agent made with **another** tool, not proposed to Levyrail: Levyrail reads the
source and answers a verdict. The wording of each answer is fixed by
[agent-discovery §3.1–§3.3](agent-discovery.md); this section says when the tools are there.

| Tool               | Calls                                 | Input                                                                                                                                                                   | Result                                                                                        |
| ------------------ | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `verify`           | `POST /v1/verifications` (spec §4.20) | `type`, `expected`, optional `object_id` and `account`, `since` (RFC 3339 UTC with three fraction digits), optional `idempotency_key`. Never a tier, a wait or a tenant | one fixed line (agent-discovery §3.1), then the API's JSON (on a failure, the failure's JSON) |
| `get_verification` | `GET /v1/verifications/{id}`          | `verification_id` (a UUID)                                                                                                                                              | the same line, then the API's JSON (on a failure, the failure's JSON)                         |

Rules:

1. **Offered only when the API serves verifications.** At start-up (stdio), and for each HTTP
   request that can see the tools (`initialize`, `tools/list`, a call of one of the two), the server
   reads `GET /v1/usage`. The tools, the server's instructions and `report_result`'s sentence
   "do not also call verify for it" are there only when that answer carries a `verifications`
   object (ADR-032 §3.8). A failure, or no answer within 5 seconds, reads as no: the server never
   offers a tool whose route does not answer (rule 10), unless `LEVYRAIL_MCP_VERIFY=on` (rule 2).
2. **Over stdio, the answer is read once.** If `/v1/usage` was down when the process started,
   `verify` stays off until the process restarts. Over HTTP it is read again on each such request.
   `LEVYRAIL_MCP_VERIFY` changes this, on both entries: `auto` (unset or empty) asks as above; `on`
   offers the two tools without asking, for an API that serves `POST /v1/verifications` before its
   usage answer says so; `off` never offers them. The value is exact: lower case, no surrounding
   spaces. Any other value stops the start (exit code 2).
   Set `on` only once that route answers: the API still decides every call.
3. **The server sets the rest.** `tier: "lite"`, `wait: "sync"` and `external.source: "mcp"` are
   set by the server; the model cannot set them, and no input names an org, a client or an agent.
   One `Idempotency-Key` per call; an unknown outcome names it, and the line says to retry
   `verify` with the same key, never to repeat the write (rule 5).
4. **Only VERIFIED means done.** Every other line says "Not confirmed" (or, while the read goes on,
   "Not confirmed yet"). A MISMATCH, NOT_FOUND, PENDING or UNVERIFIABLE line names a phrase from
   ADR-033's closed table; a refusal, a limit or a network failure names only its code. No line
   carries content from the write, and `expected` is never echoed.
5. **Who may call it** (ADR-032 §3.2 as amended, spec §4.20): an agent key with `actions:write`,
   or a person's key with `approvals:decide`; `get_verification` takes `actions:read`. A sandbox key
   is refused (`422 sandbox_not_verifiable`). There is no scope of its own.

The Python SDK has the same two tools for function calling: `definitions(verify=True)`, with
`verify_available(client)` asking `/v1/usage` for the same `verifications` object, within the
client's own timeouts ([function calling](function-calling.md)).

## `get_confirmations` (ADR-034 §7, spec §6.6j; the routes are `planned`)

Which side, the agency or the client, confirmed a receipt.

| Tool                | Calls                                                                              | Input                                                          | Result                                       |
| ------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------- |
| `get_confirmations` | `GET /v1/actions/{id}/confirmations` or `GET /v1/verifications/{id}/confirmations` | `action_id` or `verification_id` (a UUID), exactly one of them | the API's JSON, then one fixed text (rule 2) |

Rules:

1. **Offered only when the API serves both lists.** The server reads the API's public document,
   `GET /openapi.json`, which names only what is implemented (spec §6.6h), and sends no key with it.
   Over stdio it is read once, at start-up; over HTTP when a request can see the tool (`tools/list`,
   or a call of it), at most once every five minutes per process. A failure, or no answer within 5
   seconds, reads as no over stdio; over HTTP it leaves
   what the process knew before (no, at first) and is tried again after fifteen seconds.
2. **A confirmation verifies nothing.** Every answer says so: it is a person's statement that they
   have seen the receipt and confirm it, and only the receipt's own verdict says whether the action
   was done. It also says that `active` means not withdrawn, and that `receipt_version` may not be
   the current version. For each side it gives the words of spec §6.6j: `as: "client"` means
   "Confirmed through a link sent to the address the agency registered for the client", and no more;
   with `address_changed_since_confirmation: true`, "The address was changed after the confirmation."
3. **Read only.** No tool confirms, withdraws or asks for a confirmation: a person does that.
4. **No evidence-pack tool.** A pack is a ZIP of up to 25 MiB, which a model cannot read. The SDKs
   download it.

Tests: `test/confirmations-tool.test.ts`.

## Errors and the unknown outcome

A failed call is a tool result with `isError: true` whose text is JSON with `code`, `status` (`null`
for a network failure), `retryable`, `outcome_unknown`, `attempts`, `idempotency_key` and, when the
API sent them, `retry_after_seconds`, `detail` when it is a code such as `invalid_title` (never a sentence), the field `errors`, `scope` (of a `kill_switch_active`), and
`limit` and `held` (of a `wallet_limit_exceeded`; `held` only for `per_day` or `per_month`, a
decimal string of atomic units), and `reason` (of a `not_undoable`). It never contains the key, the request body or the URL's
credentials.

- The server makes one `Idempotency-Key` per `propose_action` or `undo_action` call (or uses
  `idempotency_key` if given) and the SDK resends with that same key and body (spec §1.8).
- If the outcome of `propose_action` or `undo_action` is unknown (`outcome_unknown: true`), the text tells the
  agent to repeat **the same call with the same `idempotency_key`**, which is safe, and not to
  make a new proposal with a new key. There is no other way to learn the outcome, because the
  `action_id` is not known.
- A read (`check_budget`, `get_receipt`, `get_action`, `list_actions`) is always safe to repeat.

## Tests that define "done"

Run in process with the SDK's mock API (`tests/contract/mock`), through a real MCP client over the
SDK's in-memory transport, plus one run of the real stdio process:

1. `tools/list` returns exactly the seven tools (plus `verify`, `get_verification` and `get_confirmations` when offered), each with an input schema that refuses extra
   fields; none has a field named like a tenant or a key.
2. `propose_action`: an ALLOW and a REQUIRE_APPROVAL reply come back as the mock gave them; a
   second call with the same `idempotency_key` and body returns the same `action_id`, with
   another body it is a conflict error.
3. `check_budget`, `get_receipt`, `get_action` and `list_actions`: the reply equals the API's
   reply byte for byte in JSON terms; an unknown id and a wrong tenant's id give an `isError` result with the API's code.
4. Unknown outcome (mock `drop_after`): `isError`, `outcome_unknown: true`, `idempotency_key`
   present; repeating with that key gets the stored action, and the mock saw one action.
5. The API key appears in no result, no error and no stderr line.
6. Start-up: missing key, key with a space, `http://example.com`, a URL with credentials, each
   exits non-zero with a message and without the key.
7. `get_action` and `list_actions` (`test/status-list.test.ts`, and in Python
   `sdks/python/tests/test_status_list.py`): both are read-only; the request is `GET /v1/actions/{id}`
   or `GET /v1/actions` with exactly the filters given as the query; one page is read and the cursor
   is not followed; two agent keys see only their own actions; a bad enum value, `limit` 0, 101 or
   not an integer, a bad `type` or `cursor`, a non-UUID id or an unknown field is refused with no
   request; the filters equal the OpenAPI enums; a `403` is the API's, with the key redacted.
8. A mutation test per rule: remove the key from the error text, or let the server default
   `idempotency_key` to a constant, and a test goes red.
