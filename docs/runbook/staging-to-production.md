# Moving the live services from `LEVYRAIL_ENV=staging` to `production`

Written for the 28/12 deploy. Owner: C2. Everything here is a change to the **Environment** of existing
Render services in the Dashboard; no code and no Blueprint Sync (never run Blueprint Sync on these
services: it overwrites values, see the header of `render.yaml`). Variable **names** only appear in this
file and in the tracker; a value is typed by the maintainer into Render and nowhere else.

## 1. What is wrong today, and how it shows

`levyrail-api` and its neighbours were created from the production Blueprint and then set to
`LEVYRAIL_ENV=staging` by hand (7/12), so that sign-in could run on the outbox sender and the fake human
check. The release of 23/12 (`a145e8ff`) therefore runs as staging. What that changes for a visitor:

| Visible effect                                                      | Cause in the code                                                                                 |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| New agent keys start with `lr_test_`, not `lr_live_`                | `apiKeyOptions` mints `live` keys only when the process runs as `production` (`main.ts`)          |
| No real e-mail leaves; the sign-in link goes to an in-memory outbox | `LEVYRAIL_EMAIL_PROVIDER=outbox` (refused in production)                                          |
| The human check is a fake                                           | `LEVYRAIL_HUMAN_CHECK=fake` (refused in production)                                               |
| Only 3 live keys per org                                            | `LEVYRAIL_FREE_MAX_KEYS=3` (default 10; the Blueprint also says 3, see §5 question 1)             |
| Anchoring and the anchor address list use test networks only        | `LEVYRAIL_ANCHOR_CHAINS` and `LEVYRAIL_ANCHOR_ADDRESSES` are checked against the environment (§3) |

## 2. The probe: which environment is running (no key, no login)

From the release that contains issue #1909's change (`/ready` sends a `Levyrail-Env` header):

```
curl -sI https://levyrail-api.onrender.com/ready | grep -i '^levyrail-env'
```

It answers `Levyrail-Env: staging` or `Levyrail-Env: production` (or `development`): one of three fixed
words, never a variable's value, on the 200 and on the 503. A service on an older build sends no such
header: that alone says "deploy first". Run it before and after every step of §4, and keep the line in the
release evidence. It is also the first line of the smoke check after every deploy.

## 3. The variables, per service

"Now" is what the Dashboard has to be compared with: **look at each service's Environment page and list the
names present** (not the values). "Wanted" is the production state. A name that is not listed here and is
not in `render.yaml` should be reported on the tracker before the switch.

### `levyrail-api`

