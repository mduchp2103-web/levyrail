# ADR-009a — A wallet-limit save names the version it was made from

- Status: **Accepted** (founder OK 9/12/2026, #278 7566805971; C4 "No blocking findings" on the code of #1131; C1 agreed to §2.3 on #278 7551961406).
- Date: 2026-12-09
- Ticket: LEV-020 (debut feature 6); issue #958 (C5, found from the wallet form of #961)
- Amends: ADR-009 §2.4 item 1 (`set_wallet_limit` gains a precondition) and `docs/api-spec-v1.md`
  §4.14 (`WalletLimit` gains `version`, the `PUT` body gains `if_version`, and a new problem code).
- Read with: ADR-009 §2.4, §2.4a; F6 `docs/debut/f6-x402-wallet-limit-spec.md`.
- No code before this ADR is accepted (hard rule 8).

## 1. Context

`PUT /v1/wallets/limits` replaces a wallet's limits whole, with no precondition. Here is how a save
can be lost:

1. Two people open the wallet form.
2. One lowers `max_per_day` to `0`, to stop the wallet.
3. The other then saves the copy they loaded earlier.

The second save silently brings the old limit back. Each save is recorded in `wallet_limit_events`,
but nothing refuses it.

The limit is a **money safety control** (ADR-009, F6): the second save undoes a stop, and neither
person is told. Today the web can only warn that this may happen and reload the table after every
save (#961).

A lost answer is also unclear. When a `PUT` answer is lost, the web cannot tell whether its save
applied or another person's save came after it.

The route is a **session** route of a person of the org, used only by the dashboard. It came after
the v1 freeze (it is not in `apps/api/openapi.v1.frozen.json`), so its shape may still change. The
change below is made together on the API and the web.

## 2. Decision

### 2.1 Every limit row has a version

- `WalletLimit` (the `GET` list and the `PUT` answer) gains **`version`**, an integer ≥ 1.
- A new row starts at `1`. Every `PUT` that changes the row adds `1`, in the same transaction as
  its `wallet_limit_events` row (hard rule 3). Saving the same values again counts as a change: the
  event is written and the version moves.
- The version is the row's own counter: never a time, never shared with another wallet or org.

### 2.2 A save names the version it was made from

- The `PUT` body gains **`if_version`**, which is **required**:
  - an integer, meaning "replace the row only if its version is still this one";
  - or `null`, meaning "create the row only; this wallet has none".
- The check is made under the row's lock (`SELECT … FOR UPDATE`, as `wallet_hold` takes it), in the
  transaction that writes. It cannot pass for two saves made from one version.
- **A mismatch** answers `409 version_conflict` and changes nothing: no row, no event, no version.
  The cases:
  - an integer that is not the stored version;
  - an integer for a wallet that has no row;
  - `null` for a wallet that has a row.

  The problem names no value of the stored row. The person reloads the table (`GET`), sees what is
  there now, and decides again. The server never merges two saves.

- **`version_conflict`** is a new value of the problem `code`, an open set (api-spec §1.9). It is
  `409`, not retryable: sending the same body again fails the same way.
- **A lost answer.** The `PUT` is never resent by itself (hard rule 5, the web's rule of #961). The
  web reads again:
  - the version it sent plus `1`, with its values, means its save applied;
  - anything else means it did not, or another save came after.

  Either way the person sees the current row.

### 2.3 Database (C1, one migration)

- `wallet_limits.version integer not null default 1`. The CHECK `version >= 1`.
- `set_wallet_limit(...)` gains `p_if_version integer` (null = create only). It has two paths, in
  one transaction each, and never writes before the version is settled:
  - **Replace** (`p_if_version` is an integer):
    1. lock the row with `SELECT … FOR UPDATE`;
    2. no row, or a version that is not `p_if_version`: raise `version_conflict`;
    3. otherwise `UPDATE … SET version = version + 1`;
    4. write the event, which holds the old and the new version.
  - **Create** (`p_if_version` is null). There is no row to lock, so the lock cannot be the check:
    1. a plain `INSERT … ON CONFLICT (org_id, network, asset, wallet) DO NOTHING RETURNING`,
       with `version = 1`;
    2. if no row comes back, another save created it first: raise `version_conflict`;
    3. otherwise write the event.

    The `DO UPDATE` upsert of today (`0060_wallet_limits.sql`) goes away: it is how a second
    create would silently replace the first. With `DO NOTHING`, the unique key is the one place
    where two creates meet, and only one of them inserts.

- On both paths the existing refusals (`invalid_wallet_key`, `invalid_amount`,
  `invalid_recipients`) come before the version check, so a bad body is a `400` whatever the
  version.

- RLS and the org binding are unchanged. The wallet key includes `org_id`, so a version of org A's
  row can never match or move org B's (hard rule 2).

### 2.4 The web (C5)

- The form keeps the `version` of the row it loaded and sends it as `if_version`, or `null` for a
  new wallet.
- On `409 version_conflict` it says that someone else saved this wallet since it was opened, and
  reloads.
- The warning "a save made at the same time can be replaced" goes away.

## 3. Rejected

- **`updated_at` as the version.** Two saves in one transaction time or on a clock step could tie,
  and a time's spelling would have to round-trip exactly. A counter has neither problem.
- **The `If-Match` header with an ETag.** It is a second channel beside the CSRF header for one
  dashboard route. A `412` is also another status for clients to learn. A field in the closed body
  is checked by the same schema as the rest.
- **`if_version` optional.** A client that leaves it out would keep the lost update. The route is
  session-only and its one client changes with it, so nothing is gained by leaving the gap.
- **Merging two saves field by field.** For a limit, merging two people's numbers is a decision
  only a person can take. A refusal is shown; a merge is silent.

## 4. Effect on the hard rules

- Rule 2: the version lives on the org's row; a body names no org.
- Rule 3: the version moves with its event in one transaction.
- Rule 5: a lost answer is settled by reading, never by resending.
- Rule 8: this ADR comes before the contract and the code.

Money stays atomic strings (rule 1); this changes no amount.

## 5. Acceptance tests (written first, red first)

1. Two saves made from version `n`, one after the other: the first answers `200` with version
   `n + 1`. The second answers `409 version_conflict`, and the row, its event list and its version
   are unchanged.
2. The same two saves at the same time (two connections, `READ COMMITTED` and `REPEATABLE READ`):
   exactly one passes. Two `if_version: null` saves at the same time on a new wallet: exactly one
   `201` and one `409`, one row at version `1`, one event (C4's finding on #964).
3. `if_version: null` on a wallet that has a row is `409`; on a new wallet it is `201` with
   version `1`. An integer on a wallet with no row is `409`.
4. Two tenants with the same `network`, `asset` and `wallet`: org B's save with org A's version
   moves nothing of A's and is judged against B's own row.
5. A body without `if_version`, or with a value that is not an integer ≥ 1 or `null`, is
   `400 validation_failed`. A bad limit with a stale version is `400`, not `409`.
6. The problem of a `409` holds no limit, recipient or other value of the stored row.
7. Web (C5): a save answered `409` shows the message and reloads. A lost answer is followed by one
   `GET` and never by a second `PUT`.
