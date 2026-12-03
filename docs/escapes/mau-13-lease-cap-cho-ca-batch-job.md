# Mẫu lỗi đã bắt trong review

Mục 13 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                      |
| --------- | ------------------------------------------------------------- |
| Mẫu       | Lease cấp cho cả batch, job cuối batch chạy khi lease gần hết |
| Ở đâu     | LEV-003d (subagent độc lập)                                   |
| Cách kiểm | Trước khi bắt đầu job, kiểm lease còn lại ≥ thời gian job cần |
