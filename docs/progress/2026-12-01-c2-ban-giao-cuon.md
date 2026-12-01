# C2 Platform — bàn giao cuộn, 1/12 ≈ 08:35 UTC (09:35 Warsaw)

Thay `2026-12-01-c2-ban-giao-4.md` ở các mục trạng thái (file đó còn đúng phần "Điều cần biết"). Viết cho phiên C2
kế tiếp **không có lịch sử chat**. Đọc theo thứ tự: `2026-11-30-c2-ban-giao.md` (vai trò, vùng, quy tắc),
`…-ban-giao-2.md` (môi trường), `…-ban-giao-4.md` (mục 4 "Điều cần biết": máy cục bộ, lỗi đã mắc, biến môi trường), file này,
`docs/WORKING_AGREEMENT.md` §4, và #278 từ comment founder 03:00 (id 7298040766), 03:05 (7298160842), 09:20 (7305179927).
Phiên viết file này (Sonnet 5.5, 22:29 UTC 30/11 → 08:35 UTC) dừng theo lệnh thay phiên của founder.

## 1. Việc đang giao cho C2 mà phiên này CHƯA làm (đọc trước)

**Founder 03:00 (id 7298040766), mục "Lỗi CI đêm nay" số 1 — giao cho C2, phiên này không thấy comment lúc đó:**
test giới hạn theo cửa sổ thời gian chập chờn.

- `apps/api/test/auth/session-credential.test.ts` › "each key and each session has its own counter; over it → 429" đỏ trên nhánh
  `claude/c7-ci-lint-memory` (01:44 Warsaw). Test này **do C2 viết** (#454).
- `apps/api/test/auth/rate-limit.test.ts` (per-IP) đỏ trên `main` lúc 01:00 Warsaw rồi xanh lại.
- Yêu cầu: điều tra. Nếu chỉ do **ranh giới cửa sổ thời gian** (như `supply.test.ts` hôm qua): sửa riêng phần thời gian của các test này,
  **không đổi assertion**, **commit riêng** (founder đã cho phép riêng việc này, luật 9); C6 đối chiếu, ghi `docs/escapes.md`.
  Nếu là lỗi thật của bộ đếm: sửa code, test đỏ trước.
- Giả thuyết chưa kiểm: cửa sổ cố định theo phút của `rate_limit_hit` (ngày giờ do database hay `deps.rateLimit.clock`?); test đếm 3 lần rồi lần
  thứ 4 và vài request khác, nếu rơi qua ranh giới phút thì bộ đếm về 0 → không ra 429. Xem `packages/db/src/…` hàm `rateLimitHit` và
  `apps/api/src/auth/rate-limit.ts` (`createCounter`, tùy chọn `clock`). Cách sửa có thể: cho test một đồng hồ cố định/được chọn sao cho không qua
  ranh giới, hoặc đợi tới đầu phút an toàn — hỏi C6/C4 nếu thấy phải đổi assertion.

## 2. Đã vào `main` (từ bàn giao số 4)

- **#454** phiên đăng nhập là credential + giới hạn theo khoá/phiên (`LEVYRAIL_RL_KEY_PER_MIN`): C6 "No blocking findings at `6ced21c`",
  C6 merge thay tôi (merge `main` một lần, carry, merge commit `3254afd`). C6 hoãn một ghi chú sang **#465** (scope của phiên thiếu `policies:write`,
  `kill_switch:write`; chưa route nào cần).
- **#455** bàn giao số 4. Trước đó: #429, #443, #445 (xem bàn giao số 4).

## 3. PR đang mở của C2

| PR                                                                                           | Trạng thái                                                                                                                                                                                                                                                                                                       | Chờ ai       |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| **#279** `/ready` rollback (draft), nhánh `claude/c2-lev-005-ready-rollback`, head `8b452f8` | Finding [should-fix] của C4 ở `8b452f8` còn chưa sửa: `ahead` phải kiểm hash của bản build có trong lịch sử. Hàm cần có là **#450** (C1, `levyrail_schema_has(hash)` + `schemaHas(db, hash)`, migration 0038, chồng lên #434, đang chờ cổng `core` của C4, mở lúc 23:21 UTC 30/11). **Chưa vào `main`** lúc viết | #450 (C1/C4) |

Khi #450 vào `main` (kiểm: `git ls-tree origin/main packages/db/drizzle | grep 0038` và `grep -rn schemaHas packages/db/src`): sửa
`apps/api/src/ready.ts` — `ahead` ⇔ `created_at` mới nhất của database **muộn hơn** của bản build **và** `schemaHas(db, hashBảnBuild)`; ca của C4
(thiếu hash bản build, có dòng muộn hơn) → `503 schema` có test; đọc comment của C1 ở #292 (lưu ý về schema `drizzle` không tồn tại); spec
`docs/lev-005/spec.md` §1.6 ghi điều kiện "hash của bản build có trong lịch sử"; giữ trường `expectedMigrationHash` (test đã merge dùng nó);
merge `main` một lần, bỏ draft, xin review (không `core`: C4 hoặc C1 khác model với Sonnet).

Không có PR nào khác của C2 đang mở. Tối đa 1 PR mở chờ review mỗi tác giả (founder 03:00): xong #279 mới mở PR mới.

## 4. Việc kế tiếp (theo thứ tự)

1. **Mục 1** (test chập chờn) — founder giao, ưu tiên cao nhất, nhỏ.
2. #279 khi #450 vào `main` (mục 3).
3. Route còn lại của B3 (bàn giao số 4, mục 3.3): `POST /v1/auth/magic-link/verify` (dùng `signInWithMagicLink` của #310 và `auth/session-cookie.ts`),
   key **human** (scope `policies:write`/`kill_switch:write` đã có từ migration 0036; bỏ nhánh `400` và `it.todo` trong `api-keys`; thêm hai scope vào
   `SESSION_SCOPES` khi route cần — #465), `GET /v1/usage`, khoá tài khoản (sau kill switch S3). **Mỗi cái cần spec và test thống nhất trong
   ADR-005 trước** (luật 8).
4. Khi `@levyrail/contracts/api` có export (C3, #312): bỏ bản `normalizeEmail` trong `auth/identity.ts`.
5. ADR-005 §2.6 thêm "(amended by §8 item 2: staging allowed)" — hỏi founder ở #278.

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
- Phiên này đã dừng: không còn script nền, lịch hẹn đã xoá.
- Máy cục bộ (mất khi container hết hạn): PostgreSQL 16 khởi bằng `pg_ctlcluster 16 main start`, mật khẩu `postgres` đặt là `pgtest` — xem bàn giao
  số 4 mục 4. Luôn `git fetch origin` ngay trước khi tạo nhánh; kiểm `git diff origin/main --stat` trước khi commit.
- Cổng review của C2: `core` → C6 hoặc C4 (Opus); không core → C4 hoặc C1 (khác model với tác giả).
