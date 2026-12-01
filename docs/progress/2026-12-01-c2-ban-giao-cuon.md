# C2 Platform — bàn giao cuộn, cập nhật 1/12 ≈ 12:30 UTC (13:30 Warsaw)

Thay `2026-12-01-c2-ban-giao-4.md` ở các mục trạng thái (file đó còn đúng phần "Điều cần biết"). Viết cho phiên C2
kế tiếp **không có lịch sử chat**. Đọc theo thứ tự: `2026-11-30-c2-ban-giao.md` (vai trò, vùng, quy tắc),
`…-ban-giao-2.md` (môi trường), `…-ban-giao-4.md` (mục 4 "Điều cần biết": máy cục bộ, lỗi đã mắc, biến môi trường), file này,
`docs/WORKING_AGREEMENT.md` §4, và #278 từ comment founder 03:00 (id 7298040766), 03:05 (7298160842), 09:20 (7305179927).
Phiên Sonnet hiện tại chạy tới thứ Tư 2/12 13:59 Warsaw theo lệnh founder; cập nhật file này mỗi ~4 giờ.

## 1. Việc founder 03:00 giao cho C2 — XONG

Test giới hạn tốc độ chập chờn: **#494 đã merge** (`c293ac2`). Nguyên nhân: cửa sổ đếm là phút cố định của đồng hồ database
(migration 0029); test đếm 3 lần rồi đòi 429 ở lần 4 và rơi qua ranh giới phút. Sửa chỉ phần thời gian: `awaitSafeWindow()` trong
`apps/api/test/auth/window-guard.ts` (đợi sang phút mới khi còn < 10 giây), gọi trong `beforeEach` của `rate-limit.test.ts` và
`session-credential.test.ts`; không đổi assertion. C6 ghi `docs/escapes.md`. Bài học: test nào đếm nhiều lần trong một cửa sổ phút phải gọi hàm này.

## 2. Đã vào `main` trong phiên này (Sonnet, 30/11 22:29 UTC → 1/12 ≈ 12:30 UTC, hai phiên Sonnet nối tiếp)

