# Mẫu lỗi đã bắt trong review

Mục 20 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------ |
| Mẫu       | Cờ phiên (`set_config`) dùng như quyền → owner mở guard rồi UPDATE thẳng                                                 |
| Ở đâu     | LEV-004b-1b (#145, subagent độc lập)                                                                                     |
| Cách kiểm | Guard ràng buộc với đúng thay đổi (`<id>:<trạng thái>`) và `pg_trigger_depth() > 1`; test UPDATE trực tiếp với cờ hợp lệ |
