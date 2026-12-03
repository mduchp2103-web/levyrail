# Lỗi lọt vào `main`

Mục 3 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột               | Nội dung                                                                                                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày              | 26/11/2026                                                                                                                                                                       |
| PR gốc            | #121 (merge `main` vào nhánh)                                                                                                                                                    |
| Lỗi               | CI đỏ: `pnpm install --frozen-lockfile` thất bại (ERR_PNPM_OUTDATED_LOCKFILE)                                                                                                    |
| Nguyên nhân       | Lúc giải xung đột, `@levyrail/cms-wordpress` bị giữ ở cả `dependencies` lẫn `devDependencies`; tôi chạy frozen install nhưng chuyển output vào `/dev/null` và không đọc mã thoát |
| Test mới          | CI (frozen install)                                                                                                                                                              |
| Mục checklist mới | §9: sau mỗi lần merge hoặc đổi `package.json`, chạy `pnpm install --frozen-lockfile` và **đọc mã thoát** trước khi push                                                          |
