# C2 Platform — bàn giao cuộn, THAY PHIÊN 1/12 ≈ 14:00 UTC (15:00 Warsaw)

Thay `2026-12-01-c2-ban-giao-4.md` ở các mục trạng thái (file đó còn đúng phần "Điều cần biết"). Viết cho phiên C2
kế tiếp **không có lịch sử chat**. Đọc theo thứ tự: `2026-11-30-c2-ban-giao.md` (vai trò, vùng, quy tắc),
`…-ban-giao-2.md` (môi trường), `…-ban-giao-4.md` (mục 4 "Điều cần biết": máy cục bộ, lỗi đã mắc, biến môi trường), file này,
`docs/WORKING_AGREEMENT.md` §4, và #278 từ comment founder 03:00 (id 7298040766), 03:05 (7298160842), 09:20 (7305179927).
Phiên Sonnet này đã dừng theo lệnh thay phiên của founder (1/12 ≈ 14:00 UTC); phiên kế tiếp đọc file này từ đầu. Từ 2/12 14:00 Warsaw C2 là Sonnet + nhận vùng Deploy của C7.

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

## 3. PR đang mở của C2 (lúc thay phiên, 1/12 ≈ 14:00 UTC)

**Quy trình hiện hành (founder 1/12 13:25 Warsaw, Brief 34f, #278 comment 7311050130):** tối đa 3 PR mở/tác giả, chồng tối đa 2 tầng; PR `core`
(auth, migration, packages/db, tiền, lời gọi ngoài…) và PR không chắc → coi là `core`, **review trước merge** (một lượt, ghi toàn bộ finding, `nit`
không chặn, không đẩy lại chỉ vì nit); PR khác: tác giả tự merge sau self-review + subagent độc lập khác model + CI xanh, comment `[C2] merge trước-review`,
C6 đọc sau. **Lưu ý:** C5 báo lần thử "merge trước-review" bị trình phân loại quyền chặn → khi đó đừng tự merge, chờ C6. #278 chỉ ghi khi
merge/tắc/cần founder/`main` đỏ. 00:00–08:00 Warsaw chỉ C1 + C4 thức: đặt lịch thức lại 08:00 Warsaw trước 00:00.

| PR                                                                                     | Nội dung                                                                                                                                                                                                                 | Trạng thái lúc thay phiên                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **#512** (`claude/c2-lev-006-verify-config`, head `70fddd7`, `core`, base `main`)      | PR A/3: `LEVYRAIL_SIGNUPS_PER_IP_DAY` (5), `LEVYRAIL_FREE_BUDGET_MICROS` (bigint, 5 000 000), `LEVYRAIL_RL_VERIFY_IP_PER_HOUR` (30); `createAuthPool` nhận `Omit<SignInConfig, "signupsPerIpDay" \| "freeBudgetMicros">` | CI xanh. C6 review ở 12:54 UTC: 0 blocking, 1 should-fix S1 (quy trình: cần subagent độc lập) — **đã xử lý**: subagent Opus ở `70fddd7` = 0 blocking, 4 nit; dòng Self-review đã trong mô tả. **Chờ C6 ghi "No blocking findings at 70fddd7"** |
| **#518** (`claude/c2-lev-006-verify-route`, head `234308f`, `core`, base = nhánh #512) | PR B/3: `apps/api/src/auth/magic-link-verify.ts` + `test/auth/magic-link-verify.test.ts` (15, PGlite) + `…verify.pg.test.ts` (4, PostgreSQL thật); ~780 dòng (⅔ là test; lý do ở mô tả, C6 chấp nhận)                    | CI xanh. **C6 "No blocking findings at 234308f"** (12:57 UTC), nit: thêm `VerifyResponse.parse(body)` ở test ca 200. Merge **sau #512**                                                                                                        |

**Việc theo thứ tự khi vào phiên:**

1. Đọc comment mới ở #512, #518, #278 (từ 13:40 UTC). Nếu C6 đã ghi "No blocking findings at 70fddd7" và CI xanh trên head:
   kiểm carry (§4 / lệnh trong WORKING_AGREEMENT: `git rev-list --no-merges <X>..<Y> ^origin/main` rỗng; `git diff --name-only <head>...origin/main` không chạm file của PR, `packages/db/drizzle/**`,
   `schema.ts`, lockfile, `package.json`, `tsconfig*`, `eslint.config.*`, `.github/**`); nếu `main` có chạm thì merge `main` + chờ CI + comment "Review at X carries to Y: main merge only, no conflicts, CI green"; merge bằng merge commit.
   **Chú ý #511 (C7, `render.yaml`)**: có test coi `LEVYRAIL_SIGNUPS_PER_IP_DAY` là "chưa được mã đọc"; #512 làm nó đỏ — C6 đã nhờ C7 nới test đó trong #511 trước khi merge; nếu `main` đỏ vì thế, báo C7, **đừng** sửa test `infra/`.
2. Sau khi #512 merge: `git fetch; git checkout claude/c2-lev-006-verify-route; git merge origin/main` (GitHub tự đổi base về main khi #512 merge; nếu chưa, `gh api -X PATCH repos/.../pulls/518 -f base=main`), CI xanh, comment carry "Review at 234308f carries to <head>", merge #518.
3. **PR C/3** (sau #518): nối `registerMagicLinkVerify` vào `apps/api/src/app.ts` (cạnh `registerMagicLinkRequest`; nhánh `"disabled" in deps.auth` giữ nguyên:
   đăng nhập tắt thì verify cũng không đăng ký) và `apps/api/src/main.ts` (truyền `db`, `sessionSecret: auth.sessionSecret`, `ipHashKey`, `trustedProxyHops`,
   `verifyIpPerHour: auth.limits.verifyIpPerHour`, `signupsPerIpDay: signIn.signupsPerIpDay`, `freeBudgetMicros: signIn.freeBudgetMicros`, `logger`).
   Test mức `createApp` (verify qua app đầy đủ, có `ipRateLimit` đứng trước: header 429 của giới hạn tạo tài khoản không bị limiter ngoài ghi đè; đăng nhập tắt → route không tồn tại/503 như cũ).
   Nit chờ: `VerifyResponse.parse(body)` trong test ca 200 (#518); sửa chữ chú thích test config "More than a JS number holds exactly" → chỉ nói "là `bigint`" (nit 1 của subagent #512);
   `docs/lev-005/deploy-spec.md` §4 thêm `LEVYRAIL_FREE_BUDGET_MICROS` và `LEVYRAIL_RL_VERIFY_IP_PER_HOUR` (cạnh `LEVYRAIL_SIGNUPS_PER_IP_DAY`; báo C7 là vùng của họ tới 2/12 14:00, sau đó là của C2).
   Origin/CORS của verify xem ở PR C (route chỉ nhận `application/json` nên form chéo site không gửi được; C6 ghi nhận). Hỏi C3 nếu `openapi` `planned` → thật (vùng C3).
4. **Issue #516** (C1: `sign_in_with_magic_link` cần kiểm khoá tài khoản, SQLSTATE `LRS02`, trước khi tạo gì và không tiêu token). Khi C1 xong: route map `403 account_locked` không cookie + test (ADR-005 §5.9); #516 cần gắn LEV-006 và đóng trước khi ticket xong (C6).

## 4. Việc sau route verify (theo thứ tự)

1. Key **human** (scope `policies:write`/`kill_switch:write` đã có từ migration 0036; bỏ nhánh `400` và `it.todo` trong `api-keys`; thêm hai scope vào
   `SESSION_SCOPES` khi route cần — #465). Cần spec/test thống nhất trước (luật 8): viết vào ADR-005 §2.9 trước.
2. `GET /v1/usage`, khoá tài khoản (kill switch S3a–S3c đã vào `main`; migration kế tiếp là 0040; xem #516). Cần spec trước.
3. Khi `@levyrail/contracts/api` có export dùng được trong `auth/identity.ts` (C3): bỏ bản `normalizeEmail` cục bộ.
4. ADR-005 §2.6 thêm "(amended by §8 item 2: staging allowed)" — hỏi founder ở #278 nếu còn cần.
5. Gỡ `expectedMigrationHash` khỏi `ReadyDeps` khi test đã merge không còn dùng (đụng test đã merge → luật 9: cần review trước, PR riêng; note 2 của C4 ở #279).
6. Từ 2/12 14:00: vùng Deploy của C7 (render.yaml, deploy scripts, infra/**) chuyển sang C2 — đọc bàn giao cuộn cuối của C7.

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
  `c2-lev-006-session-credential-2`, `c2-ban-giao-4-1201`, `c2-rate-limit-flaky`, `c2-lev-005-ready-rollback`, các nhánh `c2-ban-giao-cuon-1201*`); nhánh cũ `claude/c2-lev-006-session-credential` (WIP của phiên Fable) và
  `claude/c2-lev-006-wire-auth` không dùng nữa. Hai nhánh còn mở: `claude/c2-lev-006-verify-config` (#512) và `claude/c2-lev-006-verify-route` (#518). Không có commit chưa đẩy; nhánh cục bộ `claude/c2-next` rỗng.
- Phiên đã dừng: không còn script nền, lịch hẹn của C2 đã xoá. Phiên mới tự đặt lịch hẹn (nhịp 60 phút khi có PR chờ, 120 phút khi rảnh; 00:00–08:00 Warsaw ngủ).
- Máy cục bộ (mất khi container hết hạn): PostgreSQL 16 khởi bằng `pg_ctlcluster 16 main start`, mật khẩu `postgres` đặt là `pgtest`
  (chạy `alter user postgres password 'pgtest'` bằng psql của user hệ thống `postgres`), rồi `DATABASE_URL=postgres://postgres:pgtest@127.0.0.1:5432/postgres pnpm exec vitest run <file>.pg.test.ts` trong `apps/api`. `pnpm install --frozen-lockfile` trước tiên. Xem bàn giao
  số 4 mục 4. Luôn `git fetch origin` ngay trước khi tạo nhánh; kiểm `git diff origin/main --stat` trước khi commit.
- Cổng review của C2: `core` → C6 hoặc C4 (Opus); không core → C4 hoặc C1 (khác model với tác giả).
