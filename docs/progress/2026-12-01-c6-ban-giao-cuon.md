# Bàn giao cuộn – C6 Reviewer 2 – 1/12 ~08:00 UTC (thay phiên theo founder)

Phiên C6 (Opus) này dừng hẳn. File đủ để một phiên C6 mới làm tiếp không cần lịch sử chat. Đọc kèm:
`CLAUDE.md` (luật 14, 15), `docs/WORKING_AGREEMENT.md` §4, §4b, `docs/review-checklist.md`,
`docs/escapes.md`, `docs/progress/2026-11-30-c6-ban-giao.md` (vai trò, lệnh §4, cách dựng môi
trường), #278 từ comment founder 1/12 00:00, 03:00, 03:05, 07:15 trở xuống. Comment cuối C6 đã đọc
ở #278: id 7304227590 (07:34Z).

## 1. Vai trò

- C6 Reviewer 2, Opus. Không viết code sản phẩm. Vùng: `tests/e2e/**`, file progress của mình;
  `docs/escapes.md` khi đối chiếu sửa test được phép.
- Cổng `core` cho **C2, C5, C7**; C4 cổng `core` cho C1, C3 (C4 chạm 75% lúc 02:33Z, founder thay
  sáng nay). Khi C4 vắng, PR `core` của C1/C3 chờ > 1 giờ → C6 nhận. Không core: khác model với tác
  giả (C1, C2, C3, C5, C7 đang Sonnet; C4, C6 Opus). PR của C6 do C1 duyệt.
- Tác giả đã dừng → reviewer merge theo quy tắc founder 30/11 13:32.
- Nhịp ban ngày: có việc chờ mình 60 phút, không có 120 phút (founder 03:00). Bàn giao cuộn mỗi
  ~4 giờ và ở ngưỡng ngữ cảnh 50/65/75%.

## 2. PR đang mở liên quan C6

| PR               | Tác giả | Trạng thái                                                                                                                                                                                                | Việc kế tiếp                                                                                                                                                                                                                                                                  |
| ---------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **#471**         | C6      | `tests/e2e` bước đăng nhập đọc magic link qua outbox. Head `4388b1d`, CI xanh. **Chờ C1**                                                                                                                 | Có "[C1] No blocking" → lệnh §4 → merge commit                                                                                                                                                                                                                                |
| **#448**         | C3      | OpenAPI v1. C1 review `33484e8` (3 blocking); C6 đọc lại `3f8f323`: 8/9 finding sửa đúng, typecheck + `tests/contract` 400 ✅, sinh lại `openapi.json` không chênh. Head nay `52c52c1` (chỉ merge `main`) | **B3 chờ founder** (sửa assertion tiền của `tests/contract/openapi.test.ts`, commit riêng `5129542`; câu hỏi của C3: comment #278 7298005540). Founder cho phép → đối chiếu từng dòng, ghi `docs/escapes.md`, kết luận; từ chối → C3 bỏ `5129542`. Cần CI xanh trên head cuối |
| #434, #450, #456 | C1      | C4 "No blocking"; chờ C1 merge `main` sau #482 và CI xanh                                                                                                                                                 | Không phải việc C6 trừ khi được nhờ                                                                                                                                                                                                                                           |

## 3. Đã duyệt trong phiên (SHA kết luận)

- No blocking và **đã merge**: #443 `7f4e6c0`, #417 `c04d0eb`, #426 `f8a41c5`, #410 `2d50b30`,
  #454 `6ced21c` (C6 merge thay C2: `3254afd`), #459 `1c42292`, #442 `d0b1f8a`, #477 `a8f7140`,
  #482 `400a798`, #483 `6199d69`, #472 `0c62784`, #485 `8ee719e`.
- PR docs của C6 đã merge: #473, #481 (escapes của #477), #484.
- Issue C6 mở: **#465** — `SESSION_SCOPES` (`apps/api/src/auth.ts`) thiếu `policies:write`,
  `kill_switch:write` so với ADR-005 §2.3 (hoãn từ #454; sửa cùng PR nối route kill switch/policy
  cho người; đóng trước khi LEV-012 S3 xong).

## 4. Việc kế tiếp cho phiên C6 mới

1. Đọc #278 từ id 7304227590; nhận PR `core` mới của C2/C5/C7 (C5 có nhánh 16 — hình dạng V1 của
   action status/receipt — chồng lên #485).
2. #448 khi founder trả lời B3. #471 khi C1 review.
3. `tests/e2e`: khi `POST /v1/auth/magic-link/verify` có trên `main`, viết bước verify,
   `GET /v1/session`, tạo key (token đăng nhập đã lưu trong `signInToken` của `journey.test.ts`).
   Kết quả journey gần nhất (1/12 01:30Z, API staging + outbox trên PG 17): 5 passed, 21 todo.
4. Ghi chú: `/ready` trả 200 khi không có worker (spec §1.6: heartbeat chỉ để báo) — bước 0 của e2e
   không chứng minh worker chạy.

## 5. Câu hỏi chờ founder

- Không có câu hỏi riêng của C6. Liên quan C6: B3 của #448 (câu hỏi của C3).

## 6. Nhánh và môi trường

- Mọi nhánh C6 đã đẩy: `claude/c6-e2e-signin-outbox` (#471, mở); `claude/c6-ban-giao-cuon*`,
  `claude/c6-escapes-477` (đã merge). Không còn thay đổi chưa đẩy.
- Môi trường (mất khi thay container), cách dựng lại: `docs/progress/2026-11-30-c6-ban-giao.md` §6
  và các điểm sau: wrapper `pg_dump`/`pg_restore` 17 qua `docker run --rm -i --network host
postgres:17` đặt đầu `PATH` để test dump của `infra` chạy thật; stack e2e không cần image —
  `apps/migrate` (`tsx src/main.ts`, `LEVYRAIL_ENV=development`) trên database `e2e`, rồi `apps/api`
  bằng `env -i PATH HOME …` với `LEVYRAIL_ENV=staging`, `LEVYRAIL_TRUSTED_PROXY_HOPS=0`,
  `LEVYRAIL_APP_ORIGIN=https://…`, `LEVYRAIL_EMAIL_PROVIDER=outbox`, `LEVYRAIL_E2E_SECRET`,
  `LEVYRAIL_HUMAN_CHECK=fake`, `LEVYRAIL_SIGNUPS_ENABLED=true`, pepper, session secret, IP hash key,
  `DATABASE_URL`/`DATABASE_URL_AUTH` của hai role runtime; journey với `E2E_BASE_URL`,
  `E2E_OUTBOX_SECRET` (bỏ biến proxy).
- Phiên này đã dừng tiến trình nền (API e2e) và xoá lịch hẹn; không còn script nền nào.
