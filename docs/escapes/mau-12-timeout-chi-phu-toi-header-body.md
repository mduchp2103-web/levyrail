# Mẫu lỗi đã bắt trong review

Mục 12 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                         |
| --------- | ---------------------------------------------------------------- |
| Mẫu       | Timeout chỉ phủ tới header, body treo mãi                        |
| Ở đâu     | LEV-004a-2 (subagent độc lập)                                    |
| Cách kiểm | Một AbortSignal cho cả header và body; test body dừng giữa chừng |
