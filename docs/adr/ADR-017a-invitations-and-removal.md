# ADR-017a — Inviting a person into a client org, removing a member, and erasure of a shared org

- Status: **Proposed** (wave 2, follows ADR-017, merged in #1292; its §3 item 6 lists what this ADR
  must decide before any of its code)
- Date: 2026-12-11
- Ticket: wave 2, teams + roles · hard rules 2, 3, 4, 10 and 16
- Amends:
  - ADR-005 §2.1: a magic link may carry an invitation.
  - ADR-005 §2.2: an invited person gets no account or sample workspace.
  - ADR-005 §2.4: landing when one account is locked.
  - ADR-005 §2.8: retention of an invitation's address.
  - ADR-005 §12 item 2: which orgs a session may switch to.
  - ADR-005 §12 item 13: erasure of a shared org.
  - ADR-017 §2.1 and §2.6: "not removed" joins the bare role checks; "active member" is defined for owners, landing and switching.
  - The append-only rule on `users` (0013), narrowed for removal and reactivation (§2.5).
- Owner of the code that follows: migrations, database functions and their tests are C1's; the
  invitation e-mail, the sign-in routes and the session check are C2's; the API spec is C3's; the
  invitation page and the members screen are C5's

## 1. Context

ADR-017 gives each user of a client org a role. It gives no way to put a second person into an org,
or to take one out. The code of today makes three things hard:

1. **Sign-in always provisions or lands on the oldest user.** `sign_in_with_magic_link` (0072, also
   behind the OAuth sign-in, which mints a magic-link token) creates an account org and a "Sample
   workspace" for a new address, and otherwise binds the session to the person's oldest `users`
   row. An invited person would get a workspace they did not ask for, or land on their own org.
2. **A session switches only between clients of the same account** (`session_client_targets`, 0089;
   ADR-005 §12 item 2). A person invited into another account's client could never reach it.
3. **Erasure refuses a shared org.** `erase_account` (0068) erases every org where the person has a
   user, plus the children of those, and refuses (`refused_shared_account`) when any of them has a
   user of another person. ADR-005 §12 item 13 left this to a later ADR. While checking this, a
   separate bug was found: the **account org** (the parent) is never in that set, so its name
   `<local part>'s account` survives erasure. Issue #1297 tracks the fix. It is not part of this ADR,
   but §2.7 is written so that the fix and this design agree.

## 2. Decision

### 2.1 Active member, and where every check reads it

- **Not removed** = a `users` row with `removed_at IS NULL`.
- **Active member** = a `users` row with `person_id IS NOT NULL AND removed_at IS NULL`. ADR-017's
  "active owner" becomes an active member with `role = 'owner'`. Counting owners, landing, the
  switch list, the inviter's check and `already_member` read **active member**.
- **Every actor check of ADR-017 now requires a user that is not removed**, not only a role. That covers:
  - the approvals insert trigger;
  - `begin_chat_press`;
  - `check_policy_own_org`;
  - `set_kill_switch`;
  - `set_wallet_limit`;
  - the UNKNOWN-resolution trigger;
  - the agent-key creation check;
  - the role checks at the end of multi-step flows (ADR-017 §2.2).

  A removed user's id is refused by each of them, even if a live chat identity or key for it still
  existed. These checks do **not** require `person_id IS NOT NULL`: a personless row can never be
  removed (removal and leaving act only on rows with a person, §2.5), so for real users "not
  removed" and "active member" are the same, and the shared test fixture's personless approver
  (`packages/db/test/action-fixtures.ts`, `tenant()`) keeps working unchanged. The personless
  runtime "owner" stays the open gap of ADR-017 §3 item 5 (audit list of 24/12).

- **Which org.** Every function of this ADR that acts in an org (create, revoke and list
  invitations; set a role; remove a member) is `SECURITY DEFINER` and takes the org **only from
  `app_current_org_id()`** (0002), which `withOrg` sets from the credential. The actor, and the target
  user or invitation, must belong to exactly that org. Otherwise the answer is the same `not_found`
  as for an unknown id, as `confirm_chat_identity` already does. No function derives the org from a
  row it was given.

