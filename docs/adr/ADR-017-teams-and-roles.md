# ADR-017 — Teams and roles: inviting people into a client org, and who may do what

- Status: **Proposed** (wave 2, coordinator 10/12/2026, issue #278 comment 7602694652: "nhóm + vai
  trò (mời người, ai duyệt gì)"; the founder asked for an ADR first because it touches auth and
  RLS, 7604715563)
- Date: 2026-12-11
- Ticket: wave 2 · hard rules 2, 3, 4 and 16
- Amends: ADR-005 §2.2 ("in the beta a person has exactly one `users` row", already widened by §12)
  and §2.3 ("what a session is": every user holds every human scope); ADR-001 §10 (who may decide
  an approval); ADR-008 §2.1 and §2.5 (who may write a policy or set a kill switch)
- Owner of the code that follows: the migration, the database functions and their tests are C1's;
  the routes, the e-mail and the session and key checks in `apps/api/src/auth/**` are C2's; the
  API spec and OpenAPI are C3's; the dashboard is C5's

## 1. Context

Today every `users` row of a client org can do everything a person can do in that org: decide
approvals, write the policy, set the kill switch, create API keys, add clients (ADR-005 §2.3,
§2.9, §12). That is right while one person is one org. Wave 2 adds **teams**: an owner invites
other people into a client org, and each person gets a **role** that says what they may do. A
viewer must not approve; an approver must not rewrite the policy that decides what needs approval.

What exists already and stays:

- A **person** (`people`) is a human; a **user** (`users`) is that person inside one org
  (`UNIQUE (person_id, org_id)`, 0027). Tenant scope is the user's org, never the person (ADR-005
  §2.2). A session is bound to exactly one user and one org (ADR-005 §2.3, §12 item 1).
- An agency's clients are child orgs of one account org; a person moves between the clients where
  they have a user by switching the session (ADR-005 §12).
- RLS separates orgs. It does not separate people inside one org, and this ADR does not change
  that: every member sees the org's data. Roles limit **what a member may change**, not what they
  may read (§3 item 1).

## 2. Decision

### 2.1 A role per user

`users` gains `role text NOT NULL`, one of:

| Role       | May                                                                                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owner`    | everything of `admin`, plus: change any role, remove any member, invite an `admin` or `owner`                                                                                               |
| `admin`    | everything of `approver`, plus: write the policy, set and clear the kill switch, create and revoke API keys, invite and remove `approver`s and `viewer`s, add a client (ADR-005 §12 item 9) |
| `approver` | everything of `viewer`, plus: decide approvals (dashboard, API key, chat button)                                                                                                            |
| `viewer`   | read actions, receipts, the report and the policy; nothing else                                                                                                                             |

- **Existing rows become `owner`** in the migration: today each user can do everything, so the
  change takes nothing away from anyone. New users from sign-up (`provision_account`) and from
  "add a client" (ADR-005 §12 item 9) are `owner`.
- **A role is per client org.** A person can be `owner` in client A1 and `viewer` in A2. A
  session's role is the role of its user, read on every request with the session row (no cache
  across requests), so a lowered role takes effect on the next request.
- **At least one owner.** Every client org always has at least one user with role `owner` who is
  not removed. A change that would leave none is refused by the database (§2.5), not only by the
  API.

### 2.2 Role → scopes

A person's principal (session or person API key) gets the scopes of its role, intersected with the
key's own scopes for a key:

| Scope               | owner | admin | approver | viewer |
| ------------------- | :---: | :---: | :------: | :----: |
| `actions:read`      |   ✓   |   ✓   |    ✓     |   ✓    |
| `receipts:read`     |   ✓   |   ✓   |    ✓     |   ✓    |
| `approvals:decide`  |   ✓   |   ✓   |    ✓     |        |
| `policies:write`    |   ✓   |   ✓   |          |        |
| `kill_switch:write` |   ✓   |   ✓   |          |        |
| `members:write`     |   ✓   |  ✓¹   |          |        |
| `keys:write`²       |   ✓   |   ✓   |          |        |

¹ an admin may invite, and remove, only `approver` and `viewer`. ² the session-only key routes of
ADR-005 §2.9; not a scope a key can carry.

- **Keys follow their person.** A person key's effective scopes are `key.scopes ∩ scopes(role of
key.user_id)`, computed **at use**, so lowering a role takes effect on every key of that user at
  once without rewriting the key. A key created while the person was `admin` keeps its stored
  scopes; they simply stop working above the current role. A key whose user was removed (§2.4) is
  revoked in the same transaction.
- **Agent keys are unchanged.** They hold no person scope (`PERSON_ONLY_SCOPES`, 0011 checks).
- **Creating a key** may not ask for a scope above the creator's role (`403 insufficient_role`).

### 2.3 Inviting a person

New table `invitations` (`id`, `org_id`, `email` normalised as ADR-005 §2.1, `role`,
`token_hash` (SHA-256, the token is never stored), `invited_by_user_id`, `created_at`,
`expires_at` = +7 days, `accepted_at`, `accepted_user_id`, `revoked_at`). RLS by `org_id`; the
runtime role reads it, writes only through functions.

1. **Invite** (`members:write`; an admin only for `approver`/`viewer`): `create_invitation(email,
role)` inside `withOrg`. At most `LEVYRAIL_MAX_OPEN_INVITES` (default 20) open invitations per
   org (`409 invite_limit_reached`). Inviting an address that already has a user in the org is
   `409 already_member`. A second open invitation for the same address and org replaces the first
   (the first gets `revoked_at`). The e-mail with the link is C2's (ADR-005 §2.7 sender), sent
   after commit; the link carries the token once.
2. **Accept** (`accept_invitation(token)`, in the sign-in transaction, role `levyrail_auth` as
   ADR-005a): the person signs in with the **invited address** (magic link or OAuth identity whose
   verified e-mail is that address). The function checks the token hash, not expired, not revoked,
   not accepted, and **the signed-in person's e-mail equals the invitation's**; then creates the
   `users` row (`person_id`, `role` of the invitation, display name = local part) and sets
   `accepted_at`, `accepted_user_id`. A person without a `people` row gets one as at sign-up, but
   **no** account org or sample workspace is created for an invited person (they join, they do not
   sign up). A wrong address, an unknown, expired, revoked or used token all give the same `404
