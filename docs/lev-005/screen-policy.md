# Dashboard: the Policy screen (read first, publish second)

Ticket: LEV-005 (dashboard) over LEV-012 (policy). Owner: C5, `apps/web`. Sources: api-spec §4.5,
ADR-008 §2.1–§2.4, ADR-005 §2.9 (a session holds `policies:write`). Written before the code
(hard rule 8); the tests below are the ones the code PRs must bring.

## Why

Policy is the lever that decides whether an action needs a person (`ALLOW` runs with no approval).
Today a customer can publish a version only with curl. The dashboard shows the active version, so a
person can see **which rules are in force** before they trust an agent, and later publish one.
Receipts already name the version and rules that decided an action (api-spec §4.9).

## PR 1: read-only screen `/policy` (`GET /v1/policy`, scope `actions:read`)

One request, no body. Four states; each text says only what the API said.

| State   | When                                                      | Text (meaning)                                                                                                                                                                                                                                                                    |
| ------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| loading | request in flight                                         | "Loading the policy…"                                                                                                                                                                                                                                                             |
| none    | `200 {version: null}`                                     | "No policy has been published. Every action needs a person's approval." (api-spec §4.5: no policy means `REQUIRE_APPROVAL` for everything)                                                                                                                                        |
| ready   | `200` with a version                                      | version number, `document_hash`, `created_at` (UTC), the document's `default`, then each rule in **document order**                                                                                                                                                               |
| failed  | any other answer, network error, `5xx`, `429`, proxy page | "Could not read the policy." **No claim about what decides now.** The spec says an unreadable stored version makes proposals `DENY`, but a generic `500` can also be an outage, so the screen never says "denied" or "approval needed" here. A "Try again" button reads it again. |

A rule row shows: `id`, `effect` (word, not colour only), and `when` as plain lines: action types,
cost bound (`lte`/`gte` as the micro-unit string **with its currency, never as a JS number**: amounts
go through `packages/money` rules, hard rule 1, shown with `formatMoney`-style display only),
target hosts and URL prefixes, UTC time window with days. An empty `when` reads "every action".
An `ALLOW` rule is marked "no approval is needed when it matches, unless a DENY or REQUIRE_APPROVAL rule also matches" (api-spec §4.5, ADR-008 §2.2).

What the screen **never** says:

- that a policy "applies to" or "protects" anything beyond the sentence the API gives: a version is
  read at propose time, and a new version never re-decides old actions (spec §4.5). The page states
  that fact once, under the version number.
- the result for a given action (that is the receipt's `policy`, not this screen).
- that the shown version is the one in force at an earlier moment: it is the answer as of the read,
  with the time of the read.

Tenant: no org, client or key id is sent; the session decides (hard rule 2). A `401` goes through
the existing session guard (sign-in), as every other screen.

### Tests of PR 1 (written first, red before green)

1. `version: null` shows the "no policy" text and no rule list.
2. A version with an `ALLOW` and a `DENY` rule shows both in document order, the `ALLOW` marked as
   running without approval; an empty `when` reads "every action".
3. Cost bounds are read as strings with their currency; `gte_micros` above 2^53 shows exactly (no
   `number` conversion).
4. `500`, `429`, a network error and an HTML answer from a proxy all show "Could not read the
   policy." and none of the words "denied", "approval is needed", "no policy".
5. Two reads in a row: the later answer wins even if the earlier one arrives last (tested by
   giving the screen another `api`, as a tenant switch does); an answer after unmount is dropped
   without a warning. Also: no "Try again" button while a read is in flight.
6. Two tenants: the screen sends no tenant identifier (request has no query or body), and a second
   session reads its own answer only.
7. Added after the independent review of PR 1: a `when` holding a condition the page does not know
   is never read as "every action" (it is listed as "a condition this page cannot show"); a
   window that wraps midnight reads "starting on <days> at <from>, until <to> the next day"; the
   page says once that a condition that cannot be checked never makes ALLOW match and always makes
   DENY / REQUIRE_APPROVAL match (ADR-008 §2.3); the time of the read is shown apart from
   `created_at`; a `200` that is not the documented shape is "Could not read the policy.", never a
   blank page.
8. The route is in the router and the menu; the generated type stays assignable (compile-time
   check as `GeneratedKeysFit`).

Label: not a write, but it shows the approval lever, so treated as `core` (§4d A2: unsure means
core) until C6 says otherwise.

## PR 2: publish a version (`POST /v1/policy/versions`, human session, CSRF)

Separate PR and `core` (changes what needs approval). Code: `PublishPolicy.tsx`, `policy.ts`
(`publishPolicy`, one request, no retry); the screen takes it as an optional `publish` prop, so a
screen without it stays read-only.

- A text area with the JSON document (the document is the public contract `PolicyDocument`; the
  server is the validator: `422 invalid_policy` is shown as "Not published: the document was
  refused", with the problem's detail text). The client does **not** re-implement ADR-008 §2.3;
  it only checks that the text is JSON before sending.
- Before sending, a confirmation that lists the effects: "N rules, M of them `ALLOW`: no approval
  is needed for an action an `ALLOW` rule matches, unless a `DENY` or `REQUIRE_APPROVAL` rule also
  matches." (same reading as PR 1; the first wording was too broad, found in PR 1's review) Sending needs an explicit click.
- **Not idempotent, never resent** (api-spec §1.6, §1.8). If the answer is lost or is not a clear
  refusal (`isDefiniteRefusal`, as every write screen), the screen says "It may or may not have
  been published. Read the policy again before sending anything." and offers only the read. The
  button is disabled while a request is in flight.
- After a `201`, the screen reads `GET /v1/policy` and shows what the server holds, not what was
  typed; a `201` hash that differs from the read is shown, never hidden.
- An agent key cannot reach this screen (sessions are human); a `403 wrong_principal_kind` or
  `forbidden_scope` is shown as "This account may not publish a policy."

Tests: refusal `422` keeps the text and shows the detail; a lost answer shows the "may or may not"
text and sends **one** request in total; the button is disabled in flight; a `201` then read shows
the server's version; confirmation lists the right `ALLOW` count and no request leaves before the
click; two tenants.

## Not in scope

A rule builder (forms for each condition), diff between versions, version history (no route lists
versions in api-spec §4.5). Each would need its own spec and, for history, a route from C1.
