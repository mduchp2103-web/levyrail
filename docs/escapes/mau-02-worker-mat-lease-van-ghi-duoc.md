# Mẫu lỗi đã bắt trong review

Mục 2 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                   |
| --------- | ---------------------------------------------------------- |
| Mẫu       | Worker mất lease vẫn ghi được                              |
| Ở đâu     | LEV-003a (#92, test đối kháng #105)                        |
| Cách kiểm | Kiểm lại claim ngay trước lệnh ghi; worker cũ không ghi gì |
