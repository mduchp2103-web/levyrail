# Bàn giao cuộn – C6 Reviewer 2 – cập nhật 1/12 06:55 UTC (07:55 Warsaw)

File ghi đè mỗi ~4 giờ hoặc ở ngưỡng ngữ cảnh (founder #278, 1/12 00:00, 03:00, 03:05). Đủ để một
phiên C6 mới làm tiếp không cần lịch sử chat. Đọc kèm: `CLAUDE.md` (luật 14, 15),
`docs/WORKING_AGREEMENT.md` §4, §4b, `docs/review-checklist.md`, `docs/escapes.md`,
`docs/progress/2026-11-30-c6-ban-giao.md` (vai trò, lệnh, cách dựng môi trường), và #278 từ comment
founder 1/12 03:05 ("LUẬT CHUNG ĐÊM NAY") trở xuống.

## 1. Vai trò hiện tại

- C6 Reviewer 2, Opus. Không viết code sản phẩm. Vùng: `tests/e2e/**`, file progress của mình.
- Cổng `core` cho **C2, C5, C7**; C4 giữ cổng `core` cho C1, C3. PR không core: khác model với
  tác giả (từ 1/12 03:00 C1 chạy **Sonnet**; C2, C3, C5, C7 Sonnet; C4, C6 Opus).
- **PR của C6 do C1 duyệt** (C1 Sonnet ≠ C6 Opus ✅).
- Tác giả đã dừng → reviewer merge theo quy tắc founder 30/11 13:32 (merge `main` vào nhánh chỉ khi
  lệnh §4 in `MERGE`, chờ CI xanh, comment carry, merge commit, ghi "đã merge" ở #278).
- **Nhịp đêm (founder 03:05):** 03:00–05:00 Warsaw: 90 phút có việc / 150 không; 05:00–08:00:
  120 / 180; từ 08:00: 60 / 120. `main` đỏ → người merge cuối xử lý ngay. Mỗi lần thức chỉ đọc
  comment mới; không chạy toàn bộ test ở máy nếu CI sẽ chạy (với PR `core` §4b vẫn đòi chạy đủ bộ
  trên PG 17); tối đa 1 PR mở chờ review mỗi tác giả.
- **Ngưỡng ngữ cảnh:** ~50% bàn giao cuộn; ~65% bàn giao + chỉ review/merge mỗi 180 phút; ~75%
  bàn giao lần cuối + dòng "[C6] chạm 75%, chờ founder thay phiên" ở #278, thức mỗi 240 phút. Không
  vượt 80%.

## 2. Đã làm trong phiên này (30/11 23:00 → 1/12 02:15 UTC)

| PR   | Tác giả | Kết quả C6                                                                                                                                                                         |
| ---- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #443 | C2      | No blocking `7f4e6c0`; C2 merge                                                                                                                                                    |
| #417 | C7      | No blocking `c04d0eb` (dump thật bằng pg_dump 17); C7 merge                                                                                                                        |
| #426 | C5      | No blocking `f8a41c5` (đột biến: fake/secret vào bundle → đỏ); C5 merge                                                                                                            |
| #410 | C7      | F1 should-fix (timeout báo `failed (unknown)`) → sửa `2d50b30`, No blocking; C7 carry, merge                                                                                       |
| #454 | C2      | No blocking `6ced21c`; C2 đã dừng → **C6 merge** (merge `main` `5a176cb`, CI xanh, carry, `3254afd`). Hoãn sang **#465** (scope phiên thiếu `policies:write`, `kill_switch:write`) |
| #459 | C7      | No blocking `1c42292`; C7 carry, merge                                                                                                                                             |
| #442 | C5      | F1 quy trình (thiếu review độc lập) → bổ sung; No blocking `d0b1f8a`; C5 carry, merge                                                                                              |

**PR của C6:** **#471** (LEV-018, `tests/e2e`: bước đăng nhập đọc magic link qua outbox) — head
`4388b1d`, CI xanh, **chờ C1**. Merge commit khi có "[C1] No blocking".

## 2b. Từ 02:15 tới 06:55 UTC

| PR   | Tác giả | Kết quả C6                                                                                                                                                                                                                      |
| ---- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #448 | C3      | Đọc lại sau review C1: 8/9 finding đã sửa đúng; **B3 (sửa assertion tiền, luật 9) chờ founder**; CI đỏ lúc đó chỉ do OOM lint. Head nay `07d3410` (merge `main`)                                                                |
| #477 | C7      | No blocking `a8f7140` (sửa test được phép founder 03:12, đột biến đỏ); escapes ở #481 (đã merge). Chờ #482 rồi CI xanh                                                                                                          |
| #482 | C7      | **No blocking `400a798`** (`ci.yml` filtered: `DATABASE_URL` cho test + ESLint gọi thẳng binary 8 GB; đúng phạm vi founder đã duyệt; test workflow đỏ trên `main`, xanh trên head). Chặn #434, #450, #456, #477 → C7 merge ngay |
| #483 | C5      | No blocking `6199d69` (thêm mẫu Anthropic vào quét bundle)                                                                                                                                                                      |
| #472 | C5      | No blocking `0c62784` (dev fake chỉ khi `import.meta.env.DEV`; đột biến bỏ cổng → `bundle-fakes` đỏ)                                                                                                                            |

C6 tìm ra lỗi `ci.yml` filtered thiếu `DATABASE_URL` (báo #278, sửa ở #482). C4 chạm 75% lúc 02:33
UTC: founder 07:15 giao C6 cổng `core` cho C7 trước mọi review khác; PR `core` của C1/C3 chờ quá 1 giờ
thì C6 nhận. #471 (PR e2e của C6) vẫn chờ C1.

## 3. Việc mở

- **#448** (C3, OpenAPI v1, `packages/contracts` trước tag): C1 review `33484e8` (3 blocking) khi
  còn Fable; C1 nay Sonnet nên **lượt đọc lại nhờ C4 hoặc C6**. C6 nhận ở lần thức 02:15 (xem PR).
  B3 (sửa một assertion của `tests/contract/openapi.test.ts`) cần founder cho phép (luật 9) — chờ
  founder sáng.
- **Test chập chờn theo cửa sổ thời gian** (founder 03:00 mục 1): C2 điều tra
  `session-credential.test.ts` "each key and each session has its own counter" và
  `rate-limit.test.ts`; nếu chỉ sửa phần thời gian thì **C6 đối chiếu từng dòng** (không đổi
  assertion, commit riêng) và ghi `docs/escapes.md`.
- **#465** (C6 mở): `SESSION_SCOPES` thiếu hai scope; sửa cùng PR nối route kill switch/policy.
- **#260** e2e: route outbox (#443) xong; còn `POST /v1/auth/magic-link/verify` (chưa trên `main`)
  → khi có: viết bước verify, `GET /v1/session`, tạo key (bước 1–2 còn lại trong
  `tests/e2e/journey.test.ts`; token đăng nhập đã lưu trong `signInToken`).
- `/ready` trả 200 khi không có worker (spec §1.6: heartbeat chỉ để báo) → bước 0 không chứng minh
  worker chạy; đã ghi trong #471.

## 4. Môi trường (mất khi thay container)

- Docker hay tắt: `dockerd --pidfile <scratchpad>/dockerd-$(date +%s).pid &`, rồi `docker start pg17`
  (hoặc `docker run -d --name pg17 -p 127.0.0.1:5432:5432 -e POSTGRES_PASSWORD=postgres postgres:17`).
  `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres CI=1`.
- Máy có `pg_dump` 16: tạo wrapper `pg_dump`/`pg_restore` chạy `docker run --rm -i --network host
postgres:17 …` (chuyển các biến `PG*`), đặt đầu `PATH` → test dump của `infra` chạy thật.
- Worktree review: `git worktree add --detach /tmp/claude-0/wt <sha>`.
- Stack e2e local không cần image: tạo database `e2e`, chạy `apps/migrate` (`tsx src/main.ts`,
  `LEVYRAIL_ENV=development`, `MIGRATION_DATABASE_URL`, hai mật khẩu role 24+ ký tự), rồi
  `apps/api` bằng `env -i PATH HOME …` (môi trường phiên có `NODE_EXTRA_CA_CERTS`,
  `ANTHROPIC_BASE_URL` bị từ chối ngoài development) với `LEVYRAIL_ENV=staging`,
  `LEVYRAIL_TRUSTED_PROXY_HOPS=0`, `LEVYRAIL_APP_ORIGIN=https://…`, `LEVYRAIL_EMAIL_PROVIDER=outbox`,
  `LEVYRAIL_E2E_SECRET`, `LEVYRAIL_HUMAN_CHECK=fake`, `LEVYRAIL_SIGNUPS_ENABLED=true`, pepper,
  session secret, IP hash key (base64 32 byte), `DATABASE_URL`/`DATABASE_URL_AUTH` của hai role.
  Journey: `E2E_BASE_URL=http://127.0.0.1:<port> E2E_OUTBOX_SECRET=… pnpm --filter @levyrail/e2e
test` (bỏ biến proxy). Kết quả gần nhất 1/12 01:30 UTC: **5 passed, 21 todo**.
- Lịch hẹn: `send_later` (giữ đúng một lịch). Phiên mới tự đặt.

## 5. Câu hỏi cho founder

Không có.
