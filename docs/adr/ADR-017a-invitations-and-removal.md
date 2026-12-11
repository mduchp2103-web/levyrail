# ADR-017a — Inviting a person into a client org, removing a member, and erasure of a shared org

- Status: **Proposed** (wave 2, follows ADR-017, merged in #1292; its §3 item 6 lists what this ADR
  must decide before any of its code)
- Date: 2026-12-11
- Ticket: wave 2, teams + roles · hard rules 2, 3, 4, 10 and 16
- Amends: ADR-005 §2.1 (a magic link may carry an invitation), §2.2 (an invited person gets no
  account or sample workspace), §2.8 (retention of an invitation's address), §12 item 2 (which orgs
  a session may switch to) and §12 item 13 (erasure of a shared org); ADR-017 §2.1 (the definition
  of an active owner gains `removed_at IS NULL`)
- Owner of the code that follows: migrations, database functions and their tests are C1's; the
  invitation e-mail, the sign-in routes and the session check are C2's; the API spec is C3's; the
  invitation page and the members screen are C5's

## 1. Context

ADR-017 gives each user of a client org a role. What it does not give is a way to put a second
person into an org, or to take one out. The code of today makes three things hard:

1. **Sign-in always provisions or lands on the oldest user.** `sign_in_with_magic_link` (0072,
   also behind the OAuth sign-in, which mints a magic-link token) creates an account org and a
   "Sample workspace" for a new address, and otherwise binds the session to the person's oldest
   `users` row (`ORDER BY u.created_at, u.id LIMIT 1`). An invited person who signs in today would
   get a workspace they did not ask for, and an existing person would land on their own org, not
   on the one they were invited to.
2. **A session switches only between clients of the same account** (`session_client_targets`,
   0089; ADR-005 §12 item 2). A person invited into another account's client could never reach it.
3. **Erasure refuses a shared org.** `erase_account` (0068) erases every org where the person has a
   user and every child of those, and refuses (`refused_shared_account`) when any of them has a user
   of another person. With teams, neither the inviter nor the invited person could ever be erased.
   ADR-005 §12 item 13 left this to a later ADR.

## 2. Decision

### 2.1 The invitation

New table `invitations`:

| Column                                          | Value                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------- |
| `id`, `org_id`                                  | the client org invited into                                                 |
| `email`                                         | normalised as ADR-005 §2.1                                                  |
| `role`                                          | `admin`, `approver` or `viewer` (never `owner`: ownership is given by §2.5) |
| `token_hash`                                    | SHA-256 of a 32-byte random token; the token is never stored                |
| `invited_by_user_id`                            | a user of exactly `org_id` (same-tenant check)                              |
| `created_at`, `expires_at`                      | `expires_at` = +7 days                                                      |
| `accepted_at`, `accepted_user_id`, `revoked_at` | at most one of `accepted_at` / `revoked_at` is set                          |

- RLS by `org_id`. The runtime role has **no** `SELECT` on the table: the open invitations of an org,
  with their addresses, are listed only through a function that requires an active `owner` or
  `admin` of that org (ADR-017 `members:write`). A viewer never sees an invitee's address.
- `create_invitation(actor_user_id, email, role)`:
  - The actor must be an active `owner`/`admin` of the org, and an admin may invite only
    `approver`/`viewer` (ADR-017 §2.2).
  - It refuses when the org is locked (ADR-005 §2.4) and when the address already has an
    **active** user in the org (`409 already_member`).
  - A second open invitation for the same address and org revokes the first.
  - **Limits:** at most 20 open invitations per org (`409 invite_limit_reached`), and new invitations
    counted in `rate_limit_buckets` (ADR-005 §2.5): at most 50 per org per day and 3 per address per
    day (`429 rate_limited`). The address bucket is keyed by an HMAC of the address, never the
    address itself.
  - It returns the token once, for C2's e-mail. The e-mail is sent after commit; it names the
    inviter's display name and the org's name as plain text, and the link carries the token in the
    URL **fragment** (`/invite#<token>`), so it is not sent to any server in a request line or a
    `Referer`.
- `revoke_invitation(actor_user_id, invitation_id)`: same role rule; sets `revoked_at`.
- Each of these writes a `membership_events` row (`invited`, `invitation_revoked`) in the same
  transaction (hard rule 3). The event never holds the address.

### 2.2 Accepting: the invitation rides on a sign-in link

Proof that the person owns the invited address is the same as for any sign-in: a magic link
e-mailed to that address, or an OAuth identity whose **verified** address it is (ADR-011; the
OAuth sign-in already refuses an unverified address, `email_not_verified`).

1. The invitation page (C5) reads the token from the fragment and offers "Continue with e-mail" or
   "Continue with Google/GitHub".
2. **E-mail:** `POST /v1/auth/magic-link` takes an optional `invitation_token`. `create_magic_link`
   then requires a live invitation whose hash matches and whose address equals the requested
   address. If so, the magic-link row stores `invitation_id`. If not, **no e-mail is sent and nothing
   is stored**, and the answer is the same `202` as for any request (no oracle on invitations).
   - The link's lifetime stays 15 minutes (ADR-005 §2.1). The invitation's 7 days only bound when a
     link may be requested.
