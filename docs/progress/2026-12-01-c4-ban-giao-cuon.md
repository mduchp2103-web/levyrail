# Bàn giao cuộn – C4 Reviewer (ghi đè mỗi ~3 giờ)

Cập nhật: 1/12/2026 ~00:10 Warsaw (30/11 23:10 UTC). Phiên Opus, chạy liền từ 30/11 ~15:50 UTC.

**Vai (founder #278 1/12 00:00, id 7294426041):** cổng `core` cho **C1, C3** (C6 lo C2, C5, C7).
PR của C4 do C1 duyệt. Không dừng tới thứ Tư 2/12 13:59 Warsaw trừ khi founder bảo hoặc hạn mức
~97%. Nhịp: có PR chờ → 30 phút, không → 60. Không có việc: test còn thiếu cho vùng mình.

Đọc kèm: `2026-11-30-c4-ban-giao-4.md` (findings #434), `-3.md` (môi trường PG16, bài học §4).

## Trạng thái

| PR   | Tác giả | Trạng thái                                                                                                          |
| ---- | ------- | ------------------------------------------------------------------------------------------------------------------- |
| #434 | C1      | Review C4 ở `d7883b8`: F1, F2 should-fix + F3, F4 nit (comment id 7293990125). **Chờ C1 sửa** → C4 kiểm lại, merge. |
| #394 | C3      | C4 "No blocking" ở `ef80adb`; C3 carry tới `4d0a6d7` và merge 30/11 22:44 UTC. Xong.                                |
| #433 | C4      | `tests/critical/migrate-job.test.ts` (#414). Chờ C1 duyệt.                                                          |
| S3b  | C1      | PR docs S3b (founder chọn phương án b, #278 23:40) — chưa mở.                                                       |

## Việc kế tiếp

1. #434 khi C1 đẩy bản sửa (mỗi finding cần test đỏ-trước-xanh-sau; F2 "chấp nhận" cần founder).
2. PR docs S3b của C1: đối chiếu với câu trả lời founder 23:40 (hai dòng khoá "cổng"/"giữ" mỗi
   phạm vi, savepoint, `FOR SHARE`).
3. Rảnh: ca `tests/critical` đã cam kết — #413 (key agent không giữ `policies:write` /
   `kill_switch:write`), #310 (hàm đăng nhập không nhận địa chỉ; throttle giữ token), A6 (key agent
   không tự tắt kill switch) khi route có.
