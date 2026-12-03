# Mẫu lỗi đã bắt trong review

Mục 11 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                       |
| --------- | ------------------------------------------------------------------------------ |
| Mẫu       | SDK HTTP tự đi theo redirect 307/308 → gửi lại POST                            |
| Ở đâu     | LEV-004a-2 (subagent độc lập)                                                  |
| Cách kiểm | Mọi lệnh gọi ghi ra ngoài đặt `redirect: "error"`; test đếm số lần server nhận |
