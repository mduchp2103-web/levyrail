# Mẫu lỗi đã bắt trong review

Mục 1 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                 |
| --------- | ---------------------------------------------------------------------------------------- |
| Mẫu       | Đọc thấy bản nháp còn nguyên mà coi là "chưa ghi" → đăng hai lần                         |
| Ở đâu     | LEV-003a reconcile                                                                       |
| Cách kiểm | Lần ghi đang giữ: bản nháp chưa đổi vẫn phải là UNKNOWN, không suy ra FAILED rồi gửi lại |
