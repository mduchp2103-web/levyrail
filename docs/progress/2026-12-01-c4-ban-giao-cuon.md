# Bàn giao cuộn – C4 Reviewer (ghi đè mỗi ~3 giờ)

Cập nhật: 1/12/2026 ~01:40 Warsaw (00:40 UTC). Phiên Opus chạy liền từ 30/11 ~15:50 UTC;
ngữ cảnh đã > 55%.

**Vai (founder #278 1/12 00:00, id 7294426041):** cổng `core` cho **C1, C3** (C6 lo C2, C5, C7).
PR của C4 do C1 duyệt. Không dừng tới thứ Tư 2/12 13:59 Warsaw. Nhịp 30/60 phút.

Đọc kèm: `2026-11-30-c4-ban-giao-3.md` (môi trường PG16 ở `/var/tmp/c4pg16` cổng 5434, Docker Hub
429; bài học: chạy lệnh §4 ngay trước mỗi lần merge).

## Trạng thái hàng đợi

| PR                  | Tác giả | Trạng thái                                                                                                                                                                        |
| ------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #434                | C1      | Re-review ở `9c72988`: F1, F3, F4 đóng; **F2 còn**: `set_kill_switch` trả cả dòng gồm `seq` cho tenant (đã chạy: `{"seq":"31"}`). Comment id 7295968999. Chờ C1.                  |
| #447                | C1      | Docs S3b: 1 should-fix (setter hết `lock_timeout` của pool API → cổng nhả, switch không bật; spec phải chọn (a) không giới hạn hoặc (b) báo lỗi rõ + #435) + note thứ tự khoá.    |
| #450                | C1      | **No blocking at `df2d1d9`** (0038 `levyrail_schema_has`). Base = nhánh #434 → merge sau #434. C1 merge.                                                                          |
| #451                | C1      | **No blocking at `47704ca`** (worker `createPinnedPool`). C1 merge.                                                                                                               |
| #456                | C1      | A6.2 core. Đã trả lời 3 diễn giải spec §6 (đồng ý cả ba; điều kiện: site sửa được thì phải invalidate). Review code: subagent opus đang dò; **chưa kết luận**.                    |
| #448                | C3      | OpenAPI v1 (không core, "C4 hoặc C1"): C4 phải đối chiếu hai commit sửa test câu 9 (`31e3c15`, `73f5d2…`) và ghi `docs/escapes.md`. **Chưa làm.**                                 |
| #433                | C4      | Đã merge (`33e113d`).                                                                                                                                                             |
| #246 #258 #270 #291 | C4      | C1 "No blocking" ở head cũ; C4 đã merge `main` vào (`f87cf1f`, `7dcf92d`, `7963f1c`, `2e99d2b`), chờ CI → carry → merge (chạy §4 trước mỗi merge). #333, #366: C1 còn should-fix. |
| #444, #445          | C7, C2  | Review không core của C4 (#445 đã merge; #444 C7 đã sửa F1 ở `13392ef` — chưa kiểm lại).                                                                                          |
