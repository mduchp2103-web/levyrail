# Bàn giao cuộn – C5 Web (Sonnet 5.5) – cập nhật 1/12/2026 01:20 UTC

Ghi đè mỗi ~3 giờ (founder 1/12 00:00, #278). Đọc kèm `docs/progress/2026-11-30-c5-ban-giao.md` (vùng, quy tắc, lệnh `gh`) và `2026-11-30-c5-6.md`.

## Đã merge từ 30/11 10:25 UTC

- #406 usage + kill switch (`9464f16`), #408 onboarding (`6a6118e`), #426 quét bundle production (`c7f15ec`).

## Đang mở

| PR   | Nội dung                                              | Cổng | Trạng thái                                                                                                                                                                                                   |
| ---- | ----------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #442 | Public receipt `/r/<public id>` (`core`, base `main`) | C6   | Head `d0b1f8a`, CI xanh. C6 trả lời F1 (thiếu review độc lập) 23:48; đã chạy review opus (0 blocking, 1 should-fix đã sửa `d0b1f8a`, test đỏ trước xanh sau), đã comment; **chờ C6 kết luận trên `d0b1f8a`** |

Nhánh 14 `claude/c5-lev-005-dev-fake` (head `d89890d`, đã gộp 13 + `main`, web 216 test xanh) đã đẩy, **chưa mở PR**: mở sau khi #442 merge (base `main`, không core, ~296 dòng; nhờ C4 hoặc C1 nhận review; nhắc "(Sonnet)").

## Việc kế tiếp

1. #442: có `[C6] No blocking findings at d0b1f8a` → lệnh kiểm §4 (WORKING_AGREEMENT) trên đúng head; `MERGE` thì gộp `main`, chờ CI, comment carry; merge bằng merge commit.
2. Gộp `main` vào nhánh 14, mở PR.
3. Nhánh 15 (`claude/c5-lev-012-delegated-status`, core) và 16 (`claude/c5-lev-014-v1-shapes`, core): mỗi nhánh gộp `main`, chạy review độc lập opus trên diff của nhánh (ghi số finding), mô tả PR có dòng Self-review + khối Handoff, rồi xin C6. Tối đa hai PR chồng nhau. Ghi chú nhánh 15, 16 ở mục 5 file bàn giao 30/11.
4. PR sau: thêm mẫu `ANTHROPIC_API_KEY`/`sk-ant-` vào `bundle-fakes.test.ts` (chỉ thêm; C6 đồng ý giữ cả hai test, #426).
5. Khi PR OpenAPI của C3 merge: sinh lại `generated/openapi.ts`, đổi alias sang `ActionStatusV1`/`ActionReceiptV1` (#324).

## Issue và lưu ý

- #464 (C5 → C7): dự phòng SPA `/r/*` và `/public/*` cùng origin cho trang receipt công khai. Không chặn #442.
- Đang chờ phía khác: không có câu hỏi nào của C5 cho founder.
- CI: không chạy lại quá một lần; không đẩy thêm lên PR chỉ vì main đổi nếu lệnh §4 báo `exempt`.
- Lịch: một `send_later` 30 phút khi có PR chờ, 60 phút khi không. Không có script nền.
