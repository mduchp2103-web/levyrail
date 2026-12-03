# Lỗi lọt vào `main`

Mục 4 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột               | Nội dung                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Ngày              | 26/11/2026                                                                                                                         |
| PR gốc            | quy trình                                                                                                                          |
| Lỗi               | Không thấy finding blocking của Codex ở #121 vì comment có tiêu đề "Conflict-resolution preflight", không bắt đầu bằng `Review of` |
| Nguyên nhân       | Lệnh tìm review chỉ khớp một tiêu đề                                                                                               |
| Test mới          | Không (quy trình) — lệnh tìm review mới trong `WORKING_AGREEMENT` §4                                                               |
| Mục checklist mới | §10: đọc mọi comment có `[blocking]`, `[should-fix]` hoặc `No blocking findings at`, không chỉ tiêu đề `Review of`                 |
