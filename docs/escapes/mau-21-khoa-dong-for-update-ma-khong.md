# Mẫu lỗi đã bắt trong review

Mục 21 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Mẫu       | Khoá dòng (`FOR UPDATE`) mà không ghi → giao dịch REPEATABLE READ cộng thiếu chỗ giữ vừa commit                               |
| Ở đâu     | LEV-004b-1b (#145, Codex)                                                                                                     |
| Cách kiểm | Bước kiểm hạn mức phải ghi lên dòng bị khoá; test hai giao dịch lấy snapshot trước khi khoá ở REPEATABLE READ và SERIALIZABLE |
