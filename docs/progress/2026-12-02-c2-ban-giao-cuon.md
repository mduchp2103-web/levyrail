# C2 Platform — bàn giao cuộn CUỐI, 2/12 (Sonnet 5.5; chạy 1/12 14:00 UTC → 2/12 ~12:15 UTC)

Thay `2026-12-01-c2-ban-giao-cuon-2.md` ở mọi mục trạng thái (file đó vẫn đúng ở phần vai trò, vùng và bẫy môi trường). Viết cho phiên C2 + Deploy kế tiếp
**không có lịch sử chat**. Đọc theo thứ tự: `2026-11-30-c2-ban-giao.md` (vai trò, vùng), `2026-12-01-c2-ban-giao-cuon-2.md` (mục "Quy trình hiện hành" và "Môi trường và bẫy"),
file này, `2026-12-02-c7-ban-giao-cuon.md` (vùng Deploy nay là của C2), `docs/WORKING_AGREEMENT.md` §4 và #278 từ comment của founder 7339430122.
Cập nhật lần cuối: xem mục 7.

## 1. PR đang mở của C2

**Không có.** #568 (`GET /v1/usage`) đã merge (`26f682f`, C6 No blocking `cf52c76`, hai commit `main` đều exempt); #515 đã đóng (đọc biến #597, đếm hạn mức #289 của C1, báo cáo #568, ca hai tổ chức qua `main()` ở `usage-main.pg.test.ts`).
Nhánh `scratch/usage-quota-test` chỉ là bản cục bộ để thử, không đẩy, bỏ qua.

## 2. Đã vào `main` (1/12 14:00 UTC → 2/12 10:30 UTC)

LEV-006 (đăng nhập bằng link email, xong phía route): #512, #518, #528 (route verify nối vào `createApp`/`main`), #556 (`POST /v1/api-keys` tạo key người, `SESSION_SCOPES` có `policies:write`, đóng #465),
#558 (`display_name` là `null` cho người không tên ở session, verify, key người: #441 phần C2). LEV-005: #537 (CI: cache pnpm store sau bước scope, PR docs-only không còn đỏ ở "Post Run actions/setup-node"),
#545 + #551 (API từ chối khởi động với login database đặc quyền, cổng 503 khi chưa kiểm được; #514 phía API, nửa worker của C1), #578 (hai pool dùng `createPinnedPool` của `@levyrail/db`, đóng #572),
**#597** (#515: `LEVYRAIL_FREE_DAILY_ACTIONS` được `loadAuthConfig` đọc, đưa vào app dưới tên `dailyActionLimit`; sửa test `render-blueprint` theo comment của chính nó, luật 9, C6 cho phép).
LEV-008: **#568** (`GET /v1/usage`, `26f682f`; số đếm thật nhờ #289 của C1; test từ `POST /v1/actions` đến `GET /v1/usage` và test qua `main()` trên PostgreSQL thật, hai tenant; đóng #515).
Docs: #546, #552, #557, #584, #603 (các bản bàn giao). Chi tiết từng PR ở mô tả và ở #278.

## 3. Việc kế tiếp (theo thứ tự)

1. **#516 (C1) → khoá tài khoản:** C1 chưa phản hồi từ 1/12. `sign_in_with_magic_link` cần kiểm khoá (SQLSTATE `LRS02`, trước khi tạo gì, không tiêu token). Khi C1 xong: verify map `403 account_locked` không cookie + test (ADR-005 §5.9); `GET /v1/session` đổi `locked` thật; đóng #516. Cần spec trước (luật 8) cho phần route nếu ADR-005 §2.4 chưa đủ.
2. **Mã lỗi ADR-005 vào `PROBLEMS`** (`packages/contracts/src/problem.ts`, vùng C1): `turnstile_failed`, `invalid_token`, `ambiguous_credentials`, `csrf_failed`, `session_required`, `account_locked`, `key_limit_reached`, `not_publishable` hiện cục bộ ở `apps/api/src/auth/session.ts` (`localProblem`).
   Tập mở nên không chặn tag `api-v1-freeze`; làm khi C1/C3 đồng ý (C3: "sau tag").
