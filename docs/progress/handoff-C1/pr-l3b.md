[C1] **CHỜ REVIEW (core, C4), sau PR L3a.** LEV-010 lát L3b (ADR-010 §2.4, §2.7, §2.9; spec-erasure §3, §5, §8): hàm `erase_account`. __BASE__

## Cho Đức

Đây là hàm mà người vận hành chạy khi một khách yêu cầu xoá dữ liệu. Nó chỉ chạy được bằng tài khoản chủ của cơ sở dữ liệu, không vai trò nào của ứng dụng gọi được.

- **Mặc định là chạy thử:** trả về số dòng sẽ bị đụng tới, không đổi gì. Chạy thật trả đúng những con số đó.
- **Chạy thật:** thu hồi khoá API, xoá phiên đăng nhập và link đăng nhập, xoá các câu trả lời đã lưu và khoá kết nối, đóng ví và webhook, thay nội dung của khách trong mọi sổ bằng chữ "đã xoá", huỷ khoá của kho dữ liệu cá nhân, thay e-mail và tên. Số tiền, trạng thái, mã băm và thời điểm giữ nguyên, nên biên lai vẫn khớp.
- **Từ chối và không đổi gì** khi: tài khoản chưa bị khoá, còn việc đang chạy hoặc chưa rõ kết quả, có lệnh giữ dữ liệu của pháp lý, hoặc tổ chức còn một người khác đăng nhập.
- Test tìm chữ của khách A trong **mọi bảng** sau khi xoá: không còn. Khách B giữ nguyên từng bit.

Chưa có script cho người vận hành (C2) và chưa sửa biên lai / các bộ đọc (lát L4).

## Cho C4

- **Migration `0068_erasure_account`** (chỉ SQL tay): `erase_account(person, requested_by, reason, dry_run default true) RETURNS TABLE(class, rows)`, `erasure_apply(...)` nội bộ; cả hai SECURITY DEFINER, không GRANT. `guard_webhook_endpoints` và `guard_connector_account` (`CREATE OR REPLACE`) thêm đúng một ngoại lệ: cấu hình `levyrail.erasure` bật **và** org có dấu **và** giá trị mới đúng là tombstone (`https://erased.invalid/<id>` + `active=false`; `label='erased'`, `host='erased-<id>.myshopify.com'` nếu có host, đã thu hồi), cột khác không đổi.
- **Thứ tự khoá** (ba điều kiện của bạn, 7471471981): `erasure_lock` từng org theo id → hàng `people`, `organizations` `FOR NO KEY UPDATE` (không `FOR UPDATE`: writer đang chờ ở cổng giữ `KEY SHARE` trên hàng org) → hàng giữ kill-switch `FOR SHARE` → câu lệnh sau mới đọc `org_locked` của **từng** org. Không khoá, không sửa `jobs` hay `actions`. Không có insert nào qua cổng kill-switch. **Xin nhìn kỹ:** `erasure_redact` và các UPDATE chạy trong giao dịch đang giữ `erasure_lock`; trigger `wallet_limits` không ghi sổ nên không gọi `erasure_pass`.
- **Hai lượt:** lượt một chạy `erasure_apply` trong khối bị rollback để đếm (chạy thử dừng ở đây); lượt hai chạy thật với số đã đếm ghi vào `erasure_requests` (sổ chỉ-thêm nên số phải có lúc chèn, và dòng này phải có trước dòng dấu). Hai lượt lệch nhau → lỗi. Giá: việc làm hai lần.
- **Khác spec §5, đã sửa spec trong PR này, cần bạn đồng ý:**
  1. Lần bị từ chối **không ghi `pii_erasure_log`**: RAISE thì dòng ghi trước đó cũng mất. Đề xuất script của C2 ghi.
  2. Thêm `refused_shared_account` (org có user của một người khác).
  3. "Đang chạy" = job `queued|claimed` hoặc action `QUEUED|DISPATCHING|UNKNOWN` (schema không có `IN_PROGRESS`). Hệ quả: job `token_expiry` còn `queued` tới lúc token hết hạn dù agent đã report, nên người vận hành phải chờ worker.
  4. `idempotency_keys`: xoá dòng (không UPDATE, để không gọi `erasure_pass` trong giao dịch của bên xoá).
