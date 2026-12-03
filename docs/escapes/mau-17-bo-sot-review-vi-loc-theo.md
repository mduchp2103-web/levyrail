# Mẫu lỗi đã bắt trong review

Mục 17 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Mẫu       | Bỏ sót review vì lọc theo giờ hoặc theo tác giả                                                                               |
| Ở đâu     | quy trình (phiên 7)                                                                                                           |
| Cách kiểm | Tìm review theo **nội dung** (`Review of … at <SHA>`, `No blocking findings at`), không theo giờ hay tác giả; so SHA với head |