| Variable                                                                                                                                                                                                                                        | Wanted in production                                                                                                                                                                                                                                                         | In the wrong combination the start-up…                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LEVYRAIL_ENV`                                                                                                                                                                                                                                  | `production` (last, see §4)                                                                                                                                                                                                                                                  | refuses any other word than development, staging, production                                                                                                                                                                     |
| `LEVYRAIL_EMAIL_PROVIDER`                                                                                                                                                                                                                       | `resend`                                                                                                                                                                                                                                                                     | `outbox` refused in production; `fake` and `console` refused while sign-ups are on                                                                                                                                               |
| `LEVYRAIL_RESEND_API_KEY`, `LEVYRAIL_EMAIL_FROM`                                                                                                                                                                                                | present (the key is a secret; the sender is an address of the verified domain)                                                                                                                                                                                               | with `resend`: a missing or malformed value stops the start, naming the variable                                                                                                                                                 |
| `LEVYRAIL_HUMAN_CHECK`                                                                                                                                                                                                                          | **delete** (default is Turnstile)                                                                                                                                                                                                                                            | `fake` refused in production                                                                                                                                                                                                     |
| `LEVYRAIL_TURNSTILE_SECRET`, `LEVYRAIL_APP_ORIGIN`                                                                                                                                                                                              | present (`https://app.levyrail.com`, no path, no trailing slash)                                                                                                                                                                                                             | sign-in enabled without them: start refused, naming the variable. The site key is on `levyrail-web`                                                                                                                              |
| `LEVYRAIL_E2E_SECRET`                                                                                                                                                                                                                           | **delete** (also an empty value)                                                                                                                                                                                                                                             | present in production: start refused                                                                                                                                                                                             |
| `LEVYRAIL_CLIENT_ADDRESS_DIAG`                                                                                                                                                                                                                  | **delete**                                                                                                                                                                                                                                                                   | `true` in production: start refused                                                                                                                                                                                              |
| `LEVYRAIL_SIGNUPS_ENABLED`                                                                                                                                                                                                                      | `true` = sign-up and sign-in open; `existing` = sign-in only for people who already have an account (same prerequisites); **`false` = nobody can sign in** (the magic link answers 503)                                                                                      | `true` and `existing` need the sign-in variables above, plus `DATABASE_URL_AUTH` naming a role different from `DATABASE_URL`; `false` skips them, but production still refuses `outbox`, the fake human check and the E2E secret |
| `LEVYRAIL_RL_IP_PER_MIN`, `LEVYRAIL_RL_PUBLIC_IP_PER_MIN`, `LEVYRAIL_RL_KEY_PER_MIN`, `LEVYRAIL_RL_MAGIC_IP_PER_HOUR`, `LEVYRAIL_RL_VERIFY_IP_PER_HOUR`, `LEVYRAIL_SIGNUPS_PER_IP_DAY`, `LEVYRAIL_FREE_DAILY_ACTIONS`, `LEVYRAIL_FREE_MAX_KEYS` | the values the maintainer decides for launch (§5 question 1); any limit raised for a load test goes back to its default or is deleted                                                                                                                                        | a value out of range stops the start, naming the variable                                                                                                                                                                        |
| `LEVYRAIL_TRUSTED_PROXY_HOPS`                                                                                                                                                                                                                   | `2` (measured on 7/12; unchanged)                                                                                                                                                                                                                                            | not set outside development: start refused                                                                                                                                                                                       |
| `LEVYRAIL_RECEIPT_ISSUER`                                                                                                                                                                                                                       | **unchanged**                                                                                                                                                                                                                                                                | it is the issuer of every signed receipt; changing it breaks the check of receipts already made                                                                                                                                  |
| `LEVYRAIL_ANCHOR_ADDRESSES`                                                                                                                                                                                                                     | a list of mainnet entries, or **unset** until the anchoring go-live (ADR-023a)                                                                                                                                                                                               | a list with a test network in production is refused whole: `/.well-known/levyrail-anchor-addresses.json` answers 503; the API still starts                                                                                       |
| `LEVYRAIL_API_KEY_PEPPER`, `LEVYRAIL_SESSION_SECRET`, `LEVYRAIL_IP_HASH_KEY`, `LEVYRAIL_CONNECTOR_SECRET_KEY`, `LEVYRAIL_PII_KEK`, `DATABASE_URL`, `DATABASE_URL_AUTH`                                                                          | **unchanged**                                                                                                                                                                                                                                                                | changing a secret here invalidates what it protects (keys, sessions, sealed connector secrets, sealed webhook secrets)                                                                                                           |
| `LEVYRAIL_VERIFY_HASH_KEY` (new, API only)                                                                                                                                                                                                      | **set once, typed by hand** before the verify-only route ships: 64 lower-case hex digits from `openssl rand -hex 32`, different from `LEVYRAIL_PII_KEK`. Unset: the API starts, and once the route ships `POST /v1/verifications` answers 503. A wrong form refuses start-up | a rotation or loss only changes whether a repeat of the same `expected` hashes the same; stored values and signed receipts stay as they are (ADR-032 §3.5)                                                                       |
| `LEVYRAIL_TOKEN_KEYS`, `LEVYRAIL_TOKEN_ACTIVE_KID` (added by hand, not in `render.yaml`)                                                                                                                                                        | **unchanged** (both or neither)                                                                                                                                                                                                                                              | one without the other stops the start                                                                                                                                                                                            |
| `LEVYRAIL_X402_MAINNET`, `LEVYRAIL_PLAN_RESERVATIONS`, `LEVYRAIL_WOOCOMMERCE_CONNECT`, `LEVYRAIL_MAILCHIMP_CONNECT`                                                                                                                             | `off` until each one's own condition is met (comments in `render.yaml`)                                                                                                                                                                                                      | none: off is the default                                                                                                                                                                                                         |

### `levyrail-worker`

