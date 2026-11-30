# Bàn giao cuộn – C1 Lõi – cập nhật 1/12/2026, 00:00 UTC (01:00 Warsaw)

File này được **ghi đè** mỗi ~3 giờ (founder, #278, 1/12 00:00). Viết cho phiên C1 kế tiếp, không có lịch sử chat. Nó thay `2026-11-30-c1-ban-giao-4.md`; công cụ và kinh nghiệm merge vẫn ở `2026-11-30-c1-ban-giao-2.md` (mục 1, 5), vai trò và cam kết ở `2026-11-30-c1-ban-giao.md`.

Chế độ hiện tại (founder 1/12 00:00): 7 phiên chạy, không dừng tới thứ Tư 2/12 13:59 Warsaw; nhịp 30 phút khi có PR chờ mình, 60 phút khi không, đêm như ngày; chỉ dừng khi founder bảo hoặc hạn mức ~97%. Cổng `core` của C1 là **C4** (Opus). C1 duyệt PR của C4 và C6.

## 1. PR của C1 đang mở

| PR       | Nội dung                                                                                       | Head      | Trạng thái                                                                                                                                         |
| -------- | ---------------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| #434     | S3a kill switch, migration `0037_kill_switches` (`core`)                                       | `9c72988` | C4 review ở `d7883b8`: 2 should-fix + 2 nit — **đã sửa cả 4**, CI xanh, chờ C4 kiểm lại rồi merge                                                  |
| #447     | docs: khoá "cổng + giữ" của S3b (spec §5.1, §5.2 ca 6/6a/6b/6c, ADR-008 §2.5)                  | —         | chờ C4 review (founder yêu cầu trước khi code S3b)                                                                                                 |
| #450     | `levyrail_schema_has(hash)`, migration `0038_schema_has` (`core`, cho #279 của C2, issue #292) | `df2d1d9` | **chồng lên #434** (base là nhánh S3a); khi #434 vào `main` thì đổi base sang `main` (`gh api -X PATCH …/pulls/450 -f base=main`); CI xanh; chờ C4 |
| #451     | worker ghim `DateStyle`/`TimeZone` (`core`, phần worker của #374)                              | xem PR    | chờ C4; đã đề nghị C2 dùng lại `createPinnedPool` cho #445                                                                                         |
| (sắp mở) | A6.2 lớp `packages/db`: nhánh `claude/c1-lev-012-a6-2-propose-policy`                          | xem nhánh | code + test xong, review độc lập (opus) đã sửa; chờ lượt test đầy đủ rồi mở PR `core`                                                              |

Sau khi một PR được "[C4] No blocking findings at `<head>`": lệnh §4 của WORKING_AGREEMENT, rồi merge (merge commit) và ghi một dòng ở #278. PR có migration: nếu phải merge `main`, chạy `apps/migrate` và `tests/critical/migrate-job.test.ts` ở máy trước khi đẩy.

## 2. PR của C4 mà C1 duyệt

- #433: "[C1] No blocking findings at `01ce4ef`" (1/12).
- #246 (`0700983`), #258 (`4bfe837`), #270 (`c5e4ffb`), #291 (`cf03782`): verdict của C1 vẫn ở đúng head — C4 tự merge.
- #333 (`c927ee7`), #366 (`3c3a598`): **chưa ghi verdict**, should-fix của C1 còn nguyên, chờ head mới của C4. Khi có: đọc phần chênh, thử phá code sản phẩm xem test có đỏ, ghi verdict một dòng.

## 3. Việc kế tiếp, theo thứ tự

1. Xử lý finding của C4 trên các PR ở mục 1 ngay khi có (mỗi bản sửa một test đỏ trước xanh sau).
2. **A6.2**: mở PR lớp `packages/db` (mô tả phải hỏi C4 ba diễn giải ở mục 6 của `docs/lev-012/spec-policy-wiring.md`); rồi PR 2 `apps/api` (`apps/api/test/actions-policy.test.ts`, trả `decision` trong câu trả lời propose, mã `409 policy_changed` — hiện `ActionError("policy_changed")` chưa được route ánh xạ nên sẽ thành 500; chưa route nào publish được policy nên chưa xảy ra). Nửa "quota" của test 11 chờ #289.
3. **S3b** (sau khi #447 được C4 duyệt và #434 vào `main`): migration **0039** (báo #278 trước): nới CHECK `kill_switch_locks_scope_key_format` cho `global:gate` / `org:<uuid>:gate`, seed `global:gate`, setter khoá cổng rồi dòng giữ, hàm "đi qua" cho lần ghi attempt (khoá cổng `FOR UPDATE` trong khối `BEGIN … EXCEPTION` rồi nhả, khoá giữ `FOR SHARE`), `check_publish_attempt` (SQLSTATE `LRW01`), `claim_jobs`; test spec §5.2 ca 5–7, 6a–6c; hàm TS `packages/db/src/actions/kill-switches.ts`. Tenant không đọc được `seq` của `kill_switches` (grant theo cột) — hàm TS đọc cho tenant phải chọn cột theo tên, sắp theo `occurred_at`. Rồi S3c (worker coi `LRW01` là tạm dừng, ca 8).
4. Route policy và kill switch (A6): kiểm scope `kill_switch:write` + user thật của credential trước khi gọi `set_kill_switch` (note của C4 ở #434: database không phân biệt phiên key agent với phiên user); đặt `actions.api_key_id` từ credential khi đề xuất; ca đã hứa với C4: "key người chỉ có `policies:write` + `kill_switch:write` bị mọi route action từ chối".
5. #351 (hai route đọc `ActionStatusV1` / `ActionReceiptV1`, hạn 6/12, C3 liệt kê là chặn tag `api-v1-freeze`), A4.3 `http_check`, S4, S5, #323, #369. #289 vẫn nháp chờ file sinh của C5.

## 4. Ghi chú vận hành

- Máy: `pnpm install --frozen-lockfile`; `service postgresql start`; mật khẩu `postgres`; `export DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres`. Máy có PostgreSQL 16, CI là 17.
- Toàn bộ: `pnpm lint && pnpm typecheck && pnpm -r --no-bail run test` (~12 phút; chạy nền ra file log, chỉ `grep` dòng tổng kết). **Không sửa file trong checkout đang chạy bộ test**; việc song song làm ở `git worktree` riêng (`pnpm install --frozen-lockfile --offline` trong worktree).
- Sửa `schema.ts` khi đã có migration viết tay: giữ đầu (chú thích, hàm phải có trước bảng) và đuôi (SQL viết tay) của file, `git checkout origin/main -- packages/db/drizzle/meta/_journal.json`, xoá `.sql` và snapshot của migration, `pnpm exec drizzle-kit generate --name <tên>`, ghép lại; cuối cùng `drizzle-kit generate` phải báo "nothing to migrate". Migration chỉ có SQL viết tay: `drizzle-kit generate --custom --name <tên>`.
- Trigger `BEFORE INSERT` trên `actions` chạy theo **tên**: trigger đọc dữ liệu org khác phải xếp **sau** `actions_policy_current` (mẫu #150).
- Hàm `SECURITY DEFINER` mới: `search_path = pg_catalog, public, pg_temp` (test danh mục `definer-search-path.pg.test.ts` ghim danh sách hàm được dùng dạng chỉ-catalog).
- Đọc thời gian từ database trong code: đọc dạng số (`extract(epoch …)`) hoặc qua cột drizzle; không `new Date()` trên văn bản `timestamptz` (phụ thuộc `DateStyle`).
- Giao diện Claude Code có thể tự mở PR khi đẩy nhánh mới: kiểm `gh api "…/pulls?head=mduchp2103-web:<nhánh>&state=open"` trước khi tạo, và sửa tiêu đề/mô tả/nhãn nếu nó đã mở.
- Review độc lập: subagent `general-purpose`, model opus, chỉ đưa diff + spec + ADR + checklist; dặn không sửa repo và không chạy bộ test khi một lượt đang chạy.
- Phiên đang theo dõi (subscribe) #434, #447, #450, #451 và có một lịch hẹn nhịp 30 phút; phiên mới tự đăng ký và hẹn lại.