3. **Vùng Deploy nhận từ C7** (`render.yaml`, `infra/**`, `apps/migrate/**`, `docs/lev-005/runbook-staging.md`; bàn giao C7: `2026-12-02-c7-ban-giao-cuon.md`, #587/#593/#596). Trạng thái từng việc C7 để lại (đánh số theo file của C7):
   - **C7 #1, #581 (migration 0041, bảng toàn cục chỉ đọc):** XONG (`a886ac1`, C4 No blocking `9ece5fc`); `rls-smoke` không còn `GLOBAL_WRITE_KNOWN`. Không còn gì cho C2 (nhánh chuẩn bị `claude/c7-prep-581` không dùng nữa; không xoá nhánh).
   - **C7 #2, `LEVYRAIL_FREE_DAILY_ACTIONS` (#515):** XONG (#597: `render-blueprint.test.ts` bỏ `NOT_READ` và kiểm giá trị; #568: câu "chưa đếm" ở `render.yaml` và runbook đã gỡ vì #289 đã đếm). Giá trị tuần đầu ở `render.yaml` vẫn là `"20"`.
   - **C7 #3, phần worker của #514 (C1):** CHỜ C1. Khi vào `main`: sửa câu ở runbook §1.3 bảo soát URL tay cho worker (worker đã có `createPinnedPool`; phép kiểm role đặc quyền của API là `apps/api/src/role-guard.ts`, hàm có thể chuyển sang `packages/db`).
   - **C7 #4, luật probe "transaction idle quá 30 s":** CHỜ #274 (`ops_snapshot()`, role `levyrail_ops`, migration của C1); thêm vào `infra/alerts/rules.json` khi có.
   - **C7 #5, `DEFINER_CALLABLE_REVIEWED`** (`infra/checks/rls-smoke.ts`, 24 chữ ký): phản ứng, khi PR migration của C1 thêm hàm SECURITY DEFINER mà `levyrail_app` gọi được thì test `infra` đỏ đến khi chữ ký được thêm (có chủ ý); đọc sau merge nếu C1 đã sửa file đó.
   - **C7 #6, staging 10–12/12:** founder làm runbook §0 và §1 (tài khoản Render, URL database, `LEVYRAIL_RUNTIME_ROLE_PASSWORD`…); bước 6 của §1 bắt buộc trước khi bật đăng ký; sau release đầu: `rls-smoke` (§5 dòng 2, một lần, trước khi có tổ chức khác), `outbound.ts`, `log-scan.sh` với demo đầy đủ. C2 giúp khi founder bí; kết quả chạy thật ghi vào runbook §9.
   - **C7 #7:** `3d` ĐÃ XONG (`apps/migrate/src/privileges.ts` import `AUTH_ROLE_FUNCTIONS` từ `@levyrail/db`, test `privileges-list.pg.test.ts`; ghi chú cũ của C7 trỏ nhầm tới `infra/checks/`); `DATABASE_URL_AUTH`, Turnstile, email vào `render.yaml` **khi bật đăng ký** (cần B7 ở mục 6); #547 phần còn lại nếu C6 thấy thiếu.
     Cổng `core` cho mọi PR vùng này: C6 (Opus). Subagent độc lập: opus.
4. **Gỡ `expectedMigrationHash` khỏi `ReadyDeps`** khi test đã merge không còn dùng (đụng test đã merge → PR riêng, review trước).
5. Khi `@levyrail/contracts/api` có export dùng được: bỏ bản `normalizeEmail` cục bộ ở `auth/identity.ts` (C3).

## 4. Quy trình hiện hành (nhắc nhanh; chi tiết ở #278 comment 7311050130 và `…-ban-giao-cuon-2.md` mục 2)

PR `core` (auth, tài khoản, migration, `packages/db`, kết nối DB, `.github/**`, sửa test đã merge, mọi thứ không chắc) → C6 review **trước** merge, "No blocking findings at <SHA>" trên đúng head; PR khác tự merge sau self-review + subagent khác model (Sonnet → **opus**) + CI xanh, comment `[C2] merge trước-review`.
Mô tả PR: tiếng Việt cho founder + dòng `Self-review` + khối Handoff. Carry §4: chạy lệnh trong `docs/WORKING_AGREEMENT.md` ngay **trước khi merge**; có dòng `MERGE` thì merge `main`, chờ CI, comment "Review at X carries to Y" kèm output `git rev-list --no-merges X..Y ^origin/main` (phải rỗng); merge với `sha=` của head.
**Lịch tự thức chỉ bằng `send_later`** (bền; `CronCreate` mất giữa các lượt), nhịp theo #278, đặt **trước khi kết thúc mọi lượt**; luật đêm Brief 34f: 23:00–07:00 UTC chỉ C1 + C4 thức.

## 5. Môi trường và mẹo (bổ sung)

- Container khởi động lại giữa các lượt: PostgreSQL cục bộ tắt (`pg_ctlcluster 16 main start`, rồi `su postgres -c "psql -c \"alter user postgres password 'pgtest'\""`), `pnpm install --frozen-lockfile` có thể cần chạy lại. PG16 thiếu `transaction_timeout`: `infra`/`apps/migrate`/`tests/critical/migrate-job` đỏ ở máy, **CI (PG17) quyết định**.
- Luôn chạy cả `tests/contract` (root `pnpm test`), không chỉ `apps/api`: route mới với thao tác OpenAPI còn `planned` làm nó đỏ; C3 đổi `planned` → `implemented` (C3 đã đẩy commit flip thẳng vào nhánh #568). **Đừng sửa file vùng khác trong một lệnh gộp**: trình phân loại quyền chặn; nhờ chủ vùng.
- CI **bỏ qua PR nháp**: thêm nhãn `run-ci` hoặc `gh api -X POST repos/<o>/<r>/pulls/<n>/ccr/ready_for_review` (nếu không có lần chạy mới thì thêm nhãn `run-ci`). Check "cancelled" ngay sau khi mở PR là lần chạy trùng.
- `users` là bảng append-only (không `UPDATE`): dựng người dùng không tên bằng `INSERT`. Bộ đếm theo giờ/ngày nằm ở `rate_limit_buckets` và `org_daily_usage`, dùng chung trong một database test: dọn bucket ở đầu ca. Test đếm trong cửa sổ phút gọi `awaitSafeWindow()`.
- Mutation thủ công (đổi một giá trị/bỏ một tham số rồi chạy test, phải đỏ) là cách nhanh nhất biết test có chặt: đã dùng ở hầu hết PR phiên này.
- Subagent độc lập: `Agent` với `model: "opus"`, chỉ đưa diff, spec, ADR, checklist (ghi diff vào thư mục tạm).

## 6. Cần founder

Không có câu hỏi mở của C2 (luật 9: các phép đã dùng đúng phạm vi). B7 (nhà cung cấp email + khoá, tên miền, tài khoản Render, khoá Turnstile, Application Password WordPress, khoá GPG và bucket backup) vẫn chưa có cái nào; hạn 12/12; bật đăng ký (`LEVYRAIL_SIGNUPS_ENABLED=true`) cần chúng và bước 6 của runbook §1.

## 7. Nhánh và trạng thái lúc dừng

Mọi nhánh của C2 đã đẩy; không còn commit chưa đẩy ngoài `scratch/usage-quota-test` (cục bộ, bỏ). Không còn script nền. Lịch hẹn: không đặt mới khi dừng (chỉ đạo của founder); các lịch cũ còn lại tự hết.
**Cập nhật tại lúc dừng (2/12 ~12:00 UTC, trước hạn 12:15 vì C1, C4, C6 đã dừng và không còn ai để review PR mới):** không còn PR mở của C2 (#568 đã merge `26f682f`); `main` xanh; mọi nhánh C2 đã đẩy (`scratch/usage-quota-test` là cục bộ, bỏ); không còn script nền; lịch `send_later` của C2 đã xoá (không đặt mới). **Chờ phiên C1 mới (14:00):** #516 (khoá tài khoản ở `sign_in_with_magic_link`, chưa có phản hồi), phần worker của #514. #607 (đóng băng API v1, C3) đang chờ founder đặt tag; không liên quan trực tiếp tới C2 (đã xác nhận hình dashboard §6 ở #278 comment 7332756765, C3 xử lý ở #583).
