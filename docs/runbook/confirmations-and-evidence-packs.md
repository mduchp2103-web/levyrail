# Runbook: confirmations and evidence packs (ADR-034)

For whoever looks after the worker. It covers three queues of `levyrail-worker`: the e-mail with a client's confirmation link, the
signatures of confirmations, and the signed lists of evidence packs. The keys are in [receipt-signing-keys.md](receipt-signing-keys.md);
the daily anchoring is in [anchor-wallets.md](anchor-wallets.md).

**The rule for all three: a job that waits does no harm.** A pack is served without a signature while its list waits, and says so in its
`README.txt`. Nobody signs, sends or edits a row by hand.

**Status:** the tables are on `main` (migrations 0168 to 0178). The worker's three passes come with the pull requests of ADR-034 steps 3
and 4; a line of §3 that is not in the log yet belongs to one that is not deployed.

## 1. What switches each one on

| Queue                   | Runs when                                                                                                          | Otherwise                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| confirmation e-mail     | the worker has an e-mail sender (`LEVYRAIL_EMAIL_PROVIDER=resend` with its key, address and `LEVYRAIL_APP_ORIGIN`) | one line at the start: `worker confirmation mail: off …`. Due e-mails wait; their requests expire                       |
| confirmation signatures | the receipt signing key is on                                                                                      | the jobs wait                                                                                                           |
| evidence packs          | the receipt signing key is on, and `LEVYRAIL_RECEIPT_ISSUER` and `LEVYRAIL_APP_ORIGIN` are set                     | one line at the start: `worker evidence packs: off …` (for the two variables). The jobs wait; packs are served unsigned |

`LEVYRAIL_COST_CURRENCY` **must have the same value on the API and on the worker** (both use `USD` when it is not set). With two values
the two services write a different `receipt.json`, so no signed list ever matches and every pack is served unsigned.

## 2. Is it healthy?

As the owner, in a read-only session. The queries return counts and ids only.

```sql
BEGIN READ ONLY;
-- the two signing queues: what is due and how long it has waited
SELECT 'confirmations' AS queue, status, count(*), min(run_after) AS oldest, max(claims) AS claims, max(lapses) AS lapses
  FROM confirmation_sign_jobs WHERE status IN ('queued', 'claimed') GROUP BY status
UNION ALL
SELECT 'packs', status, count(*), min(run_after), max(claims), max(lapses)
  FROM evidence_pack_sign_jobs WHERE status IN ('queued', 'claimed') GROUP BY status;
-- given up after 10 lapsed leases (an erased org's jobs are ended too, with fewer)
SELECT 'confirmations' AS queue, id, created_at FROM confirmation_sign_jobs WHERE status = 'cancelled' AND lapses >= 10
UNION ALL
SELECT 'packs', id, created_at FROM evidence_pack_sign_jobs WHERE status = 'cancelled' AND lapses >= 10;
-- the e-mails, by what is known of them
SELECT status, reason, count(*) FROM confirmation_request_mails GROUP BY status, reason ORDER BY 1, 2;
COMMIT;
```

- **Healthy:** `queued` is small and `oldest` is a few seconds or minutes ago, or in the future.
- **After a daily anchor** the lists of every receipt of that day are queued at once. They go five at a time, so a large day takes a while.
- **`oldest` is far in the past:** the worker does not claim. Check that it runs and that signing is on (`receipt_signing_unavailable` in its log).

## 3. Lines in the worker's log

| Line                                                                       | Meaning                                                                      | What to do                                                                                                                                                   |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `worker evidence packs: claimed=<n>`                                       | normal                                                                       | nothing                                                                                                                                                      |
| `signing_held_for_review … reason=pack_too_large`                          | the pack is over 25 MiB; a download answers `413 pack_too_large`             | nothing; it is tried again each hour                                                                                                                         |
| `… reason=payload_too_large`                                               | what would be signed is over its size limit                                  | report it with the label                                                                                                                                     |
| `… reason=payload_malformed`                                               | the SDK's verifier refuses the form, or the list is not that of its files    | a fault in the code: report it with the label. Other jobs go on                                                                                              |
| `… reason=not_built error=<class>`                                         | the pack cannot be built from the rows. No text of the receipt is logged     | report it with the label and the class                                                                                                                       |
| `… reason=listed_key_unusable`                                             | the pack holds a signature of a revoked key, so its key list cannot be made  | expected after a revocation (receipt-signing-keys.md): no pack of this receipt can be made, signed or not, until the key list can name a revoked key (#1401) |
| `… reason=no_pack`                                                         | there is no such pack now, yet the database still counts it as signable      | report it if it repeats                                                                                                                                      |
| `signing_self_check_failed … reason=<verdict>`                             | the worker's own signature does not verify. **Signing stops for everything** | check that the worker's key, `kid` and issuer belong together (receipt-signing-keys.md §1)                                                                   |
| `worker confirmation mail: sent=… retry=… unknown=… failed=… unrecorded=…` | counts of one pass; never an address or a token                              | see §4 when `retry` or `unknown` repeats                                                                                                                     |

A held job is tried again every hour, by itself. After a fix is deployed there is nothing to reset.

## 4. The confirmation e-mail

- **`unknown` is never sent again** (hard rule 5): the link may have arrived. A row that was claimed when the worker stopped reads
  `unknown` too. Its request stays open for the seven days of the link, and until then a new one for that receipt is refused with
  `confirmation_request_open`. If the client has no e-mail, the agency enters the client's address again and has it checked: that voids
  the open requests of that client, and the agency can ask anew.
- **`retry` with `sender_refused`:** the provider refuses us, not the address: its key, the sending domain or a limit. The pass ends at the
  first one and tries again in an hour. Mend it within five attempts: the fifth that sends nothing voids the request, and the agency has
  to ask again.
- **`failed`:** the address was refused, or the request was closed before it was sent. The request is void.
- **To stop these e-mails** unset `LEVYRAIL_EMAIL_PROVIDER`, `LEVYRAIL_RESEND_API_KEY` and `LEVYRAIL_EMAIL_FROM` on the worker, all three: it
  refuses to start with a key or a sender and no provider. This also stops the worker's other e-mails.

## 5. A pack that is not signed

In this order:

1. **It never will be** if the receipt is a sandbox one, has not ended, is still reading, or belongs to an erased org. Its `README.txt` says which.
2. **It is waiting:** the receipt has a `queued` or `claimed` row in `evidence_pack_sign_jobs`. A change of the receipt, a confirmation or
   an anchor queues it again. This is normal for a few seconds.
3. **It is held:** look in the log for `evidence_pack=<action or verification>/<id>/<audience>`.
4. **No row and no list:** a download asks for the job itself. Download it once and look again after a minute.
5. **Every pack is unsigned:** §1, first the currency, then the signing key.

## 6. Known limits

- A receipt with more than 1,000 confirmations has no pack, signed or not: the job is held (`reason=not_built`).
- A leased job that lapses ten times is ended (§2, second query). The next change or download queues a new one for a pack; a confirmation
  has no such second way, so report it.
- A batch of the daily anchor and the queueing of its lists share one transaction, bounded by the anchor job's lease. Read the header of
  migration `0184_evidence_pack_anchor_queue` and issue #2292 before you raise either limit.
