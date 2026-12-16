# Runbook: erase plan reservations, and the monthly expiry step (ADR-022 §4)

Status: C2, 16/12/2026. The maintainer (or an operator they name) runs this on their own machine. Basis: ADR-022 §4 ("Retention and
erasure"), migration 0120 (`plan_reservations`), `infra/ops/erase-reservation.sh`. This is not legal advice; the privacy text on the
public site is a separate item (ADR-022 §6 point 5).

A reservation is an e-mail address, a plan, a client count and a consent record. It lives in `plan_reservations`, a global table that no
runtime role can read or write; the table owner is the one that deletes from it (a superuser can too). No IP address or header is stored. Rows are kept
**12 months from `created_at`**. The reservation route (ADR-022 PR 3b) does not go live before this script and this runbook are merged.

Command: `infra/ops/erase-reservation.sh`. It needs `MIGRATION_DATABASE_URL` (the address of the database **owner**) in the environment of
that command only, in the same plain form as for `infra/ops/erase-account.sh`. Never paste that address into a chat, an issue or a command
line. The script prints counts only, never an address.

## 1. An erasure request about a person

An erasure request about a person covers **every copy of their address**: run both commands.

1. Verify the sender as in `docs/runbook/erase-account.md` step 1 (only the address that is stored, or a confirmation link sent to it).
2. Erase the account, if there is one: follow `docs/runbook/erase-account.md`.
3. Erase the reservations of the address. The address goes in through standard input, so it stays out of the shell history and the process list:

   ```bash
   printf '%s\n' "the-address@example.com" | infra/ops/erase-reservation.sh -
   ```

   It prints `would delete N reservation row(s).` and `dry run: nothing changed.` Check that N is what you expect (one row per plan the person
   reserved; 0 means the address is not stored, which is also an answer to give the person). Then run it for real:

   ```bash
   printf '%s\n' "the-address@example.com" | infra/ops/erase-reservation.sh - --execute
   ```

   It prints `deleted N reservation row(s).` The address is trimmed and lower-cased the way `reserve_plan` stored it, so the spelling the
   person uses does not matter.

4. Write the date and the counts in the request file (outside the database). Database backups keep a deleted row until their own expiry;
   the privacy text says so. After a **restore** from a backup, run step 3 again for every address in the request file.

## 2. The monthly expiry step

Once a month, delete the reservations older than 12 months:

```bash
infra/ops/erase-reservation.sh --older-than-months 12
infra/ops/erase-reservation.sh --older-than-months 12 --execute
```

The first line is the dry run (it prints how many rows would go), the second deletes them. The funnel command (ADR-022 PR 3c) shows the
overdue count, so the step is not forgotten. The two modes exclude each other: an address together with `--older-than-months` is refused.

## If something is wrong

| Message                                                                  | Meaning and what to do                                                                                                       |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `MIGRATION_DATABASE_URL (the owner of the database) is not set.`         | Set it for this one command; exit 2.                                                                                         |
| `give an address or --older-than-months, not both.`                      | Run the two modes as two commands; exit 2.                                                                                   |
| `the address is blank.`                                                  | Standard input was empty; exit 2.                                                                                            |
| `failed: the database refused (lock timeout)`                            | Another transaction holds the table; nothing was deleted. Run it again later.                                                |
| `failed: the database refused (permission denied)` or `(does not exist)` | The URL is not the owner's, or migration 0120 is not applied there. Nothing was deleted. Check the URL and the release step. |
| `failed: the database refused (row-level security)`                      | The URL is not the table owner's (a policy would hide rows from that role). Nothing was deleted. Use the owner's URL.        |
| `failed: the database refused (connection)`                              | The connection broke. If it broke after the delete was sent, the outcome is unknown: run the dry run again before deciding.  |
| `failed: the database refused (other)`                                   | Something not listed above (for example an address that is not valid UTF-8). Nothing is known: run the dry run again.        |
| `unexpected answer from the database.`                                   | Nothing is known about the result: run the dry run again and compare the count before running with `--execute` again.        |
