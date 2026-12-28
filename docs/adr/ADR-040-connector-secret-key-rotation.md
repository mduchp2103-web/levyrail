# ADR-040 — Rotating the key that seals connector, CMS and Slack secrets

- Status: **Proposed** on 28/12/2026; needs maintainer approval before any code (hard rule 8).
- Date: 2026-12-28
- Ticket: C4-F5 (round 5 review: the sealing key cannot be rotated; levyrail-ops #5, 8052783484) ·
  hard rules 2, 3, 10, 16
- Amends, once accepted: `docs/debut/f1-connectors-spec.md` §5a.2 (the key), ADR-006 §2.2 (the
  sealed CMS credential), ADR-011b and ADR-011c (the sealed connect secrets), and the sentence of
  `docs/runbook/restore-after-incident.md` that says the two sealing keys have no rotation
  procedure.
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
stored secret unopenable, and each caller keeps its present refusal (a connector read finds no
credential, a CMS site cannot be opened, a WooCommerce return fails its key check). The only way
back is to ask every person to connect again. Without a rotation path, a key that must be
replaced (a leak, a person leaving, a routine change) is a bigger event than the thing it
protects.

## 2. Decision

1. **Two keys can be loaded, in two roles.** `LEVYRAIL_CONNECTOR_SECRET_KEY` (+ `_ID`) is the
   **current** key: the only one that seals. An optional `LEVYRAIL_CONNECTOR_SECRET_KEY_SECONDARY`
   (+ `_SECONDARY_ID`) is a key that may only **open**: the old key while it is being retired, or
   the new key while it is being introduced (§2.5). Both ids use the existing rule (1 to 32 of
   `a-z 0-9 _ -`). The API, the worker and every other caller of `connectorKeyFromEnv`
   (including `packages/db/src/ops/seal-cms-site.ts` and the managed-proposal path of the worker)
   read the same variables through one two-key loader.
2. **Start-up refuses a wrong set, with one line that names the variable and never a value:**
   the two ids are equal; the two keys have the same bytes under two ids (a "rotation" that
   changes nothing); a secondary key without its id, or its id without its key; a secondary key
   while the current key is absent (today that silently turns connectors off); a bad length or a
   bad id. A first rotation away from the default sets a new current id and names `k1` as the id
   of the old key; keeping `k1` as the id of the new key is refused as "equal ids".
3. **Seal with the current key only.** Every new or replaced secret carries the current id.
4. **Open by the stored id.** A row opens with the key whose id it carries, and otherwise not at
   all (`null`; each caller keeps its present refusal and the reason is never told). The
   additional authenticated data are unchanged: a ciphertext still opens only for its own binding.
   The bindings differ by table and are built where each row is made: org, account and provider
   for connector secrets; org, site and the host of the site's address for CMS secrets; the
   installation for Slack; and, for pending connect secrets, the flow's own derived binding. The
   command (§2.5) builds each binding from the stored parent rows, never from an argument.
5. **The rollout has four steps, because the API and the worker are separate services that do
   not switch at the same instant.** The new key is first made able to open, then made to seal:
   1. Deploy both services with **current = old, secondary = new.** Nothing seals with the new
      key yet; every instance can already open what the new key will seal.
   2. When no instance of the first deploy is left, deploy both with **current = new, secondary =
      old.** New secrets are sealed with the new key; every row still opens.
   3. When no instance of the second deploy is left, run the re-seal command (§2.6).
   4. When a final count finds no row whose id is not the current one (repeat it just before
      this step), remove the old key from both services and deploy.
      A crash or a partial run in any step leaves every row openable.
6. **A re-seal command, run by a person.** One command per environment, like
   `seal-cms-site.ts`. It runs on the migration login, never in CI and never as a job of the
   worker. Keys come from the environment only, never from an argument, and database errors are
   printed as fixed text, because a driver error can quote a value. For `cms_site_secrets`,
   `connector_secrets` and `slack_installation_secrets` it opens each row whose id is not the
   current one with the key of that id, and writes it again under the current key, **one row per
   transaction**:
   - the write is an `UPDATE` that matches the primary key, `key_id`, `nonce` and `ciphertext` it
     read and changes only those three columns. It is never a delete and insert, so a secret that
     was revoked, erased or replaced in the meantime does not come back and is not overwritten
     (the update then matches no row, and the command counts it);
   - it reads the row back and opens it with the current key before the transaction commits;
     otherwise it rolls that row back and goes on;
   - a connection lost during the commit is an unknown outcome for that row; running the command
     again is safe, because it only touches rows that still carry another id.
     **Pending connect secrets are not re-sealed.** They are purged after ten minutes (every
     start-up and `auth_housekeeping`), their binding is built in the API's flow code, and a
     re-sealed copy would outlive its purpose. The command counts them; step 4 of §2.5 waits until
     none carries the old id.
     **Output:** per table the counts `re-sealed`, `already current`, `changed meanwhile`, `failed`
     and `unknown key id` (a row whose id is neither loaded id), and the **ids** of the rows of the
     last two, never a value. It exits non-zero unless a final count finds no row of the four
     tables, pending ones included, whose id is not the current one. A finished run changes no
     bytes when run again.
7. **What rotation does not do, and the runbook says it.**
   - A copy of the database made before the re-seal still opens with the old key. After a leak the
     secrets themselves (the provider tokens and application passwords) are replaced at their
     providers first; rotating the sealing key is the second step.
   - A backup also matters for recovery: after the old key is removed, restoring a backup made
     before the re-seal gives rows that nothing can open. So the old key is kept offline until
     the last such backup has expired, unless it leaked. After a restore, the old key is loaded
     as the secondary key and the command is run again. If the old key leaked, those connections
     are made again.
   - **The key that wraps the personal-data keys (`LEVYRAIL_PII_KEK`) is out of scope.** It is a
     different key, held by a different part of the code, and only one of it can be loaded today.
     Rotating it needs its own text (a two-key load and a re-wrap of the small per-subject data
     keys, not of the data). The finding of round 9 (R9-4, "sealing keys cannot be rotated"):
     closed for the key of this ADR, stays open for that key, owner C1.
8. **No schema change is expected.** The four tables already store `key_id`, and each has a
   same-org trigger on insert and update that allows this update. If C1 finds a table that forbids
   it, that is a migration, C1's, with its own two-tenant test.
9. **Audit and logging.** The command writes no event per row (no new event type; the secrets
   are not part of any receipt). Its output is the counts and row ids above; start-up lines
   never carry a key or a hash of one.

## 3. Acceptance tests (C1, with C2)

Real PostgreSQL, two orgs with two sites each, one row of each of the four tables per org:

- (a) rows sealed under key A open with A as current;
- (b) with A current and B secondary, a row sealed with B opens (step 1 of §2.5); with B current
  and A secondary, all rows open and a new secret is sealed with B;
- (c) after the command, every row of the three re-sealed tables carries B's id and opens with B
  alone; a forced open with A's key under B's id fails (so a changed id alone would not pass);
- (d) a row moved to another org's binding, **and** a row moved to another site or account of
  the same org, does not open under either key, before **and after** the re-seal;
- (e) a secret replaced, and one deleted (revoked, erased), between the read and the write of the
  command is neither overwritten nor brought back;
- (f) a run stopped between two rows, and one killed inside an open transaction, leave every row
  openable with both keys loaded, and the next run finishes the rest; a second full run changes
  no byte;
- (g) every refusal of §2.2 stops the start-up with one fixed line and no value, including a
  secondary key without a current key and the same bytes under two ids;
- (h) the output of the command and of every refusal contains none of the plain secrets or key
  bytes; a failed read-back rolls back that row only and the run goes on; a corrupt row and a row
  with a third id are listed by id and the exit is non-zero;
- (i) the runtime roles still cannot update the four tables, and the pending rows are counted and
  never written.

## 4. Rejected

- **A key service or envelope encryption.** A new service, a new cost and a new failure mode for
  one table family; the two-key rule gives the rotation without them.
- **Re-sealing lazily, when a row is read.** A reader's narrow role would need a new update path
  for secrets, a second writer in production, and rows that nobody reads would keep the old key
  for ever.
- **Re-sealing at start-up.** A deploy would write secrets under a lock nobody watches, and a bad
  new key would damage every row before a person saw the first error.
- **Switching the key in one deploy.** The API and the worker do not switch together; for some
  minutes one of them would hold secrets the other cannot open.
- **More than two keys.** A second rotation starts only after the first one has finished.

## 5. Needs maintainer approval

This ADR changes how a production secret key is handled. Approval of the two-key rule, the
four-step rollout and the person-run command is needed before C1 writes code.
