# ADR-040 — Rotating the key that seals connector, CMS and Slack secrets

- Status: **Proposed** on 28/12/2026; needs maintainer approval before any code (hard rule 8).
- Date: 2026-12-28
- Ticket: C4-F5 (round 5 review; levyrail-ops #5, 8052783484) · hard rules 2, 3, 10, 16
- Amends, once accepted: `docs/debut/f1-connectors-spec.md` §5a.2 (the key), ADR-006 §2.2 (the
  sealed CMS credential), ADR-011b and ADR-011c (the sealed connect secrets).
- Owner of what follows:
  - **C1:** `packages/db/src/actions/connector-seal.ts`, the re-seal command and their tests;
  - **C2:** the deploy variables, `render.yaml`, the runbook;
  - **C4:** gates the code as `core`.

## 1. Context

Four tables hold secrets sealed with AES-256-GCM under one key, `LEVYRAIL_CONNECTOR_SECRET_KEY`
(`cms_site_secrets`, `connector_secrets`, `connector_pending_secrets`,
`slack_installation_secrets`). Each row stores the id of the key that sealed it
(`LEVYRAIL_CONNECTOR_SECRET_KEY_ID`, default `k1`). `open` refuses a row whose id differs from the
one loaded key, and only one key is loaded. So the key cannot be changed: a new key makes every
stored secret `no_credential`, and the only way back is to ask every person to connect again.
Without a rotation path, a key that must be replaced (a leak, a person leaving, a routine change)
is a bigger event than the thing it protects.

## 2. Decision

1. **Two keys can be loaded.** `LEVYRAIL_CONNECTOR_SECRET_KEY` (+ `_ID`) is the **current** key.
   An optional `LEVYRAIL_CONNECTOR_SECRET_KEY_PREVIOUS` (+ `_PREVIOUS_ID`) is the key being
   retired. Both ids use the existing rule (1 to 32 of `a-z 0-9 _ -`) and **must differ**; equal
   ids, or a previous key without its id, stop the start-up with one line that names the variable
   and never a value. The API and the worker read the same variables.
2. **Seal with the current key only.** Every new or replaced secret carries the current id.
3. **Open by the stored id.** A row opens with the current key when its id is the current id, with
   the previous key when its id is the previous id, and otherwise not at all (the answer is as
   today: `null`, which callers read as `no_credential`; the reason is never told). The additional
   authenticated data are unchanged, so a ciphertext still opens only for its own org, account,
   provider and host (or installation).
4. **A re-seal command, run by a person.** One command per environment, like
   `packages/db/src/ops/seal-cms-site.ts`: it opens each row sealed under the previous id and
   writes it again under the current key, **one row per transaction**, changing only `key_id`,
   `nonce` and `ciphertext`. It writes a row only if the row still holds the bytes it read (so a
   secret replaced meanwhile is never overwritten), and it reads the row back and opens it with
   the current key before the transaction commits; otherwise it rolls that row back and goes on.
   It prints counts per table (`re-sealed`, `already current`, `unopenable`) and the **ids** of
   rows it could not open, never a value. It can be run again: a finished run changes nothing.
   It runs on the migration login, across orgs, never in CI and never as a job of the worker.
5. **The procedure** (the runbook text is C2's):
   - set the new key as current and the old one as previous on the API and the worker, deploy;
   - run the command until `already current` covers every row and `unopenable` is 0 (or each
     listed row is understood);
   - remove the previous key from both services, deploy.
     Between the first and the last step both keys are loaded, so a crash or a partial run leaves
     every row openable.
6. **What rotation does not do, and the runbook says it.** A copy of the database made before the
   re-seal still opens with the old key. After a leak the secrets themselves (the provider
   tokens and application passwords) are replaced at their providers; rotating the sealing key is
   the second step, not the first.
   **The key that wraps the personal-data keys (`LEVYRAIL_PII_KEK`) is out of scope.** It is a
   different key, held by a different part of the code, and only one of it can be loaded today.
   Rotating it needs its own text (a two-key load and a re-wrap of the small per-subject data
   keys, not of the data); R9-4 stays open for that key, owner C1, and this ADR does not close it
   for it.
7. **No schema change is expected.** The four tables already store `key_id`, and their update
   path exists (`connector_secrets_same_org` allows an update). If C1 finds a table that forbids
   the update, that is a migration, C1's, with its own two-tenant test.
8. **Audit and logging.** The command writes no event per row (no new event type; the secrets
   are not part of any receipt). Its output is the counts and row ids above; start-up lines
   never carry a key or a hash of one.

## 3. Acceptance tests (C1, with C2)

Real PostgreSQL, two orgs, two sites, one row of each of the four tables per org:
(a) rows sealed under key A open with A as current; (b) with B current and A previous, all eight
rows open, and a new secret is sealed with B; (c) after the command, every row has B's id and
opens with B alone, and nothing opens with A alone; (d) a row of org 1 moved to org 2's binding
does not open under either key; (e) a secret replaced between the read and the write of the
command is not overwritten; (f) a run stopped after half the rows leaves every row openable with
both keys loaded, and the next run finishes the rest; (g) equal ids, a previous key without its
id, a bad length, or a bad id stop the start-up with one fixed line and no value; (h) the output
of the command and of every refusal contains none of the plain secrets or key bytes.

## 4. Rejected

- **A key service or envelope encryption.** A new service, a new cost and a new failure mode for
  one table family; the two-key rule gives the rotation without them.
- **Re-sealing lazily, when a row is read.** The reader is a worker or an API route with a
  narrow role; giving it a write path for secrets is a second writer in production, and rows that
  nobody reads would keep the old key for ever.
- **Re-sealing at start-up.** A deploy would write secrets under a lock nobody watches, and a bad
  new key would damage every row before a person saw the first error.
- **More than two keys.** A second rotation starts only after the first one has finished.

## 5. Needs maintainer approval

This ADR changes how a production secret key is handled. Approval of the two-key rule and the
person-run command is needed before C1 writes code.
