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

**Change the four values of one service in one save.** After each deploy, use one stored secret of each id on both services
(a read of a test connector or a test site of an internal organisation) before you go on. Start-up cannot see two keys
that were swapped.

| Step | Current                          | Secondary       | Go on when                                                                                    |
| ---- | -------------------------------- | --------------- | --------------------------------------------------------------------------------------------- |
| 0    | old                              | unset           | Both services run a release that knows the secondary key                                      |
| 1    | old (`k1`)                       | new (`2027-02`) | Both run step 1, and no instance from before it is left                                       |
| 2    | new (`2027-02`)                  | old (`k1`)      | Both run step 2, no instance of step 1 is left, and one new secret was made through a service |
| 3    | as step 2, and the command below | as step 2       | The command ends with `finished` and exit 0                                                   |
| 4    | new (`2027-02`)                  | unset           | The last count, just before this step, was still `finished`                                   |

**Going back** is one step at a time, and from step 2 on never to a release that does not know the secondary key. After step 4
it means loading the old key as secondary again.

## The command of step 3

On your own machine or a one-off job, as the migration login, with the four values of step 2:

```sh
pnpm exec tsx packages/db/src/ops/reseal-connector-secrets.ts --dry-run
pnpm exec tsx packages/db/src/ops/reseal-connector-secrets.ts
```

The dry run opens every row and writes nothing. It ends with `not finished` while there is something to seal. The real run
writes one row per transaction, and running it again is safe.

| Line                                        | What to do                                                                                                                               |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `nothing written: no stored secret opens …` | The current key is not the one the services use, or no secret was made since step 2. Check the key, or make one secret through a service |
| `connector_pending_secrets: … =1` or more   | A WooCommerce connection that was started and not finished. It goes by itself in a little over an hour. Run the command again            |
| `failed <id>` after a second run            | No loaded key opens that row, so it was unusable already. Revoke and connect the account again, or seal the site with `seal-cms-site.ts` |
| `unknown key id <id>`                       | A third key sealed it. Same as above                                                                                                     |

Keep the old key off-line until the last backup made before step 3 has expired, unless it leaked. After restoring such a
backup, load the old key as secondary and run the command again.

## What this does not change

`LEVYRAIL_PII_KEK` is another key with its own runbook ([pii-key.md](pii-key.md)) and has no rotation procedure yet.
