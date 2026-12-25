# ADR-017 — Roles in a client org: who may do what

- Status: **Accepted** on 25/12/2026, as written (levyrail-ops #5, 8062655440). Proposed in wave 2 (coordinator 10/12/2026, issue #278 comment 7602694652: "nhóm + vai
  trò (mời người, ai duyệt gì)"; the founder asked for an ADR first because it touches auth and
  RLS, 7604715563)
- Date: 2026-12-11
- Ticket: wave 2 · hard rules 2, 3, 4 and 16
- Amends: ADR-005 §2.3 ("what a session is": every user holds every human scope), §2.9 (who may
  create and revoke keys) and §12 item 9 (who may add a client); ADR-001 §2 and §10 and migrations
  0021/0036 (a user of the parent agency may approve for a client); ADR-008 §2.1 and §2.5 (who may
  write a policy or set a kill switch)
- Amended by ADR-032 §3.6a (25/12/2026): `POST /v1/verifications/:id/publication` needs `admin`; the route joins the `admin` row of §2.2 with its own PR.
- Followed by: **ADR-017a** (inviting people, the sign-in that accepts an invitation, removing a
  member, erasure of a shared org). Nothing of the invitation or removal code starts before
  ADR-017a is accepted (§3 item 6).
- Owner of the code that follows: the migrations, the database functions and their tests are
  C1's; the scope check in `apps/api/src/auth/**` and the routes are C2's; the API spec and
  OpenAPI are C3's; the dashboard is C5's

## 1. Context

Today every `users` row of a client org can do everything a person can do in that org: decide
approvals, write the policy, set the kill switch, resolve an UNKNOWN outcome, set wallet limits,
connect accounts, create API keys, add clients (ADR-005 §2.3, §2.9, §12). That is right while one
person is one org. Wave 2 adds **teams**: several people in one client org, each with a **role**
that says what they may change. A viewer must not approve; an approver must not rewrite the policy
that decides what needs approval.

What exists already and stays:

- A **person** (`people`) is a human; a **user** (`users`) is that person inside one org
  (`UNIQUE (person_id, org_id)`, 0027). Tenant scope is the user's org, never the person (ADR-005
  §2.2). A session is bound to exactly one user and one org (ADR-005 §2.3, §12 item 1).
- An agency's clients are child orgs of one account org; a person moves between the clients where
  they have a user by switching the session (ADR-005 §12). Users are created by the sign-in
  functions (`sign_in_with_magic_link` and the OAuth sign-in, 0072 and later) and by
  `add_client_org` (0089).
- RLS separates orgs. It does not separate people inside one org, and this ADR does not change
  that: every member reads everything of the org. Roles limit **what a member may change** (§3
  item 1).

This ADR decides the roles and where they are enforced. On its own it delivers two things: the
parent exception is closed (§2.5), and every write is checked against a role. A second person in an
org, and so a role other than `owner`, only becomes possible with ADR-017a (invitations).

## 2. Decision

### 2.1 A role per user

`users` gains `role text NOT NULL DEFAULT 'owner'`, one of `owner`, `admin`, `approver`, `viewer`.

- **Existing rows become `owner`** in the migration: today each user can do everything, so the
  change takes nothing away from anyone. The sign-in functions and `add_client_org` set `owner`
  explicitly for the user they create.
- **A role is per client org.** A person can be `owner` in client A1 and `viewer` in A2. A
  session's role is the role of its user, read on every request with the session row (no cache
  across requests), so a lowered role takes effect on the next request.
- **Who may change it.** A guard trigger on `users`, of the same shape as `guard_users_person`
  (0027), lets only the table owner change `role`: `current_user` must be the owner of `users`, which
  is true inside the `SECURITY DEFINER` functions (sign-in, `add_client_org`, §2.4) and for
  migrations. It is not a session flag, because `set_config` is open to every role. The sign-in
  functions and `add_client_org` set the role explicitly.