### 2.2 The invitation

New table `invitations`:

| Column                                          | Value                                                                                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `id`, `org_id`                                  | the client org invited into                                                                               |
| `email`                                         | normalised as ADR-005 §2.1                                                                                |
| `role`                                          | `admin`, `approver` or `viewer` (never `owner`, §2.6)                                                     |
| `token_hash`                                    | SHA-256 of a 32-byte random token made by the API; the token is never stored                              |
| `invited_by_user_id`                            | a user of exactly `org_id` (same-tenant check)                                                            |
| `created_at`, `expires_at`                      | `expires_at` = +7 days                                                                                    |
| `accepted_at`, `accepted_user_id`, `revoked_at` | `CHECK ((accepted_at IS NULL) = (accepted_user_id IS NULL))`; at most one of `accepted_at` / `revoked_at` |

- RLS by `org_id`. The runtime role has **no** `SELECT` on the table: the open invitations of an org,
  with their addresses, are listed only through a function that requires an active `owner` or
  `admin` of the current org. A viewer never sees an invitee's address. The two-tenant RLS test
  covers the table itself.
- `create_invitation(actor_user_id, email, role, token_hash)`. The API makes the token and passes
  only its hash, as for `create_magic_link`, so the token never appears in a statement or a log.
  - The actor must be an active `owner`/`admin`; an admin may invite only `approver`/`viewer`.
  - It is refused when the org is locked (ADR-005 §2.4) or erased (`org_content_erasures`), and
    when the address already has an **active** member in the org (`409 already_member`). A
    removed member is not "already a member": they can be invited again (§2.5).
  - A second open invitation for the same address and org revokes the first.
  - **Limits**, counted in `rate_limit_buckets` (ADR-005 §2.5); addresses are always keyed by an
    HMAC, never stored there:

    | Limit                      | Value               | Refusal                    |
    | -------------------------- | ------------------- | -------------------------- |
    | open invitations per org   | 20                  | `409 invite_limit_reached` |
    | per (org, address) per day | 3                   | `429 rate_limited`         |
    | per address per day        | 10, across all orgs | `429 rate_limited`         |
    | per account per day        | 50, all its clients | `429 rate_limited`         |

- `revoke_invitation(actor_user_id, invitation_id)`: same role rule; sets `revoked_at`.
- **The e-mail** (C2) is sent after commit, and its link carries the token in the URL **fragment**
  (`/invite#<token>`), on the app's own origin only. It quotes the org's and inviter's names as
  unverified text ("You were invited to «X» by «Y». If you do not know them, ignore this e-mail.").
  The token never reaches a log.
- `membership_events` gains `invitation_id` (with a same-tenant check). `invited` and
  `invitation_revoked` are written in the same transaction (hard rule 3). The event never holds the
  address.

### 2.3 Accepting: the invitation rides on a sign-in link

Proof that the person owns the invited address is the same as for any sign-in: a magic link
e-mailed to that address, or an OAuth identity whose **verified** address it is (ADR-011; the OAuth
sign-in already refuses an unverified address, `email_not_verified`).

1. The invitation page (C5) reads the token from the fragment and offers "Continue with e-mail" or
   "Continue with Google/GitHub".
2. **E-mail:** `POST /v1/auth/magic-link` takes an optional `invitation_token`. `create_magic_link`
   then requires a live invitation whose hash matches and whose address equals the requested
   address. If so, the magic-link row stores `invitation_id`. If not, **no e-mail is sent and nothing
   is stored**, and the answer is the same `202` as for any request (no oracle on invitations).
   - The link's lifetime stays 15 minutes (ADR-005 §2.1). The invitation's 7 days only bound when a
     link may be requested.
   - **`LEVYRAIL_SIGNUPS_ENABLED=false`** keeps its meaning of today: no sign-in route exists, and the
     e-mail provider may be `console` or `fake`, which print links into logs. So with sign-ups
     disabled, `create_invitation` (which needs its e-mail) and accepting both answer `503`, like
     every sign-in. Membership while sign-ups are closed would need a separate flag that requires a
     real provider; that is an ADR-005 amendment, not part of this ADR.
   - The request goes through the Turnstile check and the per-IP limits of ADR-005 §2.5–§2.6 like
     any magic-link request.
