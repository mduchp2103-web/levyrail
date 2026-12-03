# Mẫu lỗi đã bắt trong review

Mục 10 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                 |
| --------- | ---------------------------------------------------------------------------------------- |
| Mẫu       | Điều kiện trigger có NULL: `IF NOT (… = NULL)` không bao giờ raise                       |
| Ở đâu     | LEV-004b-1b (test của tác giả, trước review)                                             |
| Cách kiểm | Trong plpgsql viết `IF (…) IS NOT TRUE`; so sánh có thể NULL dùng `IS NOT DISTINCT FROM` |