- **Why the runtime role keeps `INSERT` on `users`, with the default `owner`.** A row the runtime
  role inserts can never have a `person_id` (0027 already refuses it), so it can never sign in and
  never counts as an active owner (below). Naming such a row as an approver or actor gives SQL run as
  the runtime role nothing it does not have today: it can already name an existing owner (§2.6, "What
  this protects against"). No product code inserts users as the runtime role. Revoking the privilege
  or removing the default would protect nothing more, and it would turn about 177 merged test files
  red (118 import the shared `tenant()` fixture, which inserts its approver as the runtime role; 82
  insert into `users` directly). The default is today's meaning: every user may do everything.
- **Active owner** = `role = 'owner'` and `person_id IS NOT NULL` (a legacy row with no person
  cannot sign in, so it cannot hold the org). ADR-017a adds `removed_at IS NULL` to this definition.
- **Account (parent) orgs.** Today no user is created in an account org (only in its clients). The
  migration counts users in orgs that have children and **fails** if there are any, so that case is
  decided before it exists rather than guessed (§2.3).

### 2.2 Every session write has a minimum role (default deny)

The API refuses a route whose minimum role the principal does not hold, with `403
insufficient_role`, before the route runs. **A session or person-key route that is not in this
table needs `owner`**, and a drift test (like `apps/web/test/csrf-read-drift.test.ts`) scans the
routes of `apps/api/src` and fails when a route that takes a session or a person key has no entry
(C2 writes it; the scan fails closed).

| Minimum role | Routes (method and path as at `main` 11/12)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `viewer`     | every `GET` a session may read today, except the two callbacks and `GET /v1/report/export` listed under `admin`; `DELETE /v1/session`; `POST /v1/session/client` (switching only moves to an org where the person has a user, whose own role then applies); `POST /v1/policy/preview` (writes nothing); the person's own chat link and its confirmation (`POST /v1/chat/links`, `POST /v1/chat/identities/:id/confirm`, `DELETE /v1/chat/identities/:id` of their own identity); the person's own e-mail check (`POST /v1/notifications/email-checks`, `…/confirm`); `POST /v1/api-keys` for the caller's own person key and `POST /v1/api-keys/:id/revoke` of the caller's own key (§2.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `approver`   | `POST /v1/approvals/:action_id/decision`; `POST /v1/actions/:id/cancel` as a person                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `admin`      | `POST /v1/policy/versions`; `POST /v1/kill-switch`; `POST /v1/actions/:id/resolution` (the manual outcome of an UNKNOWN, hard rule 5); `POST /v1/actions/:id/publication`, `POST /v1/verifications/:id/publication` (ADR-032 §3.6a); `PUT /v1/wallets/limits`; `POST /v1/connectors/accounts`, `DELETE /v1/connectors/accounts/:id`, `GET /v1/connectors/accounts/:id/public-links` (ADR-037 §2: the count shown before that revoke, read by the role that revokes; maintainer approval, levyrail-ops #4 8014733057 point 3), `POST /v1/connectors/oauth/:provider/start`; `POST /v1/workflows`; `POST /v1/chat/slack/install`, `DELETE /v1/chat/slack/installation`; `PUT /v1/notifications/settings`; `PUT /v1/anomaly/settings`; `PUT /v1/report/branding`; `POST /v1/webhooks/endpoints`, `POST /v1/webhooks/endpoints/:id/state`, `POST /v1/webhooks/endpoints/:id/test`, `POST /v1/webhooks/deliveries/:event_id/resend` (ADR-028; `GET /v1/webhooks/endpoints` and `GET /v1/webhooks/deliveries` are open to `viewer`, which sees the origin of each URL, never its path or query); `GET /v1/connectors/oauth/:provider/callback` and `GET /v1/chat/slack/install/callback` (they finish a connect or an install, so they are writes); `GET /v1/report/export` (a bulk copy of the month's rows, ADR-027 §2.7: the one read above `viewer`); `POST /v1/api-keys` for an agent key; `POST /v1/api-keys/:id/revoke` for a key that is not the caller's own |
| `owner`      | setting roles (§2.4); `POST /v1/clients` (§2.5); anything not listed above                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

- A **person key** carries the scopes fixed by its kind (ADR-005 §2.9, unchanged), and a route
  still requires its scope. In addition, a request with a person key is checked against **this same
  table with its user's current role**, read at use. Lowering a role therefore takes effect on every
  key of that user at once, without rewriting the key. (There is no separate role-to-scope map: the
  table is the one source.)
- **The drift test classifies by path, not by method:** the two callback `GET`s above are writes.
- **Agent keys** are unchanged: they hold no person scope (0011, 0036). An agent never approves
  (ADR-001 §10).
- **Flows in several steps** (a connect callback, a chat link confirmation, a Slack install, an
  e-mail check confirmation) check the role again when they complete, not only when they start. A
  flow started by an admin who is a viewer by the callback is refused like a new request.

### 2.3 Keys

- Any role may create and revoke **its own person key** (ADR-005 §2.9 kinds; the key's scopes are
  then limited by §2.2 at use). This is how an approver decides from a script or a tool.
- **Agent keys** are created by `admin` or `owner` only. **Revoking another user's key** (person or
  agent) needs `admin` or `owner`: it is a safety action, so it is not reserved to the owner.
- The key-creation function refuses an agent key whose `created_by_user_id` is not an active
  `admin`/`owner` of the key's org (database check, not only the API).

### 2.4 Changing a role, and the last owner

- `set_member_role(actor_user_id, user_id, role)`: the actor must be an active `owner` of the org.
  It writes the change and a `membership_events` row (§2.7) in one transaction.
- **The race.** Owners X and Y lowering each other at the same time must not leave the org with no
  owner. Every function that changes `role` (and, in ADR-017a, `removed_at`) first takes the org row
  with `SELECT … FROM organizations WHERE id = $org FOR NO KEY UPDATE`. It does not use `FOR UPDATE`:
  writers hold `FOR KEY SHARE` on the org row (0068), and `FOR NO KEY UPDATE` does not conflict with
  it. It then counts active owners under that lock and refuses (`409 last_owner`) a change that
  would leave none. A deferred constraint trigger on `users` repeats the count at commit as a
  backstop.
- An owner may lower their own role if another active owner remains.

### 2.5 Users of the parent org, and adding a client

- **The parent exception closes.** Today `check_refs_same_org` (0021) lets a `users` reference be a
  user of the **parent** (agency) org, so an agency user approves for its client (0036). The same
  function serves every column that references `users`: `approvals.approver_user_id`,
  `api_keys.user_id`, `chat_identities.user_id`, `chat_link_codes`, `auth_events`,
  `cost_events.actor_user_id`, and the `updated_by` columns. With roles, a parent user would hold a role
  in no client and could act in every one. From this ADR on, the exception is removed **in the shared
  function**, so every such column must name a user of exactly the row's org. An agency person works
  in a client through their own user there (ADR-005 §12). The migration first counts, for **every**
  column that goes through the `users` branch of `check_refs_same_org`, the rows that use the
  exception, and **fails** if there are any. No existing row is silently invalidated. On staging and
  in production today there are none: provisioning creates no user in an account org (§2.1).
- **Adding a client** (`POST /v1/clients`, `add_client_org`, ADR-005 §12 item 9) needs an active
  `owner` of the current client **who is the account's holder**. The account org gets
  `holder_person_id`:
  - It is set by the sign-in function that provisions the account, and backfilled from the one
    person who has users in its clients. If there is more than one such person, it is left null.
  - The same table-owner guard as §2.1 makes it writable only by those functions and by an operator
    command `set_account_holder(org, person)`. That command is the way out when the backfill leaves
    it null; until then nobody may add a client.
  - An admin or owner invited from another account therefore cannot create orgs in this one or
    spend its client limit.

### 2.6 Where the database checks the role

The API checks §2.2 before a route runs (C2). The database checks again, so a route that uses the
wrong credential or forgets the check still cannot give a viewer a write:

- **Approvals:** a trigger on `approvals` insert requires that `approver_user_id` is a user of
  exactly the action's org with `role IN ('owner', 'admin', 'approver')`. It takes that `users` row
  `FOR SHARE`, so a concurrent change of role waits for the decision, or the decision waits for the
  change. Otherwise it fails with SQLSTATE `42501`. It stores the role in `approvals.approver_role`.
- **Chat:** `begin_chat_press` (0077) refuses, with the new outcome `role_not_allowed` (reply text
  "You can no longer approve in this workspace."), a press whose identity's user does not have such
  a role. It decides nothing and writes a refusal row, as the other refusals do. A prompt is sent
  **with buttons** only to live identities whose user is `approver` or above; a viewer's identity
  gets no prompt. This is the role that #995 found missing (scope.md §4 item 4).
- **Policy, kill switch, manual resolution, wallet limits:** the acting user must be a user of
  exactly that org with `role IN ('owner', 'admin')`, its `users` row taken `FOR SHARE` as above.
  Where each check goes:
  - **Policy:** `check_policy_own_org` (the policy-version insert check), on `created_by_user_id`.
  - **Kill switch:** `set_kill_switch`, on `actor_user_id`.
  - **Wallet limits:** `set_wallet_limit(p_actor_user, …)` (0081).
  - **Manual resolution:** there is no database function behind it today (`routes/resolution.ts`
    calls `transition(...)` with a user actor). So the check is a new trigger on `action_events`
    insert, for a transition out of `UNKNOWN` whose actor is a user.
- **Allow-lists only.** Every check names the roles that may act (`IN (…)`), never the roles that
  may not, so a role added later is denied until a decision adds it.
- **What this protects against.** The acting user is passed by the API from the credential (the
  session's or key's user, never a body field), as `approver_user_id` already is. These checks stop
  a route that uses the wrong principal or forgets a scope check. They do not stop SQL run as the
  runtime role, which could name another user of the same org as the actor. That is the same trust
  as `approver_user_id` today, and it stays inside one org (RLS). See §3 item 5.

### 2.7 Events and receipts

- Append-only `membership_events` (`org_id`, `kind` ∈ `role_changed`; ADR-017a adds the invitation
  and removal kinds; `subject_user_id`, `actor_user_id`, `from_role`, `to_role`, `at`), with RLS by
  org and a same-tenant check on both user columns. Written in the same transaction as the change
  (hard rule 3).
- `approvals.approver_role` is stored with each new decision (§2.6), so what was true when the
  decision was made stays recorded after a later role change. Rows from before the migration get
  `owner`, which is what every user was.
- **The receipt does not change in this ADR.** Showing the approver's role on a receipt would change
  what a receipt says (hard rule 8). It needs a field name, a version, a contracts and OpenAPI change
  (C3), and a decision on whether the public and redacted receipt (ADR-010) shows it. That is a
  later amendment, if the founder wants it.

## 3. Rejected or later

1. **Row-level visibility per member** (a viewer sees only some agents): needs per-person RLS and
   breaks "one org per request is the whole scope". Later, with its own ADR.
2. **Approvers per policy rule, or N-of-M approvals:** changes the meaning of an approval (hard rule 4) and of the receipt. Later, with its own ADR; the role column does not block it.
3. **Account-wide roles** (one role for every client of an agency): this would give a person power
   in orgs added later without an act in those orgs. v1 is per client.
4. **Custom roles:** four fixed roles cover the wave-2 ask.
5. **The acting user set in the database session** (`app.user_id` next to `app.org_id`, set only
   from the credential, with every actor column checked against it): this would also hold against
   SQL run as the runtime role. It changes every write path that records an actor, so it is a
   question for the 24/12 audit, not part of this ADR.
6. **ADR-017a**, before any of its code, must decide:
   - how an invitation token reaches the sign-in transaction;
   - that accepting creates no account or sample workspace;
   - that the new session lands on the invited org;
   - a sign-in target limited to orgs where the person has an active user;
   - single use of the token (one `UPDATE … RETURNING`);
   - the same not-found answer for every bad token;
   - send limits per org and per address;
   - that a demoted or removed inviter's open invitations are revoked;
   - re-inviting a removed member (reactivate the row);
   - `removed_at`, and that every function that picks a user by `person_id` (sign-in landing, client list and switch, `add_client_org`, OAuth sign-in) skips removed users, with a defined answer for a person with no active user;
   - what happens on removal: sessions, keys, chat identities (`state = 'revoked'`), and agent keys the removed person created;
   - erasure of a person in a shared org (`erase_account`, 0068; ADR-005 §12 item 13);
   - that every function creating a user with a person (such as `accept_invitation`) passes `role` explicitly, never relying on the default `owner` of §2.1, with a test that an accepted invitation has exactly the invited role (or a check that refuses a person row with role `owner` outside the sign-in and `add_client_org` paths);
   - lock (ADR-005 §2.4) for invitations;
   - that an owner who is not the account's holder cannot lower or remove the holder in the holder's own clients, so an invited owner cannot lock the agency out;
   - who may read invitee addresses.

## 4. Effect on the hard rules

- **Rule 2:** the role is read from the credential's user, never from a body. A foreign org's user
  id answers the generic 404. The parent exception is closed (§2.5), so a role is always the role
  in exactly the org acted on.
- **Rule 3:** each role change and its `membership_events` row commit together.
- **Rule 4:** the approver's role is stored on the approval; a later change does not alter a
  decided approval.
- **Rule 16:** every test uses two accounts and, for agencies, two clients of one account.

## 5. Acceptance tests (database, two tenants)

1. **Migration:**
   - every existing user is `owner`;
   - old approvals get `approver_role = 'owner'`;
   - the migration fails on a database with a user in an account org, or with an approval or live person key that uses the parent exception.
2. **Approvals:**
   - a `viewer` cannot insert an approval (`42501`), even through `decideApproval` called directly;
   - an `approver` can, and `approvals.approver_role` is stored;
   - a user of the parent org cannot approve in a child where they have no user;
   - a person who is `owner` in A1 and `viewer` in A2 cannot approve in A2.
3. **Concurrent role change:** a decision and a demotion of the same approver at the same time; the decision either commits with the old role or is refused, and never commits after the demotion has committed.
4. **Admin-only writes:** a `viewer` or `approver` cannot write a policy version, set the kill switch, resolve an UNKNOWN or set wallet limits; an `admin` can.
5. **Chat:** a chat press by a demoted identity's user decides nothing and is refused with `role_not_allowed`; a viewer's identity is sent no buttons.
6. **Roles:**
   - only an owner can set roles;
   - the last active owner can be lowered by nobody;
   - two connections where owners X and Y lower each other: exactly one commits;
   - a row with no `person_id` does not count as an owner.
7. **Guards:**
   - the runtime role cannot change a role, even after setting any session variable;
   - a user it inserts has no person, so it cannot sign in and does not count as an owner;
   - it cannot set or change `holder_person_id`;
   - the parent exception is closed for `chat_identities.user_id` as well as for approvals and keys.
8. **Keys:**
   - a person key's effective scopes drop at once when the role is lowered, without touching the key;
   - an approver can create its own person key and decide with it;
   - an approver cannot create an agent key, in the database as well as the API.
9. **Adding a client:** an `owner` who is not the account's holder cannot add a client; the holder can.
10. **Routes (API, C2):**
    - the drift test fails on a session route without a role entry, and classifies the two callbacks by path;
    - every row of §2.2 has a test that the role below the minimum gets `403 insufficient_role`;
    - a demoted admin's connect or install callback is refused.
11. **Migration safety:** each fail-on-legacy check of test 1 has a test on a database seeded with such a row.

## 6. Expected migrations (C1), split by layer (rule 11)

**Merged tests that change (hard rule 9), approved by C4 before the first code PR.** The approval of
this ADR does **not** approve these edits.

- Thanks to the default (§2.1), the merged fixtures that insert users, including `tenant()` and
  `magic-links.pg.test.ts:319`, keep working unchanged.
- **Inverted:** the cases that assert an agency (parent-org) user may act for its client, which §2.5
  closes. Known: `packages/db/test/same-org-users.test.ts:54` and `:77`, and fixtures that insert an agency user, for example `policies.pg.test.ts:47` and `api-key-scopes.pg.test.ts`. The first code PR runs the
  suite, lists every other case that goes red for this reason (file and line), and asks C4 before
  editing any of them. No other kind of merged-test edit is expected.

1. `users.role` (backfill and the checks of §2.1), the guard trigger, `organizations.holder_person_id`
   (backfill), closing the parent exception, `approvals.approver_role`, and the database checks of
   §2.6 for approvals, policy, kill switch, resolution and wallet limits. Tests 1–4, 7 and 9.
2. `membership_events`, `set_member_role` with the org lock and the last-owner trigger, the
   key-creation check of §2.3, and the chat refusal of §2.6. Tests 5, 6 and 8.

Then C2's API PRs (scope check, `403 insufficient_role`, the drift test, `POST /v1/members/:id/role`
or the route C3 specifies), and C5's UI. ADR-017a's migrations come after both.
