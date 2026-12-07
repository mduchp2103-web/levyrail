[C1] **CHỜ REVIEW (core, C4), sau PR L2a.** LEV-010 lát L2b (ADR-010 §2.8; spec-erasure §3): gác ghi trên bốn bảng nội dung còn lại. __BASE__

## Cho Đức

PR trước (L2a) chặn nội dung của khách đã bị xoá quay lại qua các sổ "điều đã xảy ra". PR này làm cùng việc cho bốn chỗ còn lại, là những chỗ hệ thống lưu tạm hoặc gửi đi:

- câu trả lời lưu để phát lại khi agent gửi trùng yêu cầu: sau khi xoá chỉ lưu chữ cố định "đã xoá";
- sự kiện xếp hàng để gửi webhook: chỉ giữ mã và loại sự kiện, không giữ nội dung;
- lỗi ghi lại khi gửi webhook hỏng: thay bằng chữ "đã xoá";
- địa chỉ webhook mới: bị từ chối cho khách đã xoá.

Khách khác không bị ảnh hưởng. Chưa có hàm xoá (lát L3).

## Cho C4

- **Migration `0066_erasure_guard_mutable`** (35 dòng, chỉ SQL tay, không đổi bảng): `idempotency_keys(response_body)` gác ở `INSERT OR UPDATE` (dòng được hoàn tất bằng `UPDATE`); `outbox_deliveries(error)` tombstone; `outbox_events` có hàm riêng `erasure_guard_outbox_event()` giữ `id` + `type` của sự kiện và bỏ phần còn lại; `webhook_endpoints` từ chối dòng mới (`LRE01`).
- **Khác spec §3:** `outbox_events` và `outbox_deliveries` là bảng chỉ-thêm (migration 0012), nên chỉ cần gác `INSERT`, không cần `UPDATE`.
- **Test** `packages/db/test/erasure-guard-mutable.pg.test.ts`, 5 ca, đỏ trước ở `397b2ba`: trigger có trên bốn bảng và chạy cuối; câu trả lời lưu sau khi xoá là tombstone ở cả `INSERT` và lúc hoàn tất, của B nguyên vẹn; sự kiện xếp hàng chỉ còn `id` và `type`; lỗi gửi thành tombstone, dòng không có lỗi vẫn không có; webhook mới bị từ chối cho A, B đăng ký được.
- **Sửa một test đã có của chính chuỗi này** (`erasure-guard.pg.test.ts`, L2a, chưa vào main): danh mục trigger tăng bốn bảng, cùng commit với migration. Không nới khẳng định nào.
- **9 đột biến, cả 9 đỏ.** Hai cái ban đầu sống sót; tôi thêm khẳng định ở `bb862e7` để bắt chúng.

Self-review: checklist ✅ · tests run

### Handoff

- Ticket: LEV-010 (slice L2b) · ADR-010 §2.8 · spec-erasure §3
- Base SHA: head of the L2a PR · Head SHA: see the PR head
- Files changed: `packages/db/drizzle/0066_erasure_guard_mutable.sql` + `meta/0066_snapshot.json` + `_journal.json`, `packages/db/test/erasure-guard-mutable.pg.test.ts` (new, 5 cases), `packages/db/test/erasure-guard.pg.test.ts` (catalogue +4 tables), `docs/progress/2026-12-07-c1-lev010.md`
- Migrations: `0066_erasure_guard_mutable` (one function, triggers on four tables, no table change)
- Commands run + result: at 668a538, PostgreSQL 16 locally: `pnpm lint` ✅ · `pnpm typecheck` ✅ · `pnpm -r --no-bail test`: every package green (db 735) except the three suites that are always red on PostgreSQL 16 on this machine and are untouched here (`apps/migrate` 7 files, `infra` 4 files, `tests/critical` `migrate-job.test.ts`). The head adds docs only. PostgreSQL 17 is CI.
- Acceptance cases covered: late writes into the four mutable content tables after the marker, two tenants.
- Not covered / open risks: `erase_account` (L3); readers and the receipt (L4); concurrency of these four tables with a running erasure is covered by the shared `erasure_pass` path tested in L2a, not per table.
- Tests assigned to Codex: `tests/adversarial/**`: a replayed idempotent request of an erased org never returns the stored plaintext response.
- Founder questions: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
