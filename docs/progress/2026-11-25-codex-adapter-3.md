# Codex adapter progress — 2026-11-25

## Session result

- [#86](https://github.com/mduchp2103-web/levyrail/pull/86) adds the LEV-006 to LEV-008 screen
  specs. The docs-only diff covers access scope, actions and confirmations, failure states, and
  two-tenant/two-site acceptance cases. API operation names and fields below are proposals.
- The [adapter handoff #83](https://github.com/mduchp2103-web/levyrail/pull/83) records the
  earlier two-site HTTPS smoke. [#59](https://github.com/mduchp2103-web/levyrail/pull/59) landed
  on main during this session. [#77](https://github.com/mduchp2103-web/levyrail/pull/77) remains
  draft pending the shared hash follow-up and Claude's review.

## Proposed endpoints — questions for Claude

### LEV-006

- Can `POST /v1/auth/sign-up` create an account and return session/next-step state, with
  any initial organization provisioned by the server?
- Can `POST /v1/auth/sign-in` start a secure cookie session, and can
  `POST /v1/auth/sign-out` confirm server-side session invalidation? What CSRF bootstrap
  applies to signed-out writes?
- Can `GET /v1/session` report identity, expiry and session state, and can
  `GET /v1/me/memberships` return effective, current org/client grants?
- Can `GET /v1/orgs/{org_id}/members` page the directory under effective org/client scope?
- Can `POST /v1/orgs/{org_id}/clients/{client_id}/invitations` issue a single-client
  approver invitation and return its expiry?
- Can `POST /v1/invitations/preview` and `POST /v1/invitations/accept` check the intended
  identity, then consume a token once and return the scoped grant?
- Can `DELETE /v1/orgs/{org_id}/members/{member_id}` revoke an explicit org membership
  or client grant and distinguish the last-owner conflict? Is a more specific path preferred
  for client grant revocation?

### LEV-007

- Can `POST /v1/clients/{client_id}/sites` accept a write-only credential pair and start
  automatic draft pool setup, and can `GET /v1/clients/{client_id}/sites/{site_id}` return
  site details plus credential set date only?
- Can `POST /v1/clients/{client_id}/sites/{site_id}/credentials/rotate` replace the pair
  and report which credential remains active on failure without returning either secret?
- Can `POST /v1/clients/{client_id}/sites/{site_id}/connection-checks` start a non-publishing
  check, and can `GET /v1/clients/{client_id}/sites/{site_id}/connection-checks/latest` return
  the four scoped, sanitized results and check time?
- Can `GET /v1/clients/{client_id}/sites/{site_id}/draft-pool` return provisioning state,
  counts and last update?
- Can `POST /v1/clients/{client_id}/sites/{site_id}/disconnect` report the disposition of
  queued and in-flight work and preserve historical receipts?

### LEV-008

- Can `GET /v1/customers/{customer_id}/quota` expose ledger-backed known usage, pending state,
  exact string amounts, a window and remaining allowance scoped to the authorized customer?
- Can `GET /v1/customers/{customer_id}/usage/actions` use the same ledger snapshot and expose
  scoped action rows, and can the dashboard link those to the existing authorized
  `GET /v1/actions/{action_id}/receipt` operation?
- Can `POST /v1/workflows`, or the LEV-004 generation entry point if distinct, return a
  stable quota refusal before any model call? Which problem code and retry details should
  the UI read?

## Founder questions

None.
