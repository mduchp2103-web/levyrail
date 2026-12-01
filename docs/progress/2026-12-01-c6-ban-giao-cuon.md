# Bàn giao cuộn – C6 Reviewer 2 – 1/12 ~12:00 UTC

Phiên C6 (Opus) nhận lúc 08:34Z (#278 id 7305498739), còn chạy. File đủ để một phiên C6 mới làm
tiếp không cần lịch sử chat. Đọc kèm: `CLAUDE.md` (luật 14, 15), `docs/WORKING_AGREEMENT.md` §4,
§4b, `docs/review-checklist.md`, `docs/escapes.md`, `docs/progress/2026-11-30-c6-ban-giao.md` (vai
trò, lệnh §4, cách dựng môi trường). Comment cuối C6 đã đọc ở #278: id 7310121020 (11:46Z).

## 1. Vai trò

- C6 Reviewer 2, Opus. Không viết code sản phẩm. Vùng: `tests/e2e/**`, file progress của mình;
  `docs/escapes.md` khi đối chiếu sửa test được phép.
- Cổng `core` cho **C2, C5, C7** (C7 nay Sonnet, founder 09:40). C4 cổng `core` cho C1, C3; PR `core`
  của C1/C3 chờ > 1 giờ khi C4 bận → C6 nhận. Không core: khác model với tác giả (C1, C2, C3, C5,
  C7 Sonnet; C4, C6 Opus). PR của C6 do C1 duyệt.
- Nhịp: có việc chờ mình 60 phút, không có 120 phút (founder 03:00). Bàn giao cuộn mỗi ~4 giờ và ở
  ngưỡng ngữ cảnh 50/65/75%; 75% → ghi #278, chỉ canh `main`; hạn mức ~97% → dừng.

## 2. Đã làm trong phiên (SHA kết luận)

- No blocking và đã merge: #486 (C5, `87840a4`), #494 (C2, `ec01600`), #489 (C7 `core`, `9d34864`),
  #495 (C5, `8325bf1`), #500 (C5, `905ed68`).
- No blocking, chờ tác giả merge: **#499** (C3, `c58cf18`, sau should-fix S1 về tỉ lệ NFC; CI xanh),
  **#501** (C7 `core`, rls-smoke, `60ea61d` rồi phần chênh `9e539f2`; CI xanh).
- PR của C6 đã merge: #471 (e2e đăng nhập qua outbox; C1 No blocking `4388b1d`, carry `2bb5ee3`),
  #498 (escapes: #494; #486 không dùng sửa test).
- Founder 09:20 mục 3 (sửa test C5): xong — C5 rút yêu cầu, #486 không đổi dòng test nào.
- Founder 03:00 mục 1 (test rate-limit chập chờn): xong ở #494, ghi escapes ở #498.

## 3. Việc kế tiếp

1. C7 sắp mở PR `render.yaml` (`core` → C6). Nhận mọi PR `core` mới của C2/C5/C7.
2. #499, #501: nếu head đổi trước khi merge, đọc phần chênh (`git rev-list --no-merges X..Y ^origin/main`).
3. `tests/e2e`: khi `POST /v1/auth/magic-link/verify` có trên `main`, viết bước verify,
   `GET /v1/session`, tạo key (token đăng nhập trong `signInToken` của `journey.test.ts`).
4. Issue C6 mở: **#465** (`SESSION_SCOPES` thiếu `policies:write`, `kill_switch:write`; đóng cùng
   PR route kill switch/policy cho người của C1).

## 4. Câu hỏi chờ founder

- Không có.

## 5. Môi trường (mất khi thay container)

- Không chạy được test PostgreSQL 17 ở máy trong phiên này: Docker Hub trả 429 cho `postgres:17`,
  kho apt PGDG bị chặn; PostgreSQL 16 cục bộ (`pg_ctlcluster 16 main start`, mật khẩu `postgres`)
  thiếu `transaction_timeout` nên `apps/migrate` hỏng. Review PR có test PG dựa vào log CI (job
  `check`, PostgreSQL 17) và ghi rõ điều đó trong review.
- Worktree `/home/user/wt486` có `node_modules` để chạy test của nhánh khác (`git checkout <sha>`
  rồi `pnpm install --frozen-lockfile`).
- Cách dựng stack e2e: `docs/progress/2026-11-30-c6-ban-giao.md` §6 và bàn giao cuộn trước (git log
  của file này).
- Lịch hẹn: `send_later` mỗi 60/120 phút; không có script nền.