3. **OAuth:** `oauth_begin_login` takes the same optional token and stores the invitation id on the
   flow (the `oauth_flows` columns and their checks change accordingly). `oauth_complete_login`
   copies it to the minted token only if the provider's **verified** address equals the
   invitation's. Otherwise:
   - the browser that began the flow gets `invitation_address_mismatch`, an answer that names no
     address;
   - nothing is minted, so no account is provisioned by accident.
4. **A known OAuth identity.** If `(provider, subject)` already belongs to a person whose stored
   address differs from the invitation's, the invitation is still accepted when the provider's
   current verified address equals the invitation's: the proof is the verified address at accept
   time. The accept is for that existing person, and their stored address does not change.
5. **The sign-in transaction** (`sign_in_with_magic_link`, extended). When the consumed token
   carries an `invitation_id`, the function takes the accept path **instead of** provisioning.
   **Lock order**, the same in every function of this ADR and in erasure. **The erasure gate is
   always the first lock taken, in every function of this ADR**: the **erasure gate** of
   the org (`erasure_pass(org)`, 0064, which takes the org's gate row `FOR UPDATE` for a moment and keeps `erasure_holds` `FOR SHARE`, so it conflicts with `erase_account`'s `erasure_lock` exactly where it must), then `people`, then `organizations` by id, then `users`, then
   `invitations`. `remove_member`, `set_member_role` and the accept path call `erasure_pass` on the
   org before they take any other lock, so an erasure never waits on them while holding the gate,
   and they never hold `people` or the org row while waiting on the gate. **Step 0**, before step 1: the accept path calls `erasure_pass(invited org)` first. At sign-in there is no credential
   org: the invited org comes from the invitation row the consumed token names. This is the one
   place where §2.1's `app_current_org_id()` rule does not apply; the token itself, stored only
   as a hash, is the proof.
   1. It takes the `people` row of the token's address (or of the known OAuth identity) `FOR SHARE`,
      when one exists. An erased person (`deleted_at` set) is refused.
   2. It takes the invited org's row `FOR NO KEY UPDATE`, as ADR-017 §2.4. The org must not be
      locked or erased.
   3. It takes the inviter's `users` row `FOR SHARE`. The inviter must still be an active member
      whose role may invite that role.
   4. It consumes the invitation in one statement: `UPDATE invitations SET accepted_at = now(),
accepted_user_id = $user WHERE id = $id AND accepted_at IS NULL AND revoked_at IS NULL AND
expires_at > now() AND email = $token_email RETURNING …`.
   5. **If any step fails, the function raises.** The whole transaction rolls back: the magic-link
      token is not consumed, the invitation is not used, and nothing is provisioned. The API answers
      as for an invalid link. The person can request a new link while the invitation lives.
   6. A new address gets a `people` row and **no account org, no sample workspace**.
   7. The user in the invited org is created with the invitation's role, passed **explicitly** (never
      the column default `owner`, ADR-017 §2.1). A removed user of that person in that org is
      **reactivated** instead (§2.5). An active member is left as it is: its role is not changed by
      an invitation, and the invitation is still marked accepted.
   8. The new session is bound to the **invited org**. `joined` (`membership_events`) and `signed_in`
      (`auth_events`) are written in the same transaction. The deferred last-owner trigger of
      ADR-017 §2.4 covers this transaction too.
6. A person invited into several orgs accepts each invitation separately.

### 2.4 Which org a sign-in lands on, and which orgs a session may switch to

