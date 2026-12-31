# ADR-005a — A separate database role for sign-in

- Status: **Accepted** (founder decision of 29/11/2026 20:40, option A on PR #226)
- Date: 2026-11-29
- Ticket: LEV-006 · F-IDs: F05, F06
- Amends: ADR-005 §2.1, §2.2, §2.3 (who may execute the sign-in functions), ADR-005 §2.13 (one new
  environment variable), ADR-003 "Checks before the first customer" check 1, LEV-005 spec §1.3
  and §1.4 (one more role, one more variable)
- Amended by: **ADR-005b** (25/12/2026): one more sign-in function for the auth role,
  `verify_sign_in_code`, executed like the link's function of §2 (ADR-005b §4); the list of §2 is
  otherwise unchanged.
- Owner of the code that follows: the database part is C1's (migration 0027 and the later slices
  of issue #191); the second connection pool, the start-up check and the deploy roles are C2's

## 1. Context

ADR-005 gives the API one runtime role, `levyrail_app`, for every route. The sign-in functions of
issue #191 are pre-tenant: they take an e-mail address or a token hash, not an org.

The independent review of migration 0027 (PR #226) showed what that means at the database layer:
any session running as `levyrail_app` can call `create_magic_link` with a token of its own
choosing for **any** address, and then present that token to the public verify route and be
signed in as that person, in every org the person belongs to. It is not reachable through the
HTTP API by itself: it needs SQL as the runtime role, for example an injection in a tenant route.
That is the threat model the database is the last line of defence for (issue #208).

## 2. Decision

1. **A second group role, `levyrail_auth`** (`NOLOGIN NOSUPERUSER NOBYPASSRLS`, created by the
   migration like `levyrail_app`). It is the **only** role with `EXECUTE` on the sign-in
   functions:
   - `create_magic_link`, `consume_magic_link` (migration 0027; `consume_magic_link` lost this right
     in migration 0105, nothing calls it, so the sign-in role now holds `create_magic_link` and
     `sign_in_with_magic_link`);
   - account provisioning and session creation (later slices of #191). They arrive as **one**
     function that takes the token hash and, in one transaction, consumes the token, provisions
     the account when the address is new, and creates the session. No function takes a bare
     e-mail address from a runtime role.
2. **`levyrail_app` cannot execute any of them** and `levyrail_auth` can do nothing else: no
   grant on any table, no tenant context, no other function. Reading a session on each request
   (`resolve_session`) and revoking one stay with `levyrail_app`: they do not create a
   credential.
3. **The API uses a second connection pool** for the three auth routes (magic-link request,
   verify, and whatever else calls the functions above), connected as a login role that is a
   member of `levyrail_auth` only:
   - new variable **`DATABASE_URL_AUTH`** (api only, secret). Outside `development` the API
     refuses to start when it is missing or equal to `DATABASE_URL`;
   - in `development` and in tests, where one superuser URL is used, the auth pool sets
     `SET ROLE levyrail_auth` on connect, as the app pool does with `levyrail_app`;
   - the auth pool is small (sign-in is rare) and has its own statement and lock timeouts.
4. **Deploy roles** (amends LEV-005 §1.3): next to `levyrail_runtime` there is
   `levyrail_auth_runtime`: `LOGIN`, member of `levyrail_auth` only; not an owner, no
   `BYPASSRLS`, no `CREATEROLE`, and **not** a member of `levyrail_app`. `levyrail_runtime` is
   not a member of `levyrail_auth`.
5. **ADR-003 check 1 gains three assertions**, run on the deployed database before the first
   customer and recorded in the release evidence:
   - the role `levyrail_auth` exists, and the login role used by `DATABASE_URL_AUTH` is a member
     of it and of nothing else;
   - neither is an owner of any object, and neither has `BYPASSRLS` or `SUPERUSER`;
   - `has_function_privilege` is true for `levyrail_auth` and false for `levyrail_app` on each
     sign-in function, and `levyrail_auth` has no privilege on any table.

## 3. What this does and does not protect

- **Does:** a session that can run SQL as `levyrail_app` (every tenant route) can no longer mint
  a sign-in link or a session for another person.
- **Does not:** a full compromise of the API process, which holds both URLs. Nor does it replace
  the limits and the constant-answer rules of ADR-005 §2.1.
- **Does not: separate tenants from a holder of the runtime login.** Row-level security reads the
  org from a session setting, and the API's own role sets it after it has checked the credential.
  It protects against a route that forgets a filter, not against someone who holds the login of
  `DATABASE_URL`: that login can reach every org's rows. This is a known limit. What stands
  around it:
  - the database accepts no connection from the public internet (`ipAllowList: []` in `render.yaml`),
    and the URL is a secret that only the services hold (hard rule 10);
  - the role owns nothing, does not bypass row-level security, and has no right to
    write signing keys or signatures, or to change or delete an action's events;
  - an API key made in the database is of no use without the pepper, which is not stored there.

- The e-mail address returned by `consume_magic_link` (since 0105 by `sign_in_with_magic_link`, which
  spends the token in its own statement) is proof of mailbox control only because
  the caller is `levyrail_auth`; that is why provisioning and session creation move inside the
  same function instead of trusting an address passed in.

## 4. Rejected

- **B: one role, and say so in ADR-005.** Cheaper now, but the database would not defend sign-in
  against exactly the failure it defends everything else against, and adding the role later means
  touching every auth function and the deploy again.
- **`SECURITY DEFINER` functions that check a session flag** set by the auth routes: a flag is
  set by whoever can run SQL (the pattern of #145).
- **Putting the auth routes in a separate service:** more to deploy and monitor for the same
  boundary a role gives.

## 5. Effect on the hard rules

| Rule           | Effect                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| 2, 16 (tenant) | Default deny extended to sign-in: the tenant role cannot create a credential for a person.              |
| 10 (secrets)   | One more secret URL, from the environment only.                                                         |
| 16 (config)    | `DATABASE_URL_AUTH` from the environment; start-up refuses a missing or shared URL outside development. |

## 6. Acceptance tests

Real PostgreSQL; the role tests run from fresh connections.

1. As `levyrail_app`, with and without a tenant: `create_magic_link` and `consume_magic_link` →
   permission denied; as `levyrail_auth` `create_magic_link` works (and, since 0105, `consume_magic_link`
   is denied to it too: `sign_in_with_magic_link` is its way in).
2. As `levyrail_auth`: every table (`people`, `magic_link_tokens`, `users`, `actions`, …) →
   permission denied for `SELECT`, `INSERT`, `UPDATE`, `DELETE`; no other function of schema
   `public` is executable except the sign-in functions.
3. A sweep: the set of functions executable by `levyrail_auth` is exactly the reviewed list.
4. API (C2): the auth routes use the auth pool and the tenant routes do not; start-up refuses a
   missing `DATABASE_URL_AUTH`, or one equal to `DATABASE_URL`, outside development.
5. Release check (ADR-003 check 1): the three assertions of §2.5 on the deployed database.

## 7. Migration

In `0027_people_magic_links` (PR #226, not merged yet): create `levyrail_auth`, grant it `USAGE`
on schema `public` and `EXECUTE` on the two functions, and grant `levyrail_app` nothing on them.
Each later sign-in function follows the same rule in its own migration.

## 8. Amendment of 9/12/2026: the client switch and the client add (ADR-005 §12)

**Decision.**

1. Two more functions run as `levyrail_auth` on the auth pool, with `EXECUTE` for no other role:
   `switch_session_client` (revokes the session, creates the next one for the person's user in the
   allowed target org with the **old** `expires_at`, appends `session_client_switched`) and
   `add_client_org` (provisions a child org, its user with `person_id`, budget, default policy and
   agent, appends `client_added`; it counts the account's clients under `FOR UPDATE` on the account
   org, ADR-005 §12 item 10). Both take the **session** (id and secret hash) and resolve the
   person from it inside the function: no function takes a person id, an org id of the caller or
   a bare e-mail address.
2. `listSessionClients` creates nothing and stays on the app pool, like `resolve_session`; it is a
   `SECURITY DEFINER` read because `levyrail_app` cannot read a sibling org's `users` (RLS) or any
   `sessions` row.
3. The list of functions executable by `levyrail_auth` (`AUTH_ROLE_FUNCTIONS`,
   `packages/db/src/auth/auth-role-functions.ts`) gains exactly these two; the sweep test of §6
   item 3 (`packages/db/test/auth-role-functions.pg.test.ts`) is updated in the same migration PR
   as C1's functions. `levyrail_app` keeps no `EXECUTE` on either.
4. Tests (C1, real PostgreSQL, fresh connections): as `levyrail_app` both functions are permission
   denied; as `levyrail_auth` they work and the role still has no table privilege; two accounts with
   two clients each, a function called with a session of account A and a target of account B changes
   nothing and returns the same result as an unknown id.
