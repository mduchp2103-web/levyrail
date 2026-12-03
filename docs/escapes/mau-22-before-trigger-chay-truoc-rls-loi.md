# Mẫu lỗi đã bắt trong review

Mục 22 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                                             |
| --------- | -------------------------------------------------------------------------------------------------------------------- |
| Mẫu       | BEFORE trigger chạy trước RLS → lỗi nghiệp vụ lộ dữ liệu tenant khác                                                 |
| Ở đâu     | LEV-004b-1b2 (#150, subagent độc lập)                                                                                |
| Cách kiểm | Trigger kiểm quyền nhìn thấy org chạy đầu tiên (tên sắp xếp trước); test dò bằng id của tenant khác chỉ nhận lỗi RLS |
