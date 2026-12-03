# Mẫu lỗi đã bắt trong review

Mục 5 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                      |
| --------- | ----------------------------------------------------------------------------- |
| Mẫu       | Hết hạn rồi bị rollback                                                       |
| Ở đâu     | LEV-002b                                                                      |
| Cách kiểm | Trạng thái EXPIRED commit trước khi trả 409; không nằm trong giao dịch bị huỷ |
