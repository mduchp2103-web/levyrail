[C1] **CHỜ REVIEW (core, C4).** LEV-021 lát 1: ghi lại "báo xong nhưng kiểm lại không thấy" (migration 0073). __BASE__

## Cho Đức

Khi agent (hoặc bộ thực thi của Levyrail) nói "đã làm xong" mà lần đọc lại độc lập **không thấy** kết quả, hệ thống giờ ghi lại đúng một dòng cho hành động đó và xếp một thông báo webhook cho khách.

- Mỗi hành động chỉ có **một** dòng và **một** thông báo, dù kiểm lại bao nhiêu lần.
- Dòng này là **lịch sử**: lần kiểm sau có qua thì dòng vẫn còn (sự thật là lúc đó nguồn đã mâu thuẫn với lời báo).
- Chỉ lưu mã và tên phép kiểm, không lưu nội dung, nên việc xoá tài khoản (LEV-010) không phải động tới.
- Tổ chức đã xoá nội dung không nhận dòng mới.
- Đây mới là tầng dữ liệu. Worker gọi hàm này và biên nhận hiện trường mới là lát 2 (C3); Telegram/Slack/e-mail đi cùng tính năng 2.

## Cho C4

Giao diện đúng như đã đăng (#278 7495877346) và hai điểm của bạn ở 7496136942.

- **Bảng `verification_mismatches`** (drizzle sinh): `action_id` unique, `claimed_by` ∈ `report|dispatch`, `failed_checks text[]` (≥ 1), `verification_event_seq`, `recorded_at`. RLS bật, một policy `FOR SELECT` theo `app_org_visible`; `levyrail_app` chỉ có `SELECT`. Trigger: `*_same_org` (action cùng org), `*_state` (đóng dấu `recorded_at`; từ chối khi action không `SUCCEEDED` + `FAILED`, kể cả với chủ bảng), chỉ-thêm (UPDATE/DELETE/TRUNCATE).
- **`record_verification_mismatch(p_action, p_failed_checks, p_event_seq) → text`**, SECURITY DEFINER, `search_path` ghim, chỉ `levyrail_app` EXECUTE. Thứ tự:
  1. org lấy từ `app.org_id`; action không thuộc **đúng** org đó → `not_a_mismatch` (điểm 1 của bạn: B gọi với action của A không ghi gì và nhận cùng câu trả lời như "không phải mismatch"). Khoá dòng action `FOR UPDATE`.
  2. org đã có `org_content_erasures` → `not_a_mismatch`.
  3. không `SUCCEEDED` + `FAILED` → `not_a_mismatch`.
  4. `claimed_by` suy từ event execution → `SUCCEEDED` mới nhất: delegated + nguồn `report` → `report`; managed + nguồn `dispatch` → `dispatch`; mọi nguồn khác (`reconcile`, `operator` "confirmed_executed", …) → `not_a_mismatch`, vì không ai "nói xong" cả.
  5. `p_event_seq` phải là event verification **mới nhất** của action (và là `FAILED`), không thì RAISE.
  6. `p_failed_checks` phải **đúng bằng** tập check có `result = 'fail'` trong các dòng `verification_results` mà event đó trích (`data.results`), không thì RAISE (điểm 2 của bạn). Hàng lưu tập do DB tính, đã sắp xếp.
  7. `INSERT … ON CONFLICT (action_id) DO NOTHING` → `already_recorded` hoặc `recorded`.
- **TS** `packages/db/src/verify/mismatch.ts`: `recordVerificationMismatch` kiểm `receiptUrl` (https, hoặc `http://localhost`; không user, query, fragment — kiểm cả chuỗi thô vì `https://h/x?` phân tích ra query rỗng), gọi hàm SQL, và chỉ khi `recorded` mới `enqueueEvent` (`mismatch:<action id>`, `action.verification_mismatch`, body đúng 5 trường) trong cùng tx. `listVerificationMismatches` (mới nhất trước, `since` tính cả mốc, `limit` 1..200, kèm trạng thái verification **hiện tại**), `readVerificationMismatch`.

**File đã merge bị đổi (xin bạn xem):**
1. `packages/db/test/erase-account.pg.test.ts`: `KEPT` thêm `verification_mismatches` (spec f8 §3 yêu cầu: "it is in the kept class of the completeness test"). Không đổi khẳng định nào.
2. `infra/checks/rls-smoke.ts`: `APPEND_ONLY_REVIEWED` thêm bảng (danh sách này phải thêm bằng review mỗi khi có bảng chỉ-thêm mới).
3. `packages/db/test/delegated-fixtures.ts`: `startDelegated` nhận thêm tuỳ chọn `plan` (không truyền thì y như cũ).

**Test mới** `packages/db/test/verification-mismatch.pg.test.ts`, 12 ca, hai tenant, đỏ trước (hàm và bảng chưa có): spec §6 test 1, 2, 3, 4, 5, 7, 8 và nửa DB của 6 và 9.

**Đột biến trên 0073: 17, đỏ 16.** Cái còn xanh là tương đương: `ON CONFLICT (action_id)` → `ON CONFLICT` (bảng chỉ có hai ràng buộc unique: khoá chính ngẫu nhiên và `action_id`).

**Chưa làm:** `recordVerification` chưa gọi hàm này (lát 2, cùng với trường biên nhận của C3). Bộ đếm theo client cho báo cáo tháng (f3) đọc từ `listVerificationMismatches`.

Self-review: checklist ✅ · tests run

### Handoff

- Ticket: LEV-021 slice 1 (docs/debut/f8-verification-mismatch-spec.md §3–§7)
- Base SHA: __BASESHA__ · Head SHA: see the PR head
- Files changed: `packages/db/drizzle/0073_verification_mismatches.sql` + `meta/0073_snapshot.json` + `_journal.json`, `packages/db/src/schema.ts`, `packages/db/src/verify/{mismatch,index}.ts`, `packages/db/test/verification-mismatch.pg.test.ts` (new, 12 cases), `packages/db/test/{erase-account.pg.test,delegated-fixtures}.ts`, `infra/checks/rls-smoke.ts`
- Migrations: `0073_verification_mismatches` (one table, one guard trigger function, one function)
- Commands run + result: at 174a5a8a, PostgreSQL 16 locally: `pnpm lint` ✅ · `pnpm typecheck` ✅ · `pnpm -r --no-bail test`: every package green (db 784, api 685, worker 174) except the three suites that are always red on PostgreSQL 16 on this machine (`apps/migrate` 7 files, `infra` 4 files incl. `rls-smoke.pg.test.ts`, `tests/critical` `migrate-job.test.ts`), so the `APPEND_ONLY_REVIEWED` line is checked by CI only. One case of the new test file was tightened after that run (three planned checks instead of two) and re-run alone with the mutation run.
- Acceptance cases covered: f8 §6 tests 1, 2, 3, 4, 5, 7, 8; the database half of 6 and 9; two tenants throughout.
- Not covered / open risks: the worker call and the receipt field (slice 2); chat and e-mail delivery (feature 2).
- Tests assigned to Codex: `tests/adversarial/**`: a tenant never records or reads a mismatch of another tenant's action; a forged `failed_checks` list is refused.
- Founder questions: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw36d7skx4u9UXkZs6b
