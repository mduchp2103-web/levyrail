# Lỗi lọt vào `main`

Mục 1 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột               | Nội dung                                                   |
| ----------------- | ---------------------------------------------------------- |
| Ngày              | 25/11/2026                                                 |
| PR gốc            | #77, #102                                                  |
| Lỗi               | `main` đỏ: ESLint hết heap 4 GB (exit 134)                 |
| Nguyên nhân       | lint có type trên cả repo lớn dần; CI không cảnh báo trước |
| Test mới          | CI `pnpm lint` (sửa ở #116: heap 8 GB)                     |
| Mục checklist mới | — (hạ tầng)                                                |
