# Mẫu lỗi đã bắt trong review

Mục 18 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                                                                                                                           |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mẫu       | Giải xung đột `package.json`/`pnpm-lock.yaml` để lại phụ thuộc trùng → lockfile lệch, CI đỏ                                                                                                        |
| Ở đâu     | LEV-003d (#121, Codex preflight 58009e4)                                                                                                                                                           |
| Cách kiểm | Sau khi giải xung đột trong `package.json` hoặc `pnpm-lock.yaml`: `pnpm install` (không sửa tay), rồi `pnpm install --frozen-lockfile` ở máy trước khi push; không ghi CHỜ REVIEW khi CI chưa xanh |
