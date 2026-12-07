[C1] **F7 VAT lát V2: migration 0063, job `vat.info` khi hành động kết thúc, bảng kiểm VIES và các phiên bản khối thông tin** (ADR-012 §2.3–§2.5)

## Cho Đức
Phần database của tính năng thông tin VAT. Khi một hành động có thông tin VAT kết thúc (thành công hay thất bại), Levyrail xếp một việc nền để tra thông tin VAT tại đúng thời điểm đó, và lưu kết quả thành các phiên bản chỉ thêm, không sửa. VIES sập thì ghi "chưa tra được" và hẹn tra lại trong 48 giờ. PR này chưa gọi VIES: phần gọi mạng (lát V3) chờ gói `packages/vat-info` của C2. Levyrail chỉ hiển thị thông tin, không tư vấn thuế.

## Handoff (English)
- **Spec:** ADR-012 §2.3 to §2.5, §2.6 (erasure class); `docs/debut/f7-vat-spec.md` §2, §4, §7. Core (migration).
- **Migration 0063** (`packages/db/drizzle/0063_vat_info.sql`, 194 lines; the drizzle snapshot is generated): job kind `vat.info`; tables `vat_checks` (one row per attempt, unique `(action_id, attempt)`) and `vat_info_blocks` (PK `(action_id, version)`); both append-only, RLS by org, same-org check to the action, the runtime role only selects. A trigger on `action_events` inserts the `vat.info` job in the transaction of the first `execution → SUCCEEDED|FAILED` event of an action whose snapshot has `vat`; a guard on `jobs` refuses a `vat.info` job for any other action. `vat_info_store(job, claim_token, check, block, rates_snapshot_id, retry_after)` (for `levyrail_app`): checks the claim, appends the check, writes the next version only when the block differs from the latest, closes the job, and queues a retry only within `as_of` + 48 hours.
- **Readers:** `packages/db/src/actions/vat.ts`: `readVatJob`, `readVatReceipt` (`null` | `{ status: "pending" }` | latest block).
- **Worker:** `apps/worker/src/run.ts` skips `vat.info` (never claimed) until slice V3; `dispatch.ts` only widens the job-kind type.
- **Also:** `infra/checks/rls-smoke.ts` (+2 tables), ADR-010 §2.10 (erasure classes of the two tables).
- **Tests (red first, commit 5400f72):** `packages/db/test/vat-info.pg.test.ts`, 7 cases, tenants A and B with two sites: no `vat` → no job; settle → exactly one job in the same transaction; denied/rejected/expired/cancelled → none; pending before version 1; `unavailable` → version 1 + a retry, none after 48 h; a changed answer → version 2 with the same `as_of`, an equal one → no version; wrong token or closed job → refused, nothing written; the runtime role cannot write either table; B reads nothing of A.
- **Deviations for C4:** `as_of` is read back from the settling event's `recorded_at` (the ADR says "stored with the job"; no new column); validation of the VAT number per country waits for C2's `packages/vat-info`.
- **For C3:** when this is in main, the receipt block reads `readVatReceipt`; the route passes `vat` to `proposeGenericAction` (#854).
- **Size:** about 420 hand-written lines without the test and the generated snapshot (one slice: tables + trigger + function + readers cannot stand alone separately).
- **Local run (PostgreSQL 16):** full run at 2e0e8737 and again inside the L1 branch at c65c9e47 (this content + main of 16:00Z): `pnpm lint` ✅, `pnpm typecheck` ✅, `pnpm -r --no-bail test` red only where this machine is always red (`apps/migrate` 7 files, `infra` 4 files, `tests/critical/migrate-job.test.ts`). At this head (e444d0d4, clean merge of main): `pnpm typecheck` ✅, `vat-info.pg.test.ts` + `propose-vat.pg.test.ts` 13/13.
- Self-review: checklist ✅ · tests run.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
