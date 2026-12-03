# Sửa test đã có, được phép (luật 9)

Mục 10 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 1/12/2026                                                                                                                        |
| PR, commit         | #448, `73f5d23`                                                                                                                  |
| Cho phép           | #278 câu 9 (C3)                                                                                                                  |
| Test               | `apps/api/test/base-routes.test.ts` › route lưu trữ không có trong tài liệu                                                      |
| Thay đổi           | mẫu `receipts\/\{` → `\/v1\/receipts\/\{` (đường biên lai công khai `/public/receipts/{…}` của LEV-014 không phải route lưu trữ) |
| Đối chiếu của cổng | C4: 1 file, +1/−1, diff cả PR trùng commit; `quote`, `jwks`, `connectors`, `/v1/receipts/{…}` vẫn bị bắt ✅                      |