not_found` (ADR-005 §12 item 6).
3. **Revoke** an open invitation (`members:write`): sets `revoked_at`.
4. **Which org.** An invitation is to one client org. An agency that wants a person in three
   clients sends three invitations; there is no account-wide membership in v1 (§3 item 3).
5. **The invited person's other orgs.** Accepting does not touch any other org of the person. In
   the session's client list (ADR-005 §12 item 8) the new org appears only if it is a client of the
   same account as the session's org; a person invited into **another account's** client reaches
   it by signing in again and choosing it (C2 decides the sign-in picker; it is a route question,
   not a database one).

### 2.4 Changing a role, removing a member

- `set_member_role(user_id, role)` (`members:write`; an admin may set only `approver`/`viewer` on a
  user who is not `owner`/`admin`). Refused if it leaves no owner.
- `remove_member(user_id)` (`members:write`, same limits). A `users` row is never deleted (it is
  referenced by approvals, events and receipts). It gets `removed_at`; in the **same
  transaction** every session of that user gets `revoked_at`, every API key of that user gets
  `revoked_at`, and every chat identity bound to that user is unbound (ADR-013). A removed user
  cannot sign in to that org, is not listed, and is refused by every check of §2.5. Refused if it
  leaves no owner. A person may remove themselves (leave), unless they are the last owner.
- Removing is not erasing: personal data of a removed user follows ADR-005 §2.8 and the erasure
  path as today.

### 2.5 Where the role is enforced

The API checks the scopes of §2.2 before a route runs (C2). The database checks again, so a bug
in one route cannot give a viewer a write (defence in depth, as `api_keys_person_scopes_need_user`
already does for agents):

- **Approvals:** a trigger on `approvals` insert refuses a row whose `approver_user_id` is removed
  or has role `viewer` (SQLSTATE `42501`). The chat path checks the same in `begin_chat_press`
  (0077), so a press by a downgraded or removed person decides nothing (this is the role that
  #995 found missing: C4 on #995, scope.md §4 item 4).
- **Policy:** the insert of a policy version refuses a `created_by_user_id` that is removed or not
  `owner`/`admin`.
- **Kill switch:** `set_kill_switch` refuses an `actor_user_id` that is removed or not
  `owner`/`admin`.
- **Members:** the functions of §2.3 and §2.4 take the caller as `actor_user_id`, which the API
  takes from the credential (the session's or key's user, never a body field), as it already does
  for `approver_user_id`. The function checks that this user is of `app.org_id`, not removed, and
  has the role the change needs.
- **What this protects against.** These checks stop a route that uses the wrong credential or forgets
  a scope check. They do not stop SQL run as the runtime role, which could name another user of the
  same org as the actor. That is the same trust as `approvals.approver_user_id` today (ADR-001 §10),
  and it stays inside one org (RLS). A per-request `app.user_id` set from the credential would close
  it; it is noted as a follow-up for the audit (§3 item 5), not part of v1.
- **Last owner:** a constraint trigger, deferred to commit, on `users` refuses any transaction that
  leaves a client org with users but no active owner.

### 2.6 Events (hard rule 3)

Append-only `membership_events` (`org_id`, `kind` ∈ `invited`, `invitation_revoked`, `joined`,
`role_changed`, `removed`; `subject_user_id` or `invitation_id`; `actor_user_id`; `from_role`,
`to_role`; `at`), written in the same transaction as the change. No e-mail address in the event
(the invitation row holds it and follows §2.8 retention). The receipt of an action records the
approver's role at decision time (`approvals.approver_role`, set by the trigger of §2.5), so a
later role change never rewrites what a receipt says (hard rule 4 spirit: what was true at the
decision stays).

### 2.7 What does not change

- RLS is still by org only. Every member reads everything of the org (§3 item 1).
- The approval rule is unchanged: one approval decides an action; any `owner`/`admin`/`approver`
  may give it. "Who approves what" beyond the role (two approvers, an approver per rule) is not in
  v1 (§3 item 2).
- An agent never approves (ADR-001 §10).

## 3. Rejected or later

1. **Row-level visibility per member** (a viewer sees only some agents): needs per-person RLS and
   breaks "one org per request is the whole scope". Later, with its own ADR.
2. **Approvers per policy rule, or N-of-M approvals:** changes the meaning of an approval (hard rule 4) and of the receipt. Later, with its own ADR; the role column here does not block it.
3. **Account-wide membership** (one invitation for every client of an agency): convenient, but it
   would give a person rows in orgs added later without an act in those orgs. v1 is per client.
4. **Custom roles:** four fixed roles cover the wave-2 ask.
5. **The acting user set by the database session** (`app.user_id` next to `app.org_id`, set only
   from the credential, and every actor column defaulted from it): it would also hold against SQL
   run as the runtime role. It changes every write path that records an actor, so it is a question
   for the 24/12 audit, not part of this ADR.

## 4. Effect on the hard rules

- **Rule 2:** the role is read from the credential's user, never from a body. A foreign org's user,
  invitation or member id answers the generic 404.
- **Rule 3:** each change and its `membership_events` row commit together.
- **Rule 4:** the approver's role is stored on the approval; a later change does not alter a
  decided approval or its receipt.
- **Rule 16:** every test uses two orgs (two accounts) and, for agencies, two clients of one account.

## 5. Acceptance tests (database, two tenants)

1. Migration: every existing user is `owner`; `provision_account` and "add a client" create
   `owner`s.
2. A `viewer` cannot insert an approval (42501), even through `decideApproval` called directly; an
   `approver` can; a removed user cannot; `approvals.approver_role` is stored.
3. A `viewer` or `approver` cannot write a policy version or set the kill switch; an `admin` can.
4. Invite → accept with the right address creates a user with the invited role and a `joined`
   event; a wrong address, an expired, revoked, used or foreign token gives the same not-found
   answer; org B never sees org A's invitations.
5. An admin cannot invite an `owner`/`admin`, cannot change an owner's role, cannot remove an
   owner. The last owner can be neither lowered nor removed, nor leave.
6. Removing a member revokes their sessions and keys and unbinds their chat identities in the same
   transaction; their chat press decides nothing.
7. A person key's effective scopes drop at once when the role is lowered, without touching the key.
8. A person who is `owner` in A1 and `viewer` in A2 (same account) has the A2 limits in an A2
   session after a switch (ADR-005 §12).

## 6. Expected migration (C1)

One migration: `users.role` and `users.removed_at`; `invitations`; `membership_events`;
`approvals.approver_role`; the functions of §2.3–§2.4; the triggers of §2.5; grants (runtime role:
read `invitations` and `membership_events` of its org, execute the member functions; `levyrail_auth`:
execute `accept_invitation`). Tests as §5. Routes, e-mail and the scope check in the API follow in
C2's PRs after the migration is merged.