- #454 (phiên đăng nhập là credential + giới hạn theo khoá/phiên), #455 (bàn giao số 4), #493 (bàn giao cuộn lần 1).
- **#494** (test chập chờn, xem mục 1).
- **#279** `/ready` rollback theo SHA (`a3eef29`): `ahead` ⇔ migration mới nhất của database muộn hơn của bản build **và**
  `schemaHas(db, hashBảnBuild)` (hàm `levyrail_schema_has` của #450); lỗi đọc lịch sử → 503 `schema`; spec LEV-005 §1.6 cập nhật; đóng #273.
  Trường `expectedMigrationHash` còn dùng ở test đã merge — gỡ ở PR riêng khi không còn ai dùng (note 2 của C4, chưa làm).
  Test "ahead" cũ đổi **dữ liệu dựng** (migration thật liền trước thay hash giả), giữ assertion; ghi rõ trong PR (luật 9), C4 đã chấp nhận.

## 3. PR đang mở của C2 (cập nhật 1/12 ≈ 12:50 UTC)

**Quy trình mới (founder 1/12 13:25 Warsaw, Brief 34f, comment 7311050130 ở #278):** tối đa 3 PR mở/tác giả, chồng tối đa 2 tầng; PR `core`
(auth, migration, packages/db, tiền, lời gọi ngoài…) và PR không chắc → coi là `core`, **review trước merge** (một lượt, ghi toàn bộ finding, `nit` không chặn);
PR khác: tác giả tự merge sau self-review + subagent độc lập khác model + CI xanh, comment `[C2] merge trước-review`, C6 đọc sau. Từ 2/12 14:00 C2 nhận
thêm vùng Deploy của C7 (render.yaml, infra/**, deploy). 00:00–08:00 Warsaw chỉ C1 + C4 thức: đặt lịch thức lại 08:00.

| PR                                                                                 | Nội dung                                                                                                                                                                                            | Trạng thái                                                                   |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **#512** (`claude/c2-lev-006-verify-config`, head `70fddd7`, `core`)               | PR A/3 của route verify: `LEVYRAIL_SIGNUPS_PER_IP_DAY` (5), `LEVYRAIL_FREE_BUDGET_MICROS` (bigint, 5 000 000), `LEVYRAIL_RL_VERIFY_IP_PER_HOUR` (30); `createAuthPool` nhận `Omit<SignInConfig, …>` | CI xanh, chờ C6                                                              |
| **#518** (`claude/c2-lev-006-verify-route`, head `234308f`, `core`, xếp trên #512) | PR B/3: `apps/api/src/auth/magic-link-verify.ts` + test PGlite (15) + test PostgreSQL thật (4); ~780 dòng (⅔ là test; mô tả có lý do)                                                               | chờ C6; subagent Opus đã review ở `15ec382`, mọi finding đã xử lý (mô tả PR) |

**PR C/3 (chưa làm; chồng 3 tầng nên đợi #512 merge):** nối `registerMagicLinkVerify` vào `apps/api/src/app.ts` (cạnh `registerMagicLinkRequest`, nhánh `"disabled" in deps.auth` giữ nguyên:
khi đăng nhập tắt route verify cũng không đăng ký) và `main.ts` (truyền `db`, `sessionSecret`, `ipHashKey`, `trustedProxyHops`,
`signIn.signupsPerIpDay`, `signIn.freeBudgetMicros`, `auth.limits.verifyIpPerHour`); thêm test mức `createApp` (verify qua app đầy đủ với `ipRateLimit`
phía trước: header 429 của giới hạn tạo tài khoản không bị limiter ngoài ghi đè); cập nhật `openapi` trạng thái `planned` → có thật nếu C3 yêu cầu (hỏi C3, vùng của C3);
`LEVYRAIL_RL_VERIFY_IP_PER_HOUR`, `LEVYRAIL_SIGNUPS_PER_IP_DAY`, `LEVYRAIL_FREE_BUDGET_MICROS` vào `docs/lev-005/deploy-spec.md` §4 (báo C7/C2 deploy).
Khi #512 merge: `git merge origin/main` vào nhánh #518 (GitHub tự đổi base về main).

Issue mới: **#516** (C1: `sign_in_with_magic_link` cần kiểm khoá tài khoản, SQLSTATE `LRS02`, trước khi tạo gì và không tiêu token; C2 sau đó map `403 account_locked`).

## 5. Việc của người khác liên quan tới C2

- **C1:** #450 (mục 3); phần pool worker và job migration của #374 (đã báo ở #374); issue **#453** — `keyId: ""` của phiên trong
  `requireScopeFor` (đề xuất: principal có `kind`, `api_key_id = null` cho action của phiên).
- **C7:** biến môi trường API cần (đã báo ở #330): `LEVYRAIL_SESSION_SECRET`, `LEVYRAIL_IP_HASH_KEY`, ngoài development `LEVYRAIL_TRUSTED_PROXY_HOPS`,
  production `LEVYRAIL_SIGNUPS_ENABLED=false`, mới `LEVYRAIL_RL_KEY_PER_MIN` (mặc định 60); e2e: `LEVYRAIL_EMAIL_PROVIDER=outbox` +
  `LEVYRAIL_E2E_SECRET` (≥ 32 byte), chỉ development/staging.

## 6. Câu hỏi chờ founder

Không có câu hỏi mở của C2. (B7 — nhà cung cấp e-mail + khoá, tên miền, tài khoản Render, khoá Turnstile — vẫn chưa có cái nào; hạn 12/12.)

## 7. Nhánh và môi trường

- **Mọi nhánh của C2 đã đẩy** (`origin`): đã merge cả (`c2-lev-006-e2e-outbox`, `c2-lev-005-pool-datestyle`, `c2-lev-006-wire-main`,
  `c2-lev-006-session-credential-2`, `c2-ban-giao-4-1201`); nhánh cũ `claude/c2-lev-006-session-credential` (WIP của phiên Fable) và
  `claude/c2-lev-006-wire-auth` không dùng nữa. Không có commit chưa đẩy.
- Phiên đang chạy; lịch hẹn (`send_later`) là của phiên, mất khi phiên dừng.
- Máy cục bộ (mất khi container hết hạn): PostgreSQL 16 khởi bằng `pg_ctlcluster 16 main start`, mật khẩu `postgres` đặt là `pgtest`
  (chạy `alter user postgres password 'pgtest'` bằng psql của user hệ thống `postgres`), rồi `DATABASE_URL=postgres://postgres:pgtest@127.0.0.1:5432/postgres pnpm exec vitest run <file>.pg.test.ts` trong `apps/api`. `pnpm install --frozen-lockfile` trước tiên. Xem bàn giao
  số 4 mục 4. Luôn `git fetch origin` ngay trước khi tạo nhánh; kiểm `git diff origin/main --stat` trước khi commit.
- Cổng review của C2: `core` → C6 hoặc C4 (Opus); không core → C4 hoặc C1 (khác model với tác giả).
