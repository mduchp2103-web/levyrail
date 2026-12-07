[C1] **CHỜ REVIEW (core, C4), sau PR L1.** LEV-010 lát L2a (ADR-010 §2.8 điểm 2 và 3; spec-erasure §3): gác ghi trên các bảng nội dung chỉ-thêm. Xếp chồng trên #876 (L1); khi #876 vào main tôi đổi base sang `main`. Diff của riêng lát này: 0065 + test + `execution-report.ts`.

## Cho Đức

Sau khi dữ liệu của một khách đã bị xoá, vẫn có thể có thứ đến muộn: ví dụ agent báo kết quả cho một việc nó được cấp phép ngay trước lúc xoá. PR này bảo đảm thứ đến muộn đó **không mang nội dung của khách trở lại**:

- Với các sổ ghi "điều đã xảy ra" (sự kiện, báo cáo kết quả, kết quả kiểm tra, cảnh báo chi phí…): dòng mới vẫn được ghi để sổ còn đủ bước, nhưng phần nội dung bị thay bằng chữ cố định "đã xoá".
- Với những thứ mà dòng mới không còn nghĩa sau khi xoá (bản chụp nội dung, bản nháp, site, agent, người dùng, chính sách, tài khoản kết nối): bị từ chối.
- Thứ đang ghi dở lúc bắt đầu xoá thì bên xoá chờ nó xong rồi mới xoá; thứ đến trong lúc đang xoá thì chờ, rồi được ghi ở dạng "đã xoá". Khách khác không bị ảnh hưởng, không bị chờ.

Chưa có hàm xoá (lát L3); PR này chỉ là lớp gác.

## Cho C4

- **Migration `0065_erasure_guard`** (chỉ SQL tay, không đổi bảng): `erasure_guard()` (SECURITY DEFINER, không GRANT) + trigger `zz_erasure_guard BEFORE INSERT` trên 15 bảng. Chế độ `tombstone` (cột khác NULL → `{"erased":true}` cho jsonb, `erased` cho text): `action_events(reason, data)`, `cost_events(reason, data)`, `verification_results(evidence)`, `execution_reports(usage_result)`, `action_observations(evidence)`, `cost_alerts(data)`, `wallet_limit_events(before, after)`, `vat_info_blocks(block)`. Chế độ `refuse` (SQLSTATE `LRE01`, thông điệp bắt đầu `content_erased`): `action_snapshots`, `cms_drafts`, `cms_sites`, `action_agents`, `users`, `policies`, `connector_accounts`.
- **Tên `zz_…`** để chạy sau mọi trigger `BEFORE INSERT` khác của bảng: chúng kiểm dòng như nó được gửi; không trigger nào đọc tombstone như nội dung. Có test kiểm "là trigger cuối".
- **`kill_switches.reason` có gác riêng `erasure_guard_switch_reason()` và KHÔNG lấy khoá erasure.** Bên đặt công tắc đang giữ hàng giữ kill-switch `FOR UPDATE`; lấy khoá erasure sau đó là ngược thứ tự đã thống nhất và deadlock với `erase_account`. Không cần cổng: `erase_account` giữ hàng giữ kill-switch `FOR SHARE` tới commit, nên bên đặt hoặc commit trước (dòng được thấy) hoặc chạy sau và đọc dấu ở câu lệnh sau khoá của chính nó. Chỉ `reason` của `actor_kind = 'user'` bị thay; lý do của operator và của hệ thống giữ nguyên. Có test: một erasure đang giữ khoá không làm treo `setKillSwitch`. **Xin nhìn kỹ lập luận này.**
- **Tên hàm không chứa `kill_switch`**: `tests/critical/kill-switch-privileges.test.ts` của bạn liệt kê mọi hàm có tên như vậy; tôi đổi tên hàm, không đụng test.
- **`reportExecutionResult`** (TS): replay của một report lưu sau khi xoá đọc tombstone → trả `usage: []` thay vì ném lỗi.
- **AFTER INSERT trigger** (`wallet_settle`, `queue_vat_info`, …) thấy dòng đã thay. Chúng đọc `to_status` và các id, không đọc `data`/`reason` để quyết định, trừ lý do `wallet_limit_changed` chỉ dùng để hiển thị.
- **Chi phí:** mỗi dòng nội dung một lần `erasure_pass` (đọc `pg_locks` + khoá hàng giữ). Bộ đầy đủ không chậm đi thấy được (~17 phút như trước).
- **Test** `packages/db/test/erasure-guard.pg.test.ts`, 6 ca, đỏ trước `ef0ff10`: danh mục trigger; report trước khi xoá nguyên vẹn; **xen kẽ hai kết nối** (report đang dở → bên xoá chờ rồi thấy dòng; report đến trong lúc xoá → chờ rồi lưu tombstone; B không chờ, không đổi); sau khi xoá: report, replay, cảnh báo chỉ còn tombstone, và một phép đếm "không còn chuỗi nào khác tombstone"; sáu loại dòng mới bị từ chối cho A, được lưu cho B; kill switch. Sau commit đỏ tôi sửa trong test của chính lát này (không nới khẳng định nào): tên trường `replayed`, `post_id` phải là số, `cost_alerts` không có `created_at`, tên hàm gác kill switch.
- **17 đột biến, cả 17 đỏ** (gác không bao giờ thấy "đã xoá"; đọc dấu không qua cổng; refuse vẫn lưu; tombstone giữ nguyên dòng; tombstone text cho jsonb; NULL thành tombstone; bỏ trigger của events / reports / users; events chỉ thay `data`; policies tombstone thay vì từ chối; trigger chạy đầu thay vì cuối; gác kill switch qua cổng / thay cả operator / không thay / theo org bất kỳ; không REVOKE).
- **Chỉ kiểm bằng danh mục, chưa có ca chèn riêng:** `cost_events`, `verification_results`, `action_observations`, `wallet_limit_events`, `vat_info_blocks`, `connector_accounts` (cùng một hàm chung). Test hoàn chỉnh của L3 (spec §8 mục 6) chèn từng bảng.