3. **OAuth:** `oauth_begin_login` takes the same optional token and stores the invitation id on the
   flow. `oauth_complete_login` copies it to the minted token **only if** the provider's verified
   address equals the invitation's. Otherwise it mints a plain sign-in token with no invitation,
   which is the sign-in the person would get without the invitation.
4. **The sign-in transaction** (`sign_in_with_magic_link`, extended). When the consumed token
   carries an `invitation_id`, the function takes the accept path **instead of** provisioning:
   - It consumes the invitation in one statement: `UPDATE invitations SET accepted_at = now() WHERE
id = $id AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() AND email =
$token_email RETURNING org_id, role, invited_by_user_id`.
   - The inviter must still be an active user of that org whose role may invite that role (ADR-017
     §2.2).
   - The target org must not be locked, and the person must not be erased (`people.deleted_at`).
   - If any of these fails, the function returns nothing, exactly like an unknown or used token.
     **Nothing is provisioned**, and the API answers as for any invalid link.
   - A new address gets a `people` row and **no account org, no sample workspace**.
   - The user in the invited org is created with the invitation's role, passed **explicitly**
     (never the column default `owner`, ADR-017 §2.1). A removed user of that person in that org is
     **reactivated** instead (`removed_at` cleared, role set). An active user is left as it is, and
     its role is not changed by an invitation.
   - The new session is bound to the **invited org**.
   - It writes `joined` (`membership_events`) and `signed_in` (`auth_events`) in the same
     transaction.
5. A person invited into several orgs accepts each invitation separately.

### 2.3 Which org a sign-in lands on, and which orgs a session may switch to

- **Landing without an invitation:** the person's oldest **active** user (ADR-017 adds
  `removed_at`). If the person has no active user, the sign-in returns nothing, like an invalid
  link (today that raises `integrity_constraint_violation`, a `500`).
- **Switching (amends ADR-005 §12 item 2):** `session_client_targets` lists every `seller` org where
  the person has an **active** user, in **any** account, not only the session's own account.
  - It returns the account's name with each, so the dashboard can group them.
  - A session is still bound to exactly one org, and the switch still replaces the session (§12
    items 1, 3 to 7 unchanged).
  - This is how a person invited into another account's client reaches it after an ordinary sign-in.
- `add_client_org` and every other function that picks a user by `person_id` skip removed users.
  `resolve_session` refuses a session whose user is removed, as a defence in depth: removal also
  revokes the session (§2.4).

### 2.4 Removing a member, and leaving

- `removed_at` on `users`. A removed user is never deleted, because approvals, events and receipts
  reference it. The active-owner definition of ADR-017 §2.1 gains `removed_at IS NULL`.
- `remove_member(actor_user_id, user_id, revoke_agent_keys boolean DEFAULT true)`:
  - It takes the org row `FOR NO KEY UPDATE`, as ADR-017 §2.4, and follows the role rules of
    ADR-017 §2.2.
  - In the **same transaction**, it:
    - sets `removed_at`;
    - revokes every session of that user;
    - revokes every person key of that user;
    - revokes every chat identity bound to that user (`state = 'revoked'`, `revoked_at` set,
      ADR-013);
    - revokes every open invitation that user created;
    - unless `revoke_agent_keys` is false, revokes every agent key with `created_by_user_id` = that
      user, because the person may have kept a copy of the secret. The members screen (C5) shows
      these keys and lets the remover keep them on purpose.
  - It writes `removed` (or `left`, when the actor is the user) to `membership_events`.
- **Demoting** a user (ADR-017 `set_member_role`) to a role that may not invite revokes that user's
  open invitations in the same transaction.
- **Leaving:** a person may remove themselves (`left`), unless they are the last active owner.
- **The account's holder** (ADR-017 §2.5) cannot be lowered, removed or made to leave in the
  clients of their own account by anyone, including by themselves. An invited owner therefore cannot
  lock the agency out of its own client. A holder hands an account over only through the operator
  command `set_account_holder`.
- **Re-inviting** a removed person works (§2.2 item 4 reactivates the row). `already_member` counts
  only active users.

### 2.5 Making someone an owner

An owner may raise an active member to `owner` with `set_member_role` (ADR-017 §2.4). An
invitation never grants `owner` directly, so ownership always needs an act by an existing owner on
a person who has already proved their address.

### 2.6 Erasure of a person in shared orgs (amends ADR-005 §12 item 13)

`erase_account(person)` divides the person's orgs into two sets:

- **Own orgs:** the account org whose `holder_person_id` is the person, and its clients. They are
  erased as today, but only when no **other** person has an **active** user in them. Otherwise the
  operator gets `refused_shared_account`, and the holder must first remove those members. Removed
  users of other people do not block: their rows in an erased org are redacted with it.
