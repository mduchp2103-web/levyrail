# Bàn giao cuộn – C6 Reviewer 2 – 2/12 ~07:30 UTC

Phiên C6 (Opus) nhận lúc 1/12 08:34Z (#278 id 7305498739), còn chạy nhưng ngữ cảnh đã dày: thay
phiên được bất cứ lúc nào. File đủ để một phiên C6 mới làm tiếp không cần lịch sử chat. Đọc kèm:
`CLAUDE.md` (luật 14, 15), `docs/WORKING_AGREEMENT.md` §4, §4b, §4d (Brief 34f), `docs/review-checklist.md`,
`docs/escapes.md`, `docs/progress/2026-11-30-c6-ban-giao.md` (dựng môi trường). Comment cuối C6 đã
đọc ở #278: id 7337446940 (2/12 06:49Z).

## 1. Vai trò và nhịp (hiện hành)

- C6 Reviewer 2, Opus. Không viết code sản phẩm. Vùng: `tests/e2e/**`, file progress của mình;
  `docs/escapes.md` khi đối chiếu sửa test được phép (luật 9).
- Cổng `core` cho **C2, C5, C7** (đều Sonnet). PR `core` của C1/C3 chờ > 1 giờ khi C4 bận → C6 nhận.
  PR của C6 do C1 duyệt. Từ 2/12 14:00 Warsaw (Brief 34f B): C6 chỉ gác C2 (C2 nhận vùng Deploy của
  C7, C3 nhận vùng web của C5).
- Brief 34f (founder 1/12 13:25, id 7311050130): review **một lượt**, ghi toàn bộ finding; `nit`
  không chặn; lượt 2 chỉ đọc phần chênh. PR không core: tác giả tự merge, C6 đọc **sau merge**
  (kiểm nhãn `core` trước). #278 chỉ khi merge / tắc / cần founder / `main` đỏ. Bàn giao cuộn chỉ
  khi thay phiên (chuẩn bị ở ngữ cảnh ~40%).
- Founder 2/12 01:20 (id 7330375484): nhịp **30 phút khi có việc / 60 khi không** tới 13:59 Warsaw;
  chỉ dùng `send_later`, cuối mọi lượt phải có một `send_later` đang chờ. Hết việc → (a) merge PR
  đã "No blocking"; (b) đọc sau-merge mọi PR merge-trước-review chưa ai đọc, rồi viết test đối kháng
  (`tests/adversarial`, `tests/critical`) cho code đã merge trong vùng mình gác. Phanh 96% → cập
  nhật bàn giao cuộn; 98% → commit, push, chỉ canh `main` nhịp 240.

## 2. Đã review trong phiên (kết luận, đều đã merge trừ khi ghi khác)

No blocking: #486, #494, #489, #495, #500, #499 (C3), #501, #511, #512, #517, #518, #522, #528,
#533, #537 (`.github`), #548, #551, #555, #556, #558, #578, #582, #585. Phần web của #541 (C3) đã đọc.
Escapes đã ghi (luật 9): #494 (#498), #528 (#534), #551 (#554), #556 (#562). PR C6 đã merge:
#471 (e2e đăng nhập qua outbox), #498, #506, #534, #554, #562, #564, **#565**
(`tests/adversarial/api-sign-in-keys.test.ts`), **#570** (`tests/e2e` bước verify, session, key agent;
stack cục bộ 9 passed, 17 todo).

**Đang chờ:** #568 (C2, `GET /v1/usage`) — S1 của C6: route báo `used: 0` vì chưa đường nào
trừ hạn mức; C2 đã chuyển nháp, chờ #289 (C1) và việc đọc `LEVYRAIL_FREE_DAILY_ACTIONS` (#515). Khi
mở lại: đọc phần chênh, cần ca "tạo action qua `POST /v1/actions` → `used` tăng 1". #581 (C1,
migration 0041, #316) chờ founder (luật 9, ba ca test `rls-smoke` của C7; nhánh chuẩn bị
`claude/c7-prep-581`).

## 3. Việc kế tiếp

1. Hàng đợi C6 trống lúc 07:30Z. Từ 2/12 14:00 Warsaw: C6 chỉ gác C2 (C2 nhận vùng Deploy của C7);
   đêm chỉ C1 + C4 thức. Nhận PR `core` mới của C2/C5/C7; đọc sau-merge PR không core của họ.
2. Test đối kháng cho code đã merge trong vùng gác (gợi ý theo thứ tự): route verify
   (`apps/api/src/auth/magic-link-verify.ts`, #518/#528: token dùng lại, verify đồng thời, body
   mang `org_id`, cookie/CSRF), key human (#556: session org A tạo key rồi dùng cho org B), cổng
   role (#551). `tests/critical/**` là vùng C4 — thêm ca mới vào `tests/adversarial/**` hoặc hỏi C4.
3. `tests/e2e`: bước 3–8 của journey còn `it.todo` (đề xuất delegated, duyệt, token, kết quả,
   xác minh, receipt) — viết khi endpoint có trên `main`. Dựng stack cục bộ trên PG 16: trong worktree
   tạm bỏ dòng `transaction_timeout` của `apps/migrate/src/config.ts` (không commit), `apps/migrate`
   (`LEVYRAIL_ENV=development`, hai mật khẩu runtime) rồi `apps/api` với `LEVYRAIL_ENV=staging`,
   outbox, fake human check, `DATABASE_URL`/`DATABASE_URL_AUTH` của `levyrail_runtime`/`levyrail_auth_runtime`.
4. Ghi chú mở (không chặn, đã nêu trong review): #316 (C1, INSERT thừa trên `fx_rates`/`rule_packs`,
   rls-smoke báo "KNOWN" mà vẫn xanh — nên xong trước khi mở staging cho người ngoài); `/ready` không
   biết cổng role (#551); `freeText(500)` trong `nameOrNull` (#558); chữ ký definer mới phải vào
   `DEFINER_CALLABLE_REVIEWED` (#555, C7 nói C1 cứ sửa).

## 4. Câu hỏi chờ founder

- Không có.

## 5. Môi trường (mất khi thay container)

- PostgreSQL 17 không có ở máy (Docker Hub 429, PGDG bị chặn). PostgreSQL 16 cục bộ:
  `sudo pg_ctlcluster 16 main start` (hay tự tắt; mật khẩu `postgres`), dùng được cho test
  `apps/api` `*.pg.test.ts`; **không** dùng được cho `apps/migrate`/`infra` (thiếu
  `transaction_timeout`) → với các PR đó dựa vào log CI (job `check`) và ghi rõ trong review.
- Worktree `/home/user/wt486` có `node_modules`: `git checkout <sha>` rồi `pnpm install --frozen-lockfile`.
- Lịch hẹn: `send_later` (của phiên, mất khi phiên dừng). Không có script nền.