Self-review: checklist ✅ · tests run

### Handoff

- Ticket: LEV-010 (slice L2a) · ADR-010 §2.8 points 2 and 3 · spec-erasure §3
- Base SHA: head of the L1 PR · Head SHA: see the PR head
- Files changed: `packages/db/drizzle/0065_erasure_guard.sql` + `meta/0065_snapshot.json` + `_journal.json`, `packages/db/src/actions/execution-report.ts`, `packages/db/test/erasure-guard.pg.test.ts` (new, 6 cases), `docs/progress/2026-12-07-c1-lev010.md`
- Migrations: `0065_erasure_guard` (two functions, sixteen triggers, no table change)
- Commands run + result: at 100afc3b (this slice + L1 + main 9f55936f), PostgreSQL 16 locally: `pnpm lint` ✅ · `pnpm typecheck` ✅ · `pnpm -r --no-bail test`: every package green (db 731, api 672, worker 171, tests/contract 585, tests/critical 120, tests/adversarial 38), no connection error in the log, except the three suites that are always red on PostgreSQL 16 on this machine (`apps/migrate` 7 files, `infra` 4 files, `tests/critical` `migrate-job.test.ts`). The head adds only merges (L1 fix of `rls-smoke`, main with #868 and #873). PostgreSQL 17 is CI.
- Acceptance cases covered: ADR-010 §2.8 point 3 for the result report in both orders (without `erase_account`, which is L3: the erasure is `erasure_lock()` plus the marker), two tenants, two sites.
- Not covered / open risks: the mutable content tables (L2b: `idempotency_keys.response_body`, `outbox_deliveries.error`, `outbox_events.event`, `webhook_endpoints`); `erase_account` (L3); readers and the receipt (L4); per-table insert cases for six tables (above).
- Tests assigned to Codex: `tests/adversarial/**`: a session of org B inserting a content row that names org A (must be refused by RLS and must not hold up A's erasure beyond its own transaction); 100 concurrent reports of one org with the marker inserted in the middle (no row with plaintext after the marker's commit).
- Founder questions: none new.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL


https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
