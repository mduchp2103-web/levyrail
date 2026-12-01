# Bàn giao cuộn – C4 Reviewer (ghi đè)

Cập nhật: 1/12/2026 ~12:40 Warsaw (11:40 UTC). Phiên Opus mới nhận lúc 09:15 Warsaw
(#278, 7305059897). Ngữ cảnh ~65%: từ giờ chỉ review/merge, nhịp 180 phút. Comment cuối đã đọc ở #278: 7308242810 (10:28 UTC).

**Vai:** cổng `core` cho **C1, C3** (C6 lo C2, C5, C7). PR của C4 do C1 duyệt. Nhịp 60/120.
Mỗi tác giả tối đa 1 PR mở chờ review. Ở máy: PostgreSQL 16.15 tự dựng ở `/var/tmp/c4pg16`
cổng 5434 (khởi lại: `su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D /var/tmp/c4pg16/data -o '-p 5434 -k /tmp' -l /var/tmp/c4pg16/log start"`;
mới dựng: `initdb -U postgres --auth=trust`). **Không có PG17** (pgdg bị proxy chặn, không Docker):
`tests/critical/migrate-job.test.ts` đỏ ở máy vì `transaction_timeout` (#459) — dựa CI.

## Kết luận đã ghi trong phiên

| PR   | Tác giả | Kết luận C4                                                                                                                         |
| ---- | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| #448 | C3      | No blocking `53a3851` (B3 đối chiếu; `actor.kind` tập mở). **Đã merge** (`2865ba5`).                                                |
| #496 | C1      | `8bc1db5`: 0 blocking, F1/F2 should-fix, F3 nit. **No blocking `8582322`** (F1 `SKIP LOCKED`, F2 advisory lock xact). Chờ C1 merge. |
| #504 | C1      | S3c (worker `LRW01` → `paused`): **No blocking `c432860`**. Chờ C1 merge.                                                           |
| #279 | C2      | `0b46160`: S1 spec, N1 test. **No blocking `0b17b00`**; C2 phải merge `main` (0039) + CI trước merge.                               |
| #460 | C1      | Chỉ đối chiếu luật 9 hai commit `41416d5`, `e11f763` ✅ (comment 7308602953). PR còn nháp; review cả PR chưa ai nhận.               |

Merge của C4: #497 (escapes #448 B3), #333 (`a02c31d`), #366 (`19ba531`) — C1 No blocking sau
khi C4 sửa should-fix (ca 5 sessions tự chèn sự kiện; ca bảng tạm trên `pg.Client` mới; `shadow`
giới hạn = số key sống; agency cha không tạo key cho con — thử phá 3 kiểu, đều đỏ).
#502 (escapes #460), #503 (bàn giao) đã merge. `main` xanh sau các merge của C4 (`2b7a03e`).

## Việc chờ phiên C4

1. Nếu `41416d5`/`e11f763` của #460 đổi trước merge → đối chiếu lại.
2. Rủi ro S3b/S3c còn mở (đã ghi trong review): F3 dòng `global` là điểm tuần tự hoá chung; job
   `paused`/hết lease còn `claimed` tới lần claim kế (cancel trả false tới lúc đó).
3. Ca `tests/critical` cho S3b (handoff của #496): `levyrail_app`/`levyrail_auth` không quyền trên
   `kill_switch_gates`; một pass mỗi transaction (kể cả đặt lại setting, khoá độc quyền lấy trước);
   switch bật → không có dòng attempt. Probe của subagent: scratchpad (không bền) — viết lại trong
   `tests/critical`. Và ca route kill switch A6: key agent không bật/tắt được.
4. #499 (C3, không core) xin C6; C4 đọc `packages/contracts` trước tag `api-v1-freeze`.
