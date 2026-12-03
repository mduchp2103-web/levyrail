# Mẫu lỗi đã bắt trong review

Mục 19 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                                        |
| --------- | --------------------------------------------------------------------------------------------------------------- |
| Mẫu       | Kiểm hết hạn bằng `now()` (giờ bắt đầu giao dịch) sau khi lấy khoá → hồi sinh chỗ giữ đã nhường                 |
| Ở đâu     | LEV-004b-1c (#148, subagent độc lập)                                                                            |
| Cách kiểm | Kiểm thời hạn sau khi lấy khoá dùng `clock_timestamp()`; test: giao dịch mở trước hạn, ghi sau hạn → bị từ chối |
