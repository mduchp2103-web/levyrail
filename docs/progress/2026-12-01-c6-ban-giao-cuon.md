# Bàn giao cuộn cuối – C6 Reviewer 2 – 2/12 ~11:15 UTC (dừng ca)

Phiên C6 (Opus) 1/12 08:34Z → 2/12 11:15Z, dừng theo founder (#278 7339366212, sửa bởi
7339430122). Từ 2/12 14:00 Warsaw founder mở phiên
mới theo Brief 34f phần B: **C6 Reviewer (Opus) chỉ gác C2** (C2 nay gồm vùng Deploy của C7); đêm
chỉ C1 + C4 thức. Comment cuối C6 đã đọc ở #278: id 7343101919 (2/12 10:52Z).

Đọc kèm: `CLAUDE.md` (luật 9, 14, 15), `docs/WORKING_AGREEMENT.md` §4, §4b, §4d (Brief 34f),
`docs/review-checklist.md`, `docs/escapes.md`, `docs/progress/2026-11-30-c6-ban-giao.md`.

## 1. Review đang mở

- **Không có.** Mọi review C6 đã nhận đều đã có kết luận và PR đã merge. Hàng đợi trống lúc dừng.
- Review cuối: **#568** (C2, `GET /v1/usage`) — S1 ở `b3a7c0d` (route báo `used: 0` khi chưa đường
  nào trừ hạn mức) → đóng sau #289 (C1); "No blocking" ở `cf52c76`, C2 đã merge 11:11Z.

## 2. Đã review trong phiên (No blocking, đều đã merge)

#486, #494, #489, #495, #500, #499, #501, #511, #512, #517, #518, #522, #528, #533, #537 (`.github`),
#548, #551, #555, #556, #558, #578, #582, #585, #597, #568. Phần web của #541 đã đọc.
Escapes đã ghi (luật 9, reviewer cho phép): #494 (#498), #528 (#534), #551 (#554), #556 (#562),
#597 (#599). PR C6 đã merge: #471, #498, #506, #534, #554, #562, #564, #565
(`tests/adversarial/api-sign-in-keys.test.ts`), #570 (`tests/e2e` bước verify, session, key agent),
#592, #599.

## 3. Đọc sau-merge còn tồn

- Không còn PR không-`core` nào của C2/C5/C7 chưa đọc, trừ các PR bàn giao docs-only (#603, #605
  của C2; #596, #593 của C7; #589, #600 của C5) — không có mã, không cần đọc.

## 4. Việc kế tiếp (phiên C6 mới, chỉ gác C2)

1. Nhận mọi PR `core` của C2 (auth, deploy, `render.yaml`, `infra/**`, CI); đọc sau-merge PR không
   `core` của C2 (kiểm nhãn trước).
2. `tests/e2e`: bước 3–8 của `journey.test.ts` còn `it.todo` (propose delegated, duyệt, token,
   kết quả, xác minh, receipt) — viết khi endpoint có trên `main`.
3. Ghi chú mở từ review (không chặn): `/ready` không biết cổng role (#551); `freeText(500)` trong
   `nameOrNull` (#558); hàm definer mới phải vào `DEFINER_CALLABLE_REVIEWED` (#555); schema của
   extension trên Render có thể làm `rls-smoke` đỏ ở lần chạy đầu (#555).

## 5. Câu hỏi chờ founder

- Không có.

## 6. Môi trường và mẹo (mất khi thay container)

- PostgreSQL 17 không có ở máy (Docker Hub 429, PGDG bị chặn). PostgreSQL 16 cục bộ:
  `sudo pg_ctlcluster 16 main start` (hay tự tắt; mật khẩu `postgres`) — dùng được cho
  `apps/api` `*.pg.test.ts` và `tests/adversarial`; **không** cho `apps/migrate`/`infra` (thiếu
  `transaction_timeout`) → với PR đó dựa vào log CI (job `check`, PG 17) và nói rõ trong review.
- Stack e2e cục bộ: trong một worktree tạm bỏ dòng `transaction_timeout: "60s"` của
  `apps/migrate/src/config.ts` (không commit), chạy `apps/migrate` (`LEVYRAIL_ENV=development`,
  `LEVYRAIL_RUNTIME_ROLE_PASSWORD`, `LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD`) trên database `e2e`, rồi
  `apps/api` bằng `env -i` với `LEVYRAIL_ENV=staging`, outbox, fake human check,
  `LEVYRAIL_SIGNUPS_ENABLED=true`, pepper/session secret/IP hash key, `DATABASE_URL` và
  `DATABASE_URL_AUTH` của `levyrail_runtime`/`levyrail_auth_runtime`; journey với
  `E2E_BASE_URL=http://localhost:<port>` và `E2E_OUTBOX_SECRET` (bỏ biến proxy). Kết quả cuối:
  9 passed, 17 todo.
- Mọi nhánh C6 đã đẩy; không script nền; không lịch hẹn (đã xoá).
