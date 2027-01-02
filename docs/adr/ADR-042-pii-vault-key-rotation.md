# ADR-042 — Rotating the key that wraps the personal-data keys

- Status: **Proposed**; needs maintainer approval. No code before that.
- Date: 2027-01-02
- Finding: the sealing keys cannot be rotated, the half ADR-040 §2.7 left open · hard rules 2, 3, 8,
  10, 16
- Would amend, in the PRs that build it: ADR-028 §2.5 (the vault key), `docs/runbook/pii-key.md` (its
  section "Do not change it afterwards"), `docs/runbook/restore-after-incident.md` (the sentence "The two
  sealing keys have no rotation procedure yet", and the variables of the API and the worker),
  `docs/runbook/staging-to-production.md` (the line of the keys) and `infra/test/render-pii-kek.test.ts`
  (it pins the key to the API and the worker; the second one joins it).

## 1. Context

The vault keeps small values that must not sit in a table in clear. It has two layers:

| Layer | Where                                      | Sealed under                                |
| ----- | ------------------------------------------ | ------------------------------------------- |
| value | `pii_values` (append-only)                 | the data key of its subject                 |
| key   | `pii_subject_keys.wrapped_dek` (+`kek_id`) | `LEVYRAIL_PII_KEK`, one key per environment |

- A **subject** is one row per org and reference. Today that is `webhook:<endpoint id>` (the signing
  secret of an outbound webhook endpoint) and `tenant:<org id>` (an optional copy of an import's
  payload, in the import library; neither service runs it).
- `kek_id` is a **fingerprint** of the key (`kek-` and 16 hex characters), not a name that a person
  types. A row whose id is not the loaded key's is refused.
- Only one key can be loaded. After a change of the key every older row is refused. The worker
  cannot sign a webhook, and the only way back is to switch each endpoint off, make it again and
  give its receiver a new secret.
- Erasing a subject sets its `wrapped_dek` to NULL. The table's guard allows that one change, and
  no other, to anybody, the owner included.

ADR-040 solved the same problem for the key of connector, CMS and Slack secrets. This text follows it
and says where the vault differs.

## 2. Decision

1. **Two keys can be loaded, in two roles.** `LEVYRAIL_PII_KEK` is the **current** key: the only
   one that wraps. An optional `LEVYRAIL_PII_KEK_SECONDARY` may only **unwrap**. The API, the worker
   and the command of §2.6 read both through one loader.
2. **No id variables** (different from ADR-040). The id is computed from the key, so two
   keys cannot be swapped under each other's id, and a mistyped key gets an id that no row has.
3. **A wrong set is "not usable", as a wrong key is today.** The set is wrong when a key is not 32
   bytes of base64, when the two are equal, or when a secondary is set without a current one. An
   empty string counts as absent. The API then does not register the webhook endpoint routes, the
   worker sends no webhook and the deliveries wait, and each prints one fixed line that names the
   variable and never a value. The service itself still starts: this stays as ADR-028 §2.5 has it. The
   secondary key joins `OTHER_KEY_VARIABLES` of the verification ports, so no other key may equal it.
4. **Wrap with the current key, unwrap by the stored id.** A new subject gets a data key wrapped with
   the current key. A row opens with the loaded key whose id it carries, and otherwise not at all. The
   additional authenticated data stay as they are: the org and the subject's reference for the data
   key; the org, the key row and the kind for the value.
5. **The rollout is the one of ADR-040 §2.5**, so an operator learns one procedure.

   **Step 0:** both services run a release that has the two-key loader, and this is confirmed. An older
   release ignores the second variable without a word.

   1. Deploy both services with **current = old, secondary = new.**
   2. When no instance from before step 1 is left, deploy both with **current = new, secondary =
      old.** Then make one test endpoint in an internal org through the API and let the worker deliver a
      test event to it, and one to an endpoint made before. That proves both keys on both sides.
   3. When no instance of step 1 is left, run the command (§2.6).
   4. When a final count finds no live row under another id, remove the old key from both services
      and deploy.

   A stop between two steps leaves every row openable. From step 2 on a rollback is at most one step
   back, and never to a release without the two-key loader. Both values of one service are changed
   in one save.

6. **A command wraps the data keys again, run by a person.** One run per environment, on the
   migration login, never in CI and never as a job of the worker. Keys come from the environment only,
   and database errors are printed as fixed text. For each row of `pii_subject_keys` that still has a
   data key and does not carry the current id, **one row per transaction**:
   - it unwraps the data key with the secondary key and wraps the **same** data key with the current
     one. `pii_values` is not read for this and never written;
   - the write changes `wrapped_dek` and `kek_id` only, and matches the row by its id **and** by both
     old values. A subject that was erased in the meantime matches no row, so **its key never comes
     back**; the command counts it;
   - it reads the row back and unwraps it with the current key before the commit; otherwise that row is
     rolled back and the run goes on.

   **Before its first write the command proves that its current key is the one the services run:** it
   must unwrap at least one row that carries the current id and that it did not write (the test
   endpoint of step 2). If there is none, it writes nothing, says why and exits non-zero. A **dry run**
   does the same reads, writes nothing and prints the same counts.

   **Output:** the counts `re-wrapped`, `already current`, `erased` (no data key, nothing to do),
   `changed meanwhile`, `failed` and `unknown key id`, and the row ids of the last two; never a value,
   a key or a subject's reference. It exits non-zero unless the final count is zero. A finished run
   changes nothing when run again. A lost connection during a commit is safe to run again.

7. **One migration is needed** (different from ADR-040, which needs none). The guard of
   `pii_subject_keys` gets one more allowed change, and nothing else about the table changes:
   - only through one new function, which no runtime role may run;
   - only as the owner of the table, with a setting that the function makes local to its
     transaction, as the erasure does. The setting alone is not enough;
   - only from a data key to a data key, with a different `kek_id`. `id`, `org_id`, `subject_ref`,
     `created_at` and the two erasure columns stay, and a row with no data key never gets one.

   The tests have two orgs, each with two subjects.

8. **What rotation does not do, and the runbook says it.**
   - **It does not change a data key or a value.** When the old key may be known to someone else, the
     values themselves are replaced: each webhook endpoint is made again, which also gives it a new
     data key. That comes first, and the rotation after it.
   - **Backups.** Rows restored from a backup made before the command need the old key. It stays in
     the password manager until the last such backup has expired. After a restore it is loaded as the
     secondary key and the command is run again. Subjects erased after the backup are erased again,
     as step 8 of the erasure runbook (`docs/runbook/erase-account.md`) says.
   - **An erased subject keeps the id of the key it once had.** It has no data key, so the count leaves
     it out.
9. **The lookup token must not depend on this key.** `piiLookupToken` derives its key from
   `LEVYRAIL_PII_KEK`. Nothing stores such a token today; only a test calls it. A stored one would
   stop matching after a rotation. So nothing may store one before it has a key of its own, and the
   function's comment says so. Removing the function instead is a smaller change, and equally good.
10. **Audit.** The command writes no event per row: nothing a customer or a receipt shows has changed.

## 3. Acceptance tests

Real PostgreSQL, two orgs, each with two webhook endpoints, and one erased subject:

- (a) with only the old key loaded everything works as now (a regression guard);
- (b) with old current and new secondary, a row wrapped with the new key opens; with new current and
  old secondary, every row opens and a new endpoint's data key carries the new id;
- (c) after the command, every live row carries the new id and opens with the new key **alone**; the
  rows of `pii_values` are the same byte for byte; the worker still signs, with the same secret as
  before;
- (d) a wrapped key moved to another org or another subject opens under neither key, before and after;
- (e) a subject erased between the read and the write stays erased, and so does one erased before the
  run; an erasure and the command at the same time never deadlock;
- (f) a run stopped between two rows, and one killed inside a transaction, leave every row openable
  with both keys; the next run finishes, and a further full run changes no byte;
- (g) each wrong set of §2.3 turns the routes and the sender off with one fixed line and no value, and
  deliveries wait and are not closed;
- (h) with a wrong current key the command changes no row and exits non-zero; the dry run writes
  nothing in any case; a damaged row and a row with a third id are listed by id only;
- (i) the guard refuses every other change, for the owner and for each runtime role, with the setting
  on: a changed org, subject or date, the same `kek_id`, a data key for an erased row, a shred through the
  new function; and no runtime role may run the function;
- (j) the loaders of two neighbouring steps run together: what each wraps the other opens;
- (k) no output or log line holds a key, a data key, a secret or a subject's reference.

## 4. Rejected

- **Encrypt the values again under new data keys.** `pii_values` is append-only, and the rotation
  does not need it. Where a value must be replaced, making the endpoint again does it (§2.8).
- **Wrap again when a row is read.** The worker's role would need a right to change keys, and rows that
  nobody reads would keep the old key for ever.
- **Wrap again at start-up, or switch in one deploy.** As ADR-040 §4: the API and the worker do not
  switch together, and a bad key would be used on every row before a person sees the first error.
- **An external key service.** A new service, a cost and a new way to fail for one small table. If one
  comes later, it takes the place of `LEVYRAIL_PII_KEK` and the command of §2.6 moves the rows to it.
- **One key for both vaults.** ADR-040's key and this one stay apart, so that one never opens what
  the other protects.

## 5. Order of work, once accepted

1. The migration of §2.7 with its tests (`core`).
2. The two-key loader in the API and the worker, with `render.yaml` and the tests (a)–(d), (g), (j).
3. The command, the runbook and the tests (c), (e), (f), (h), (k).

Nothing changes for a customer in any of them, and the key in use stays the same until an operator starts
a rotation.
