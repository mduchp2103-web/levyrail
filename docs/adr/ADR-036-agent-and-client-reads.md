# ADR-036 — Agent and client reads for the IA v2 dashboard

- Status: **Proposed** on 23/12/2026; needs maintainer approval. §6 lists the points that need a
  maintainer decision.
- Date: 2026-12-23
- Ticket: IA v2 PR3, the context sidebars (levyrail-ops #4, 7994846553; brief 7857064738 point 2,
  map 7857355028 §2) · hard rules 2, 8 and 16
- Amends, once accepted:
  - api-spec §2 (the route table: two rows), §1.4 (an `agent_id` query value is the one place a
    query names a resource of the tenant, and it only narrows the credential's own scope), §4.8
    (an `agent_id` filter for a person), §6.3a (two fields of `GET /v1/clients`) and §6.4 (an
    `agent_id` filter on `GET /v1/api-keys`), and adds a new section for the agent reads (the
    next free number after ADR-032's §4.20);
  - ADR-017 §2.2: the two new reads join the `viewer` row, whose "every `GET` a session may read
    today" does not cover a later route.
- Owner of what follows:
  - **C3:** this ADR, the spec, the contract, the OpenAPI and the SDK methods;
  - **C1:** the database functions (§3) and their two-tenant tests;
  - **C2:** the routes (C3 writes their spec and contract);
  - **C5/C8:** the pages (`/agents/:id/*`, `/clients/:id/*`).
- Gates: C9 for this ADR (the docs gate of levyrail-ops #4); C4 for the contract, the functions,
  the migration and the routes (core).

## 1. Context

The IA v2 map gives each agent and each client its own page, with a header and a sidebar of tabs.
The API has no read that feeds them:

- There is no list or read of agents. Only `GET /v1/agents/verified-rate` (§4.18) names agents,
  with their counts.
- None of the per-agent tabs' reads takes an agent: `GET /v1/actions` (§4.8) says "there is no
  tenant, agent or site filter", and `GET /v1/api-keys` (§6.4) lists the org's keys.
- `GET /v1/clients` (§6.3a) gives `id`, `name` and `current`, but no `created_at` or
  `last_action_at` for the header.

An agent is a row of `action_agents`: `id`, `org_id`, `name`, `created_at`. It has no state of its
own. A kill switch is scoped to the org or to one API key (ADR-008 §2.5), and a sandbox is a
property of a key, not of an agent (ADR-014 §2.1): one agent may hold real and sandbox keys.

## 2. Decision

### 2.1 `GET /v1/agents` and `GET /v1/agents/{id}` (new)

Session only, minimum role `viewer` (ADR-017 §2.2, amended), with the CSRF header, as
`GET /v1/api-keys` and `GET /v1/clients` (§6.4): the answer lists the tenant's agents and their
keys. An agent key is `403 wrong_principal_kind`, a person's key `403 session_required`. The org is the session's (the
client org when the session acts for a client, §6.3a). An agent can never list agents.

`GET /v1/agents` answers `{ "data": [Agent], "next_cursor": string | null }`, ordered by `name`
(byte order of its UTF-8, `COLLATE "C"`) then `id`; names are unique in an org
(`action_agents_org_id_name_key`), so `id` only makes the order total. No route renames an agent
today; if one is added, the order is by name at read time and a rename between two pages may show
an agent twice or skip it. Paged as §4.8 (`limit` 1 to 100, default 25; `cursor`). Any other query parameter is
`400 validation_failed`.

`GET /v1/agents/{id}` answers `200 Agent`. Another org's agent, an agent of the agency seen from a
client's session or the reverse, and an id that does not exist all give the generic
`404 not_found` of §1.4, the same body; a malformed id is `400 validation_failed`. The literal
path `/v1/agents/verified-rate` (§4.18) is matched before `{id}`.

`Agent`:

| Field            | Meaning                                                                                                                                                                                                                                                                             |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `name`     | As stored.                                                                                                                                                                                                                                                                          |
| `created_at`     | As stored.                                                                                                                                                                                                                                                                          |
| `last_action_at` | The `created_at` of the agent's newest action of either kind, or `null`.                                                                                                                                                                                                            |
| `keys`           | `{ "real": Count, "sandbox": Count }`, each a non-negative JSON integer as the counts of §6.5 (never a string or a bigint): the agent's **usable** keys by kind. A usable key is neither revoked nor past its `expires_at` (an expired trial key answers like a revoked one, §6.4). |
| `state`          | Derived, never stored, in this order: `paused` if the `global` switch or the org's switch is on (ADR-008 §2.5); else `no_keys` if the agent has no usable key; else `paused` if every usable key has its own switch on; else `active`.                                              |

`state` is a summary for the header only. A decision still reads the switches themselves (ADR-008);
nothing decides from `state`.

### 2.2 An `agent_id` filter on two reads

- **`GET /v1/actions` (§4.8):** a person's session or a person's key may pass `agent_id` (one
  UUID; a value that is not a UUID, or given twice, is `400 validation_failed`, as the other
  filters of §4.8). An agent key that passes it gets `400 validation_failed`: its scope is already its own
  agent, and a second agent must not be asked about. An id that is not one of the org's agents
  gives an empty page, never `404` or `403`, as §4.18.
- **`GET /v1/api-keys` (§6.4):** `agent_id`, with the same rule for an unknown id.

The other tabs stay org-wide, with no `agent_id`: the policy (§4.5), the budget and the connector
accounts belong to the org, not to an agent. The agent sidebar does not show them.

### 2.3 Two fields on `GET /v1/clients` (§6.3a)

Each entry gains `created_at` (the client org's) and `last_action_at` (the newest action of either
kind of that client org, or `null`). The route stays session only with the CSRF header. The list
still holds only the clients where the session's person has a user.

`last_action_at` is the one value read from a client other than the session's own. It is read only
for a client the person could switch into anyway (they have a user there), it is one timestamp, and
it carries no content; a client where the person has no user is not listed and adds nothing.

No route reads a client other than the session's own: a client page that needs that client's
members, approvers or branding switches the session first (`POST /v1/session/client`), as today.
That keeps one session in one org (§6.3a, rule 2).

## 3. Database

- **The agent reads and the `agent_id` filters** are plain reads under `withOrg` and RLS
  (`SECURITY INVOKER`), as the other reads of the session's own org: a wrong org passed by a caller
  reads nothing, never another tenant. No definer function and no org parameter.
- **The one cross-org read**, `last_action_at` of §2.3, needs a `SECURITY DEFINER` function, since
  under `withOrg` the other client orgs' `actions` are invisible. It is bounded:
  - it takes the person from the session only (`app.user_id` and that user's person), never an org
    list or a person from a parameter;
  - it re-derives the client set from that person's users that are not removed
    (`removed_at IS NULL`, ADR-017a): the same set `listSessionClients` returns;
  - it returns only `max(created_at)` for each of those orgs, nothing else;
  - it refuses a call with no session org or user, written `IS NOT TRUE` and not `NOT f(…)`
    (docs/escapes.md pattern 29, a definer function called outside `withOrg`).

  C4 gates it.

- **One migration (core, C1):** an index on `actions (agent_id, created_at DESC)` for
  `last_action_at` and the `agent_id` filter; today only `actions (org_id, created_at)` exists.
  `(org_id, agent_id, created_at DESC)` fits too, since every read also filters by org; C1 decides.
  The index is built inside the migration's transaction, not `CONCURRENTLY`, so it holds a write
  lock on `actions` while it builds. That is fine at today's size, and the deploy note lists it.

No table and no column is added. Each read gets a two-tenant test with two sites (rule 16): an
agent and a client of org B never appear in org A's answer, and the agency and its client see
only their own agents.

## 4. What does not change

- No write, no new scope, no new event, no receipt field.
- `GET /v1/agents/verified-rate` is unchanged.
- An agent key's view of `GET /v1/actions` is unchanged.

## 5. Tests

1. **Two tenants:** org A's session lists only org A's agents; `GET /v1/agents/{id}` of org B's agent
   is the same `404` as an unknown id, byte for byte.
2. **Agency and client:** a client's session never lists the agency's agents, nor the reverse.
3. **State:** no keys gives `no_keys`; one of two keys switched off gives `active`; both gives
   `paused`; the org's switch gives `paused`, also with no keys; the `global` switch gives
   `paused`; a revoked key and an expired trial key do not count.
4. **Keys:** one real and one sandbox key give `{ "real": 1, "sandbox": 1 }`; an expired key is
   not counted.
5. **`last_action_at`:** `null` with no action; a sandbox action counts.
6. **Filters:** `agent_id` on `GET /v1/actions` from a person returns that agent's rows only; from
   an agent key it is `400`; another org's agent id gives an empty page; a non-UUID value is
   `400`. The same on `GET /v1/api-keys`.
7. **Paging:** two pages ordered by name in byte order (`"Zeta"` before `"alpha"`), the cursor
   stable when an agent is added between the two reads.
8. **Refusals:** an agent key and a person's key on `GET /v1/agents` are `403` with their codes; an
   unknown query parameter is `400`.
9. **Clients:** the two new fields are present for each listed client; a client of the account
   where the person has no user is not listed and its actions change no listed `last_action_at`;
   another account's actions change nothing; a client where the person's user is removed is not
   listed and its actions change nothing; the cross-org function called with no session org or
   user is refused.
10. **CSRF:** `GET /v1/agents` without the CSRF header is refused as `GET /v1/api-keys` is.

## 6. Points for a maintainer decision

1. **`state`:** derive it as in §2.1, or add a per-agent kill switch (a new scope of ADR-008, a
   migration) so "Pause agent" is one action. This ADR proposes the derived form for 28/12; a
   per-agent switch would be its own ADR.
2. **Who may read:** `viewer` and above, as every other session read (ADR-017 §2.2), or `admin`
   and above for the key counts. This ADR proposes `viewer`, as `GET /v1/api-keys` is already a
   `viewer` read.