- **Landing without an invitation:** the person's oldest active member row **in an org that is not
  locked**. If every such org is locked, the sign-in raises `LRS02` as today.
- **A person with no active member row and no account they hold** (they were invited, then removed
  or left everywhere) is treated as a **new sign-up**: an account and a sample workspace are
  provisioned for their existing `people` row, behind the sign-up limit per IP of ADR-005 §2.2.
  - An erased person (`deleted_at` set) is refused before this branch and never provisioned.
  - Two parallel sign-ins must not provision twice. The function takes the `people` row `FOR NO KEY
UPDATE` and re-checks "no active member, no account held" under that lock. A unique index on `organizations.holder_person_id` is the backstop; the migration first checks that the ADR-017 backfill left no person holding two accounts, and fails on a duplicate instead of guessing.
  - They are never locked out of Levyrail for having been removed.
- **Switching (amends ADR-005 §12 item 2):** `session_client_targets` lists every `seller` org where
  the person is an **active member**, in **any** account, not only the session's own account.
  - It returns the **client's** name only, never the account org's name: the default account name
    holds the holder's address local part.
  - With each entry it returns `own_account` (the person is the holder of that client's account) and
    an opaque group key per account (not the account id). The dashboard (C5) marks every client that
    is not the person's own, for example "shared with you by «inviter»". A look-alike client from
    another account ("Acme prod", or a second "Sample workspace") is therefore never shown as if it
    were the person's own.
  - A session is still bound to exactly one org, and the switch still replaces the session (§12 items
    1 and 3 to 7 unchanged).
  - This is how a person invited into another account's client reaches it after an ordinary sign-in.
  - The `add_client_org` replay lookup goes through this list, and its test is re-run with clients of
    two accounts.
- `resolve_session` refuses a session whose user is removed, as a defence in depth: removal also
  revokes the session (§2.5).

### 2.5 Removing a member, leaving, and reactivating

- **`users` stays append-only, with one narrow exception.** The guard of 0013 (`users_append_only`)
  gains a users-specific exception, allowed only when `current_user` is the table owner (inside
  this ADR's `SECURITY DEFINER` functions):
  - `removed_at`: null → a time (remove, leave);
  - `removed_at`: a time → null, together with `role` (reactivate on accept);
  - `role` (ADR-017 `set_member_role`);
  - `display_name` → `Erased account` (erasure in joined orgs, §2.7).

  Every other column, and every change by the runtime role, is refused as today. A test asserts that
  the runtime role still cannot `UPDATE` `users`.

- `remove_member(actor_user_id, user_id, revoke_agent_keys boolean DEFAULT true)`:
  - It follows the lock order of §2.3, with the org row `FOR NO KEY UPDATE`, and the role rules of
    ADR-017 §2.2.
  - The target must have a person (`person_id IS NOT NULL`); a personless row answers `not_found`,
    as an unknown id. The guard also refuses setting `removed_at` on a row without a person, so a
    personless row can never be removed (§2.1 relies on this).
  - In the **same transaction**, it:
    - sets `removed_at`;
    - revokes every session of that user (which also ends any connect or Slack-install flow the user
      began, since those flows are bound to the session);
    - revokes every person key of that user;
    - revokes every chat identity bound to that user (`state = 'revoked'`, `revoked_at` set,
      ADR-013);
    - marks the user's unused `chat_link_codes` and pending `email_checks` used;
    - revokes every open invitation that user created;
    - unless `revoke_agent_keys` is false, revokes every agent key with `created_by_user_id` = that
      user, because the person may have kept a copy of the secret.
  - It writes `removed` (or `left`, when the actor is the user) to `membership_events`.
  - **Alert routes.** Org `notification_destinations` equal to the removed person's address or chat
    destination are **not** deleted silently. The function returns them with the agent keys, and the
    members screen (C5) shows both to the remover, who keeps or removes each. The default in the
    screen is remove.
- **Demoting** a user (ADR-017 `set_member_role`) to a role that may not invite revokes that user's
  open invitations in the same transaction.
- **Leaving:** a person may remove themselves (`left`), unless they are the last active owner.
- **The account's holder** (ADR-017 §2.5) cannot be lowered, removed or made to leave in the clients
  of their own account, by anyone including themselves. An invited owner therefore cannot lock the
  agency out of its own client. A holder hands an account over only through the operator command
  `set_account_holder`.
- **Reactivating:** accepting a new invitation reactivates a removed member's row (§2.3 item 5.7).
  Their chat identities stay revoked: they link again. Their keys stay revoked.

### 2.6 Making someone an owner

An owner may raise an active member to `owner` with `set_member_role` (ADR-017 §2.4). An invitation
never grants `owner` directly, so ownership always needs an act by an existing owner on a person who
has already proved their address.

### 2.7 Erasure of a person in shared orgs (amends ADR-005 §12 item 13)

`erase_account(person)` divides the person's orgs into two sets.

**Own orgs** are the account org whose `holder_person_id` is the person, and all its clients.
Including the account org is new. #1297 fixes that part first, on its own, before §6 item 6, and this design keeps it.

- They are erased as today, with today's preconditions (`erasure_lock`, all locked,
  `refused_active_actions`, legal hold), applied to **own orgs only**.
- They are erased only when no **other** person has an **active** member row in them. Otherwise the
  answer is `refused_shared_account`, and the holder must first remove those members.
- Removed users of other people do not block. Their rows in an erased org are redacted with it, by
  the existing `erasure_columns` entry (0067: `display_name` → `Erased account`).
- Every invitation of an own org (other people's addresses) is redacted with it.

**Joined orgs** are every other org where the person has a user. They are **not** erased, because they
belong to someone else, and they are **not** locked or checked for erasure preconditions. In each
one, under that org's row `FOR NO KEY UPDATE` (lock order of §2.3):

- **The last active owner is refused.** If the person is the last active owner, erasure fails with
  `refused_last_owner`; another owner must be made first.
- **Removal.** The person's user is removed (§2.5, `revoke_agent_keys` true) and its `display_name`
  set to `Erased account`. That is the same tombstone as 0067, so no merged test changes meaning.
- **The person's personal data in that org is deleted or redacted:**
  - their chat identities (`external_id`, `destination`, `destination_label`), unused
    `chat_link_codes`, and `chat_deliveries` to them;
  - `notification_destinations` equal to their address or chat destination, and those values inside
    `notification_settings_events.before/after`;
  - their `email_checks`.
- **Approvals and events keep their `user_id`**, now pointing at a redacted row. Receipts read the
  name live (no stored hash), so they stay whole and show `Erased account`.

**Everywhere else:**

- Every **open invitation addressed to the person**, in any org, is revoked, and its address
  redacted. An `invitation_revoked` event is written in each of those orgs in the same transaction
  (rule 3).
- The `people` row is erased as today. The erasure request records both sets.
- An erasure test asserts that, after it, no table of a joined org still holds the address, the chat
  id or the old display name.
- A person who only joined orgs is erased without erasing any org.

### 2.7a The first step of §2.7, before removal and invitations exist (proposed 28/12/2026)

**Status: proposed; needs maintainer approval.** Decided here, §2.7 alone can be built without the
rest of this ADR (`users.removed_at`, `remove_member`, `invitations`). Until §2.5 and §2.2 are built,
this section says where the erasure differs from §2.7. Everything that is not named here is as §2.7 says.

**Why now.** A person who is a member of someone else's client org cannot be erased today: the
erasure answers `refused_shared_account`, although nothing of the other org needs to go.

**Which orgs are own.** The account whose `holder_person_id` is the person, and its clients; a person
who holds no account has none. Every other org where the person has a user is joined. Where the
account of such an org has no recorded holder, nothing is guessed: the erasure answers
`refused_no_holder` and changes nothing, and the operator records the holder first
(`set_account_holder`).

**An erased person is no member.** Until `removed_at` exists, a user whose person has `deleted_at` set
is not an active member. The count of owners, `refused_shared_account` and `erasure_roots` skip it.
Otherwise the erased user would block the other account's own erasure for good, and would still count as
an owner.

**Locks.** In id order: the erasure gate of every own org is kept (`erasure_lock`) and the gate of every
joined org is passed (`erasure_pass`). Then the `people` row. Then every org row, own and joined, in one
statement in id order, `FOR NO KEY UPDATE`. No gate is taken once an org row is held.

**In a joined org:**

| What                                                                                                                                 | How                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| sessions, OAuth flows, unused link codes and `email_checks` of the person's user                                                     | deleted                                                                                                                       |
| `chat_deliveries` to the person's destinations or address, then the prompts (and their edits) sent to them, then the chat identities | deleted, in this order                                                                                                        |
| `notification_destinations` equal to the address or one of those destinations                                                        | deleted, with a settings event (0075) whose actor is the person's user; events hold ids only, so older ones need no redaction |
| keys: the person's own, and **agent keys the person created**                                                                        | revoked                                                                                                                       |
| `users.display_name`                                                                                                                 | `Erased account`                                                                                                              |
| approvals, events, receipts, verifications, holds and actions of the org                                                             | not touched; they show the new name                                                                                           |

**Agents of the other org stop.** Revoking the agent keys that the person created (§2.5, "the person
may have kept a copy of the secret") stops every agent that uses one of them, also when a colleague
runs it. The operator's dry run therefore lists how many agent keys of joined orgs it would revoke,
and the runbook says to tell the owner of that org first, so that a new key can be made.

**What the dry run says.** Before anything is changed, the operator's script lists every org of the
person by id and says of each whether it is **own** (its content is erased) or **joined** (only the
rows of the table are changed), with the counts of each. The operator confirms that list.

**Refused while a job runs under the person's own key.** While a job of a joined org that was asked for
with the person's own key is `queued` or `claimed`, the erasure answers `refused_active_actions`, names the
org and changes nothing. In an own org any unfinished job refuses it already (ADR-010 §2.4).

**The four differences from §2.7**

1. **No removal and no invitations.** The person row is a tombstone (`erased+<id>@erased.invalid` in place of the address, `deleted_at` set, no
   identity, no magic link), so nobody can sign in as it: `removed_at` is not needed for that. When
   §2.5 and §2.2 are built, this erasure sets `removed_at` and redacts invitations as well.
2. **The last owner of a joined org is refused first.** `refused_last_owner`, like
   `refused_shared_account`, is answered before any row is locked or changed, and checked again under
   the lock. Until §2.6 exists, only an operator can make another owner.
3. **What the request records.** `erasure_requests.org_ids` holds the own orgs only. The restore
   procedure and `org_content_erasures` read that list as "the content of these orgs is erased",
   which is not true of a joined org. The joined orgs go in no list of ids: a new column `scope` says what the
   request covered, `own_only`, `own_and_joined` or `joined_only`, and `counts` holds the numbers of
   rows only.
   In the joined org, its owner can see what happened to it: the key events and the settings events of
   that org, each written in the same transaction (rule 3).
4. **A person with no own org is a person.** The erasure runs, also a second time after a restore from
   a backup. Today it answers `no_such_person` when it finds no org, and the table requires at least one id in
   `org_ids`: that check is relaxed to allow an empty list exactly when `scope` is `joined_only`.

**The exception to the append-only rule on `users`.** 0067 allows the name change only in an org that
is erased; a joined org is not, and gets no such mark. One more case is allowed, for `users` only (the
trigger function is shared by every append-only table), when all of this holds: `levyrail.erasure` is `on`; the current role is the owner of the table; `display_name` is the
only column that changes, and it becomes `Erased account`; and the row's `person_id` is the person
being erased. The function sets that person's id itself, for its own transaction; it is never taken
from a caller. A runtime role that sets both settings is still refused.

**Tests, in addition to §5 item 10** (two accounts, one with two people, and a person in both):

- After it, the other account's holder can be erased, and an erased co-owner does not count as an owner.
- Two erasures at once, each person a member of the other's client: no deadlock.
- The dry run names every org once, as own or joined, and changes nothing; an open job under the
  person's own key in a joined org refuses the erasure, and a colleague's job does not.
- Everything of a joined org that is not in the table above is byte-identical afterwards.
- No text column of a joined org holds the address, the chat id or the old name; the columns come from
  the catalog, so that a later table is not forgotten.
- A receipt that the person approved still verifies.
- The dry run and the run count the same; a second run changes nothing; after a restore it works again.
- An approval in flight in the joined org, in both orders: no deadlock and no `500`.
- The new case of the guard is refused to every role but the owner, with `levyrail.erasure` set by it.

### 2.8 Lock and retention

- Locking an account (ADR-005 §2.4) locks its orgs. It refuses new invitations into them and
  accepting invitations into them. A person of that account who is also a member of **another**
  account's client still signs in there, because landing skips locked orgs (§2.4). There is no
  person-level lock in v1.
- The address in `invitations` is personal data. It is replaced by the redaction marker 90 days after
  the invitation is accepted, revoked or expired (ADR-005 §2.8), by one more step in the housekeeping
  job.
- **Names are free text.** A display name, or an account name left at its default, can reveal an
  address local part to the org's other members, who now exist. The members screen shows the display
  name the person set. Changing a default name is a product question for C5, not a database rule.

## 3. Rejected

1. **The invitation link is itself a magic link.** A sign-in link lives 15 minutes, an invitation 7
   days. Making one link do both would either stretch the sign-in link's lifetime or make invitations
   expire before they are read.
2. **Accepting inside an existing session.** A new address has no session, and signing in first would
   provision an unwanted workspace. Accepting in the sign-in transaction serves new and existing
   people with one path.
3. **A sign-in target parameter** (choose the org at sign-in). Widening the switch list (§2.4) gives
   the same reach with one fewer path, and keeps "one session, one org".
4. **Silent provisioning on an address mismatch.** A person following an invitation must never end
   up with a new account they did not ask for (§2.3 item 3).

## 4. Effect on the hard rules

- **Rule 2:** the org of every invitation and member function is the credential's org
  (`app_current_org_id()`). A person enters an org only by proving the invited address. Every bad
  token, foreign id or wrong address gets the same answer.
- **Rule 3:** every change (invite, revoke, join, remove, leave, reactivate) and its event commit
  together.
- **Rule 4:** removal and erasure never change an approval or its receipt, only how the person is
  named.
- **Rule 10:** no new secret is stored; the token exists only as a hash, made by the API.
- **Rule 16:** every test uses two accounts and, for the switch, clients of two accounts.

## 5. Acceptance tests (database, two accounts)

1. **Active member:** a removed approver's id is refused by the approvals trigger and by
   `begin_chat_press` (`role_not_allowed`), even with a live identity planted as the table owner; the
   same for the policy, kill-switch, wallet-limit and resolution checks.
2. **Org from the credential:** revoke, list, set-role and remove with a foreign invitation or user
   id answer `not_found`; an `invited_by` of another org is refused; RLS on `invitations` holds for
   two accounts.
3. **Invite:**
   - an admin can invite `approver`/`viewer`, never `owner`/`admin`;
   - a viewer cannot invite;
   - 21 open invitations are refused;
   - each daily limit holds;
   - a viewer cannot read invitee addresses;
   - a locked or erased org cannot invite;
   - an active member gets `already_member`, a removed one does not.
4. **Magic link with an invitation:**
   - the right address stores `invitation_id`;
   - a wrong address, a foreign, expired, revoked or used token sends nothing and stores nothing, with the same answer as success;
   - with sign-ups disabled, creating and accepting an invitation both answer `503`.
5. **Accept:**
   - a new address gets a user with exactly the invited role, a session on the invited org, and **no** account or sample workspace;
   - an existing person lands on the invited org;
   - a removed member is reactivated;
   - a second use fails;
   - each failing check rolls back everything, so the magic-link token is still unused and `accepted_at` is still null;
   - `accepted_at` and `accepted_user_id` are set together.
6. **Concurrency:**
   - accept in parallel with `remove_member` of the inviter: either the accept commits first or it is refused;
   - accept in parallel with `erase_account` of the person: never an erased person with an active member row;
   - accept into a holder's client in parallel with `erase_account` of that holder: no deadlock, one of the two wins;
   - two parallel sign-ins of a removed-everywhere person provision exactly one account;
   - two concurrent removals never leave an org with no owner.
7. **OAuth:**
   - a verified address equal to the invitation's accepts, including for a known identity whose stored address differs;
   - a different verified address gets `invitation_address_mismatch`, and nothing is provisioned.
8. **Landing and switch:**
   - a removed-everywhere person is provisioned as a new sign-up (within the IP limit);
   - a person whose own account is locked lands on another account's client where they are a member;
   - removed users are never landed on or listed;
   - a member of clients of two accounts sees both (client names only, with `own_account` and the group key) and can switch to each;
   - nobody sees an org where they are not an active member;
   - the `add_client_org` replay works with clients of two accounts.
9. **Remove:**
   - one transaction revokes sessions, person keys, chat identities, link codes, e-mail checks and open invitations, and (by default) agent keys the person created;
   - `revoke_agent_keys = false` keeps them;
   - the alert routes are returned, not deleted;
   - the removed person's chat press decides nothing;
   - the last owner and the holder cannot be removed;
   - an invited owner cannot lower or remove the holder;
   - the runtime role still cannot `UPDATE` `users`.
10. **Erasure:**
    - a holder whose clients have other active members is refused;
    - after removing them, erasure succeeds, the account org is renamed, and other people's own orgs are untouched;
    - joined orgs are neither locked nor erased, and the person's address, chat id and name are gone from every table of §2.7;
    - their approvals remain, with `Erased account`;
    - open invitations to them are revoked and redacted;
    - the last owner of a joined org is refused.
11. **Retention:** an invitation's address is redacted 90 days after it ends.

## 6. Expected migrations (C1), after ADR-017's two, each under ~400 hand-written lines (rule 11)

1. **Active member.** `users.removed_at`, the narrow append-only exception, and "not removed" in
   every ADR-017 actor check (each a `CREATE OR REPLACE` of an existing function). Test 1. The shared
   fixture `tenant()` is not changed (§2.1).
2. **Removal.** `remove_member`, leave, the holder protection, landing skips removed users and locked
   orgs, and `resolve_session`. Tests 6 (removals) and 9. This PR rewrites `sign_in_with_magic_link`
   for landing; PR 5 rewrites it again for the accept path. Splitting there keeps each under the limit.
3. **Switch list.** The widened switch list (client names only) and the `add_client_org` replay test.
   This PR reverses merged tests of ADR-005 §12 item 2, listed by file and line for C4 first. Test 8
   (switch).
4. **Invitations.** `invitations`, create, revoke and list, the limits, `membership_events.invitation_id`,
   and the retention step. Tests 2, 3 and 11.
5. **Accept.** The invitation on `magic_link_tokens` and `oauth_flows`, the accept path in
   `create_magic_link`, `oauth_begin_login`, `oauth_complete_login` and `sign_in_with_magic_link`,
   the mismatch answer, and provisioning the removed-everywhere person. Tests 4, 5, 6 (accept), 7 and
   8 (landing).
6. **Erasure.** `erase_account` in two sets and the joined-org redaction. Test 10. §2.7a lets this be built
   before the others. #1297 is fixed
   before this, on its own, and this PR builds on it.

Merged tests that change are expected only where today's behaviour is reversed on purpose: the
same-account-only switch list (PR 3) and the refusal of every shared org in the erasure tests (PR
6). Each code PR lists the red cases by file and line and asks C4 before editing them (hard rule 9).
