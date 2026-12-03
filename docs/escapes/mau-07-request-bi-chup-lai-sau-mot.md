# Mẫu lỗi đã bắt trong review

Mục 7 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                     |
| --------- | ------------------------------------------------------------ |
| Mẫu       | Request bị chụp lại sau một lệnh `await`                     |
| Ở đâu     | LEV-004a (#115)                                              |
| Cách kiểm | Chụp đầu vào trước mọi `await`; đếm, lưu và gửi cùng một bản |