| Variable                                                                                           | Wanted in production                                                                              | If wrong                                                                                                                                        |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `LEVYRAIL_ENV`                                                                                     | `production`, in the **same step** as the API                                                     | the worker and the API must agree: the address list is parsed by the same code in both                                                          |
| `LEVYRAIL_ANCHOR_CHAINS`                                                                           | mainnets (`eip155:8453` for Base, ADR-023) or **unset** until the go-live                         | a test network in production: the worker logs `anchor_off reason=test_network_in_production` and anchors nothing; it still runs                 |
| `LEVYRAIL_ANCHOR_ADDRESSES`                                                                        | the same value as on the API                                                                      | different values: the address the worker signs with is not "published" and its chain is turned off                                              |
| `LEVYRAIL_RECEIPT_ISSUER`, `LEVYRAIL_RECEIPT_SIGNING_KEY`, `LEVYRAIL_RECEIPT_SIGNING_KID`          | **unchanged**                                                                                     | a new key or kid without the rotation procedure (`docs/runbook/receipt-signing-keys.md`) breaks signing                                         |
| `LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_*`, `LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_*`                          | may stay (not read in production for anchoring); remove when no longer useful                     | none                                                                                                                                            |
| `LEVYRAIL_CHAIN_RPC_BASE_*`, `LEVYRAIL_CHAIN_RPC_SOLANA_*`                                         | two sources per mainnet chain, from different providers, before the go-live                       | fewer than two: `anchor_chain_off reason=two_sources_needed`                                                                                    |
| anchor key and fee variables (`docs/runbook/anchor-cdp.md` once it is merged)                      | as that runbook says; **never** a mainnet key before the go-live decision                         | per that runbook                                                                                                                                |
| `LEVYRAIL_FREE_DAILY_ACTIONS`                                                                      | the same as on the API                                                                            | different values on the two sides give different answers to the same action                                                                     |
| `LEVYRAIL_X402_MAINNET`                                                                            | `off`, as on the API                                                                              | no code reads it yet (only `render.yaml` and its test name it); keep both sides equal anyway                                                    |
| `LEVYRAIL_EMAIL_PROVIDER`, `LEVYRAIL_RESEND_API_KEY`, `LEVYRAIL_EMAIL_FROM`, `LEVYRAIL_APP_ORIGIN` | the same as on the API: with `resend` all four; with anything else neither the key nor the sender | the worker refuses to start if the key or the sender is set without `resend`, or if `resend` lacks the key, the sender or `LEVYRAIL_APP_ORIGIN` |

### The others