- **Joined orgs:** every other org where the person has a user. These orgs are **not** erased,
  because they belong to someone else. In each:
  - the person's user is removed (as §2.4, with `revoke_agent_keys` true);
  - its display name is replaced by `Erased user`;
  - its chat identities are revoked.

  Approvals and events keep their `user_id`, now pointing at a redacted row, so receipts stay whole
  but no longer name the person. The person cannot be erased while they are the last active owner of
  a joined org (`refused_last_owner`): another owner must be made first.

- The `people` row is erased as today. The erasure request records both sets.
- **A gap closed on the way:** today's erasure (`erasure_apply`, last in 0104) renames the orgs and the
  address but leaves `users.display_name`, which is the local part of the address at sign-up. Every
  user of the person, in own and joined orgs, gets `Erased user`.
- Erasure of a person who is not a holder (they only joined orgs) erases no org at all.

### 2.7 Lock and retention

- Locking an account (ADR-005 §2.4) locks its orgs. It refuses new invitations into them and
  accepting invitations into them. It does not stop the account's people from working in **another**
  account's client where they are members. There is no person-level lock in v1.
- The address in `invitations` is personal data. It is replaced by the redaction marker 90 days after
  the invitation is accepted, revoked or expired (ADR-005 §2.8), by the housekeeping job (one more step in it).

## 3. Rejected

1. **The invitation link is itself a magic link.** A sign-in link lives 15 minutes, an invitation 7
   days. Making one link do both would either stretch the sign-in link's lifetime or make
   invitations expire before they are read.
2. **Accepting inside an existing session.** A new address has no session, and signing in first
   would provision an unwanted workspace. Accepting in the sign-in transaction serves both new and
   existing people with one path.
3. **A sign-in target parameter** (choose the org at sign-in). Widening the switch list (§2.3) gives
   the same reach with one fewer path, and keeps "one session, one org".

## 4. Effect on the hard rules

- **Rule 2:** the org of an invitation is fixed when it is created by a member of that org. A person
  enters an org only by proving the invited address. Every bad token, foreign id or wrong address
  gets the same answer.
- **Rule 3:** every change (invite, revoke, join, remove, leave) and its event commit together.
- **Rule 4:** removal and erasure never change an approval or its receipt, only how the person is
  named.
- **Rule 10:** no new secret is stored; the token is stored as a hash only.
- **Rule 16:** every test uses two accounts and, for the switch, clients of two accounts.

## 5. Acceptance tests (database, two accounts)

1. **Invite:**
   - an admin can invite `approver`/`viewer`, never `owner`/`admin`;
   - a viewer cannot invite;
   - 21 open invitations are refused;
   - the per-org and per-address daily limits hold;
   - a viewer cannot read invitee addresses;
   - a locked org cannot invite;
   - an active member gets `already_member`.
2. **Magic link with an invitation:**
   - the right address stores `invitation_id`;
   - a wrong address, a foreign, expired, revoked or used token sends nothing and stores nothing, with the same answer as success.
3. **Accept:**
   - a new address gets a user with exactly the invited role, a session on the invited org, and **no** account or sample workspace;
   - an existing person's session lands on the invited org;
   - a removed member is reactivated;
   - a second use of the token fails;
   - an inviter who was demoted or removed in between makes the accept fail;
   - a locked target org refuses;
   - an erased person is refused.
4. **OAuth:**
   - a verified address equal to the invitation's accepts;
   - a different verified address signs in without accepting.
5. **Landing and switch:**
   - a person with no active user gets the invalid-link answer, not a `500`;
   - removed users are never landed on or listed;
   - a member of clients of two accounts sees both in the client list and can switch to each;
   - a person never sees an org where they have no active user.
6. **Remove:**
   - in one transaction: sessions, person keys, chat identities, open invitations, and (by default) agent keys the person created are revoked;
   - the removed person's chat press decides nothing;
   - the last owner and the holder cannot be removed;
   - an invited owner cannot lower or remove the holder;
   - two concurrent removals never leave an org with no owner.
7. **Erasure:**
   - a holder whose clients have other active members is refused;
   - after removing them, erasure succeeds and the other people's own orgs are untouched;
   - a person who only joined orgs is erased without erasing any org, and their approvals in those orgs remain with a redacted name;
   - the last owner of a joined org is refused.
8. **Retention:** an invitation's address is redacted 90 days after it ends.

## 6. Expected migrations (C1), after ADR-017's two

1. `users.removed_at`, the active-owner change, `remove_member`, leave, the holder protection, and
   every person-picking function skipping removed users (landing, switch list, `add_client_org`,
   `resolve_session`). Tests 5 and 6.
2. `invitations`, `create_invitation`, `revoke_invitation`, the list function, the limits, the
   invitation on `magic_link_tokens` and `oauth_flows`, the accept path in
   `sign_in_with_magic_link`, and the retention step. Tests 1 to 4 and 8.
3. `erase_account` in two sets. Test 7.

Merged tests that change are expected only where today's behaviour is reversed on purpose: the
refusal of a shared org in the erasure tests, and the same-account-only switch list (ADR-005 §12
item 2). Each code PR lists the red cases by file and line and asks C4 before editing them (hard
rule 9).