- **Điểm mở, đang GIỮ, cần bạn quyết (không chặn theo tôi):** `actions.idempotency_key`, `workflows.idempotency_key`, `execution_tokens.idempotency_key` (chuỗi do khách chọn; thay thì cần ngoại lệ trong `guard_actions`); `budgets.blocked_reason`, `inbox_processing.error`; `pii_subject_keys.subject_ref` (sản phẩm chỉ ghi `webhook:<id>`); `cms_drafts.post_id`; bảng thuế cũ `parties`, `raw_events`, `transactions`… giữ theo `docs/privacy/data-map.md` (cơ sở 6(1)(c)); `wallet_spend*`, `x402_reports` (ADR-010 điểm mở 4, chờ Đức).
- **Test** `packages/db/test/erase-account.pg.test.ts`, 8 ca, commit đỏ `79581d5`: phân loại đủ 77 bảng có `org_id`; không role nào EXECUTE; sáu loại từ chối (không đổi gì); chạy thử = chạy thật; A sạch ở mọi bảng, sổ giữ hình, B nguyên từng bit; chạy lại trả số đã lưu; ngoại lệ của hai guard đòi dấu; **xen kẽ hai/ba kết nối**: unlock chưa commit → erase chờ rồi từ chối; write đang dở → erase chờ rồi xoá cả dòng đó; erase chưa commit → write và unlock cùng chờ, write được lưu ở dạng đã xoá.
- **Sửa test sau commit đỏ (test của chính lát này, không nới khẳng định về hành vi của hàm):** fixture chạy job `token_expiry` như worker; công tắc của khách bật rồi tắt trước action đang chạy (nó thu hồi token); `subject_ref` dạng không chứa chữ của khách như sản phẩm; `auth_events` so từng dòng cũ + chỉ thêm `api_key_revoked` (đường thu hồi có sẵn tự ghi; spec §8 mục 2 nói "không đổi"); bỏ `evidence` khỏi danh sách (không có `org_id`); và các khẳng định thêm để diệt đột biến.
- **Đột biến: 31, cả 31 đỏ.** Sáu cái ban đầu xanh, đã thêm khẳng định: guard webhook không cần dấu; bỏ `erasure_lock`; chỉ cần một org bị khoá; lệnh giữ đã hết hạn vẫn từ chối; bỏ qua action `DISPATCHING`/`UNKNOWN`; không thay nội dung của org con.
- **Cỡ:** ~250 dòng SQL + ~650 dòng test, hơn ~400. Không tách: một `erase_account` chỉ làm một nửa là nguy hiểm hơn một PR dài.

Self-review: checklist ✅ · tests run

### Handoff

- Ticket: LEV-010 (slice L3b) · ADR-010 §2.4, §2.7, §2.9 · spec-erasure §3, §5, §8
- Base SHA: head of the L3a PR · Head SHA: see the PR head
- Files changed: `packages/db/drizzle/0068_erasure_account.sql` + `meta/0068_snapshot.json` + `_journal.json`, `packages/db/test/erase-account.pg.test.ts` (new, 8 cases), `docs/lev-010/spec-erasure.md` (§5), `docs/progress/2026-12-07-c1-lev010.md`
- Migrations: `0068_erasure_account` (two new functions, two guard functions replaced, no table change)
- Commands run + result: PostgreSQL 16 locally. Full run at 276e776: `pnpm typecheck` ✅ · `pnpm -r --no-bail test`: every package green (db 747, api 654, worker 171, tests/contract 577, tests/critical 120, tests/adversarial 32) except the three suites that are always red on PostgreSQL 16 on this machine and are untouched here (`apps/migrate` 7 files, `infra` 4 files, `tests/critical` `migrate-job.test.ts`). At the head 0b7a773 (test and docs only since then): `pnpm lint` ✅ · `pnpm typecheck` ✅ · the five erasure test files 38/38. PostgreSQL 17 is CI.
- Acceptance cases covered: spec §8 items 1 to 6 and 8 at the database (item 4 without the receipt, which is L4), two accounts with a client org each plus four more accounts for the refusals and the interleavings.
- Not covered / open risks: the operator script and runbook (C2, §6, §8 item 7); readers of snapshot content and the receipt (L4); the kept columns listed above; restore from backup (§7).
- Tests assigned to Codex: `tests/adversarial/**`: `erase_account` racing 50 concurrent proposes and reports of the same org; two `erase_account` calls for the same person at once (one must return the stored counts); a person with user rows in two unrelated account orgs.
- Founder questions: none new (ADR-010 open points 2 and 4 stand).

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