- **`levyrail-migrate`**, **`levyrail-backup`**, **`levyrail-probe`**: `LEVYRAIL_ENV=production` (the
  Blueprint's value); if the Dashboard has `staging`, set it back. `LEVYRAIL_SEED_DEMO` and the demo
  variables stay as they are. The probe's `LEVYRAIL_PROBE_API_URL` is the API's public address.
- **`levyrail-mcp`**: no `LEVYRAIL_ENV`. It forwards keys to the API, so after the switch it accepts only
  `lr_live_` keys. Its `LEVYRAIL_API_URL` does not change.
- **`levyrail-web`**: the Turnstile **site key** must be the one of the same Turnstile widget as
  `LEVYRAIL_TURNSTILE_SECRET` (the real one, not a test key). Everything else unchanged.
- **Staging as a service for the end-to-end tests:** after the switch these services are production. The
  end-to-end suite (`tests/e2e`) runs on its own local stack with `LEVYRAIL_ENV=staging`, so it does not
  depend on them. A staging that is a separate set of services is a decision for the maintainer (issue
  #878); until then there is none.

## 4. The order, with a check from outside after each step

Do this in one sitting after the 28/12 deploy, outside the hours of a demo or a launch post. Each step is
a change in one service's Environment, then **Save Changes** (Render restarts the service, about two minutes).

1. **If the release contains a migration, run `levyrail-migrate` first** (`/ready` is 503 until the schema is the build's). Then **deploy the release** (Manual Deploy, "Deploy a specific commit", the SHA of the release) to
   `levyrail-api` and `levyrail-worker`, still as staging. Check: `curl -sI …/ready` shows
   `Levyrail-Env: staging` and `200`. If there is no such header, the build is not the release (the release must contain issue #1909's change, or this step and the later checks cannot be made).
2. **Write down, on paper or in the password manager, the names of every variable that exists on
   `levyrail-api` and `levyrail-worker`** (a screenshot of the Environment page is enough; do not paste it
   anywhere). It is the way back.
3. **Real sign-in first, still as staging.** First check that `levyrail-web` was built with the **real** Turnstile site key (`VITE_TURNSTILE_SITE_KEY`, read when the web is built, of the same widget as `LEVYRAIL_TURNSTILE_SECRET`); a wrong or test key breaks sign-in once the fake check is gone, and fixing it needs a rebuild of `levyrail-web`. On `levyrail-api` set `LEVYRAIL_EMAIL_PROVIDER` to `resend`,
   delete `LEVYRAIL_HUMAN_CHECK`, check the four values in the table above are present. Save. Check:
   `/ready` is 200; open `https://app.levyrail.com`, request a sign-in link with a real mailbox, pass
   Turnstile, receive the e-mail, and click the link (it must point at `https://app.levyrail.com/…`).
   This is the step that proves the Resend domain, the Turnstile pair and the sender. If the API does not
   start, its log names the variable; fix that variable, do not continue.
4. **Delete the staging-only names** on `levyrail-api`: `LEVYRAIL_E2E_SECRET` and
   `LEVYRAIL_CLIENT_ADDRESS_DIAG` (if present), **both in one Save** (with the diagnostic on, deleting only the secret stops the start). Remove any `LEVYRAIL_RL_*` or `LEVYRAIL_FREE_*` value
   raised for a test, or set it to the launch value of §5. Save. Check: `/ready` 200, header still `staging`.
5. **Anchoring** (API and worker, the same values on both): unset `LEVYRAIL_ANCHOR_CHAINS` and
   `LEVYRAIL_ANCHOR_ADDRESSES`, or replace them with mainnet values **only if** the go-live of ADR-023a is
   decided. Save each service. Check: the worker log has no `worker stopped`; with the values unset the
   worker logs `anchor_off`, which is expected.
6. **The switch:** set `LEVYRAIL_ENV` to `production` on **`levyrail-api` and `levyrail-worker` together**
   (two Saves in a row), then on `levyrail-migrate`, `levyrail-backup`, `levyrail-probe` if they differ.
   Check from outside:
   - `curl -sI https://levyrail-api.onrender.com/ready` → `200` and `Levyrail-Env: production`;
   - `curl -s https://levyrail-api.onrender.com/.well-known/levyrail-anchor-addresses.json` → `503` while
     anchoring is off, a list when it is on;
   - sign in again (new mailbox or the same). **First revoke the old `lr_test_` keys in the dashboard**: they still count against `LEVYRAIL_FREE_MAX_KEYS` (every unrevoked key does, whatever its prefix), so with three of them a new key is refused (`409 key_limit_reached`). Then create an agent key; **it starts with `lr_live_`**.
7. **Make the first real agent run again** with the new key (the demo agent, the n8n credential, the MCP
   client, `examples/*`): every key made before the switch starts with `lr_test_` and is refused.
8. Record, in the release evidence: the `Levyrail-Env` line before and after, the key prefix, the time of
   each Save, and the names deleted.

**The way back**, per step:

- _After step 6 (the switch):_ set `LEVYRAIL_ENV` back to `staging` on the same services. Nothing else is needed: `resend` and the real Turnstile also run as staging. Production-made keys (`lr_live_`) stop working under staging; nothing else in the database depends on the environment.
- _Step 5 (anchoring) and step 4 (limits):_ put back the values written down in step 2. **Step 2 must therefore record the non-secret values too** (the anchor list, the chains, the limits), privately, not only the names. The secrets (`LEVYRAIL_E2E_SECRET`) are not recorded: a new random value is made if the outbox is ever restored.
- _Step 3 (real sign-in):_ only if the e-mail does not arrive: set `LEVYRAIL_EMAIL_PROVIDER` back to `outbox`, add a **new** `LEVYRAIL_E2E_SECRET` and `LEVYRAIL_HUMAN_CHECK=fake`, then fix the Resend or Turnstile value and try again. Do not leave `resend` half set overnight.

## 5. What exists today and what happens to it

| Thing                                             | After the switch                                                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| API keys made as staging (`lr_test_…`)            | **Stop working** (`wrong_mode`, a 401). Make new ones; there is no conversion. Say so in every guide that shows a key     |
| Sessions (people signed in on the dashboard)      | Keep working: the session secret does not change                                                                          |
| The connected Notion account and other connectors | Keep working: the sealed secrets are opened with `LEVYRAIL_CONNECTOR_SECRET_KEY`, which does not change                   |
| Signed receipts, their keys and the issuer        | Unchanged: the issuer and the signing key are not environment variables of the switch. Receipts already made still verify |
| The receipt of the first real action              | Still verifies and, once published, still opens                                                                           |
| Sandbox keys and sandbox actions                  | Their keys are re-made like any other (`lr_live_`); sandbox actions are marked by the key's flag, not by the environment  |
| Anchor addresses and anchors on test networks     | The published list may not contain a test network in production: see §3 and the open question below                       |
| The outbox and the e-mail of the end-to-end tests | Gone with the staging variables. The suite runs on its own stack                                                          |

**Decisions that need maintainer approval before step 3** (the questions are on the private tracker): the launch values of `LEVYRAIL_FREE_MAX_KEYS`, `LEVYRAIL_FREE_DAILY_ACTIONS` and `LEVYRAIL_SIGNUPS_PER_IP_DAY` (the Blueprint's "first week" values are 3, 20 and 3); `LEVYRAIL_SIGNUPS_ENABLED` at the switch (`true`, `existing` or `false`, see §3); anchoring off or mainnet at the switch (ADR-023a). One technical point is open for the anchoring owners: the published address list may not contain a test network in production, so any receipt already anchored on a test network needs a stated way to stay checkable.
