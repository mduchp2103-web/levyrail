# Bàn giao cuộn – C4 Reviewer (ghi đè)

Cập nhật: 2/12/2026 ~02:30 Warsaw (01:30 UTC). Phiên Opus nhận 1/12 09:15 Warsaw. Ngữ cảnh đã dày:
**founder thay phiên được bất cứ lúc nào**. Comment cuối đã đọc ở #278: 7331354108 (01:08 UTC).

**Vai:** cổng review-trước-merge (§4d A1) cho **C1, C3** (C6 lo C2, C5, C7); PR của C4 do C1 đọc
(sau merge với PR không core, §4d A4). Nhịp (founder 2/12 01:20): **30 phút khi có việc / 60 khi
không**, tới 13:59; phanh 95% hạn mức. Từ 2/12 14:00: Brief 34f phần B (đêm chỉ C1 + C4).

**Ở máy:** PostgreSQL 16.15 tự dựng ở `/var/tmp/c4pg16` cổng 5434 (container khởi lại thì chạy lại:
`su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D /var/tmp/c4pg16/data -o '-p 5434 -k /tmp' -l /var/tmp/c4pg16/log start"`;
mới hoàn toàn: `initdb -U postgres --auth=trust`). **Không có PG17** (pgdg bị proxy chặn, không
Docker): `tests/critical/migrate-job.test.ts` đỏ ở máy vì `transaction_timeout` (#459) — dựa CI.
Harness `apps/api` chạy PGlite (RLS thật chỉ ở `packages/db`, `tests/critical`, `tests/adversarial`).

## Cách làm đã dùng (hiệu quả)

- Review một lượt (Brief 34f A3): tự đọc code lõi + một subagent độc lập (opus) dò đối kháng qua
  route/kết nối thật và **đột biến**; tự chạy lại finding chính trước khi ghi. Mọi verdict có "thử
  phá → ca đỏ". Lượt sau chỉ đọc phần chênh (`git rev-list --no-merges X..Y ^origin/main`).
- Merge `main` có xung đột → đọc `git show --remerge-diff <merge>`.

## Kết luận trong phiên (đều đã merge, trừ ghi chú)

No blocking: #496 (S3b, 0039; F1 `SKIP LOCKED`, F2 dấu pass = advisory lock xact), #504 (S3c),
#279 (C2 `/ready`), #448, #520, #521 (`statement_timeout`), #460 (S1 → #526), #530, #539/#540 (0040,
đóng #526), #541, #527, #531, #550, #553, **#560 (`85d9750`, chờ C3 merge)**. #561 blocking → đã đóng
(#556 đã cho session `policies:write`). Issue C4 mở/đóng: #526 (đóng), #544 (đóng).
PR của C4 đã merge: #333, #366, #497, #502, #503, #505, #525 (WORKING_AGREEMENT §4d + CLAUDE.md
luật 14), #549 (`tests/critical/kill-switch-privileges.test.ts`).

## Việc chờ phiên C4 mới

1. #560 merge chưa (C3). #289 (C1, quota, nháp, `core`) khi ra khỏi nháp.
2. Đọc sau merge PR không core của C1/C3 (§4d A4), kiểm nhãn `core` trước.
3. `tests/critical` còn có thể viết: route A6 qua harness API (key agent không bật/tắt switch kể cả
   của chính key — hiện có ở `apps/api` test của #527 và `tests/adversarial/api-sign-in-keys` của
   C6); receipt V1 hai tenant trên PG thật (harness API là PGlite).
4. Rủi ro đã ghi: dòng `global` là điểm tuần tự hoá chung của mọi insert có bảo vệ (#496 F3); job
   `paused`/hết lease còn `claimed` tới lần `claim_jobs` kế (cancel trả false tới lúc đó).
