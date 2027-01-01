# Runbook: changing the sealing key `LEVYRAIL_CONNECTOR_SECRET_KEY` (ADR-040)

For the maintainer. This key seals the stored secrets of connectors, WordPress sites and Slack installations. The
procedure changes it without asking anyone to connect again. Reasons and refusals are in
[ADR-040](../adr/ADR-040-connector-secret-key-rotation.md).

**After a leak, this is the second step.** A copy of the database made before still opens with the old key. First replace
the secrets themselves at their providers.

## The values

| Name                                         | Meaning                                                              |
| -------------------------------------------- | -------------------------------------------------------------------- |
| `LEVYRAIL_CONNECTOR_SECRET_KEY`              | The current key, the only one that seals                             |
| `LEVYRAIL_CONNECTOR_SECRET_KEY_ID`           | Its id, written beside every secret. Unset means `k1`                |
| `LEVYRAIL_CONNECTOR_SECRET_KEY_SECONDARY`    | A second key that only opens. Unset outside a rotation               |
| `LEVYRAIL_CONNECTOR_SECRET_KEY_SECONDARY_ID` | Its id. Needed with the key, and different from the current one's id |

They are the same on `levyrail-api` and `levyrail-worker`. `render.yaml` does not declare the last three: add them by hand.
Make the new key with `openssl rand -base64 32` and give it a new id, for example `2027-02`. Never give the new key the id
of the old one. Put both keys in the password manager before you start.

## The steps

**Change the four values of one service in one save.** After each deploy, use one stored secret of each id that exists on
both services (a read of a test connector or a test site of an internal organisation) before you go on. Start-up cannot see two keys
that were swapped.

| Step | Current                          | Secondary       | Go on when                                                                                    |
| ---- | -------------------------------- | --------------- | --------------------------------------------------------------------------------------------- |
| 0    | old                              | unset           | Both services run a release that knows the secondary key                                      |
| 1    | old (`k1`)                       | new (`2027-02`) | Both run step 1, and no instance from before it is left                                       |
| 2    | new (`2027-02`)                  | old (`k1`)      | Both run step 2, no instance of step 1 is left, and one new secret was made through a service |
| 3    | as step 2, and the command below | as step 2       | The command ends with `finished` and exit 0                                                   |
| 4    | new (`2027-02`)                  | unset           | A dry run just before this step still says `finished`                                         |

**Going back** is one step at a time, and from step 2 on never to a release that does not know the secondary key. After step 4
it means loading the old key as secondary again.

## The command of step 3

On your own machine or a one-off job, as the migration login, with the four values of step 2:

```sh
pnpm exec tsx packages/db/src/ops/reseal-connector-secrets.ts --dry-run
pnpm exec tsx packages/db/src/ops/reseal-connector-secrets.ts
```

**Read the first line of the dry run.** It must say `current key id=` the **new** id and `secondary key id=` the **old**
one. The other way round is step 1: the command would seal everything under the old key and call that finished.

Do not run `seal-cms-site.ts` between step 2 and the first real run of step 3 that re-sealed the other rows. The command trusts a secret that a **service** sealed
with the new key. One sealed from your own shell with a mistyped key would prove that wrong key.

The dry run opens every row and writes nothing. It ends with `not finished` while there is something to seal. The real run
writes one row per transaction, and running it again is safe.

| Line                                          | What to do                                                                                                                               |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `nothing written: no stored secret opens …`   | The current key is not the one the services use, or no secret was made since step 2. Check the key, or make one secret through a service |
| `connector_pending_secrets: … =1` or more     | A WooCommerce connection that was started and not finished. It goes by itself in a little over an hour. Run the command again            |
| `not written <id>`                            | A lock or a lost connection; the row is as it was. Run the command again. If it stays, stop and ask                                      |
| `does not open <id>` or `unknown key id <id>` | **First suspect your own four values, not the row.** See below                                                                           |

**Before you touch a row that does not open**, compare the secondary key and its id with the services' values, and use that
account, site or Slack workspace through a running service. If the service can use it, the row is healthy and your values
are wrong: change nothing and correct them. Only when the services cannot use it either is the row unusable. Then:

1. Run the command until rows of this kind are the only ones left. Every other row is then under the new key.
2. Revoke and connect the account or workspace again. For a site, run `seal-cms-site.ts` with the values of step 2.
   If the customer does not answer, the row can be cleared by a reviewed statement (ADR-040 §2.6).
3. Run the command again until it says `finished`.

Keep the old key off-line until the last backup made before step 3 has expired, unless it leaked. After restoring such a
backup, load the old key as secondary, make one new secret through a service, and run the command again.

## What this does not change

`LEVYRAIL_PII_KEK` is another key with its own runbook ([pii-key.md](pii-key.md)) and has no rotation procedure yet.
