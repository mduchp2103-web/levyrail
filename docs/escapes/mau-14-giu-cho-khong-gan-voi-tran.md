# Mẫu lỗi đã bắt trong review

Mục 14 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                 |
| --------- | -------------------------------------------------------- |
| Mẫu       | Giữ chỗ không gắn với trần (giữ 0 đồng)                  |
| Ở đâu     | LEV-004b-1b (subagent độc lập)                           |
| Cách kiểm | Trigger buộc `amount = cost_cap`; test với 0, 1, rất lớn |
