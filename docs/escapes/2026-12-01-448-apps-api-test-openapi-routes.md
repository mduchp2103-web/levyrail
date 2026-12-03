# Sửa test đã có, được phép (luật 9)

Mục 11 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Ngày               | 1/12/2026                                                                                                                                  |
| PR, commit         | #448, `31e3c15`                                                                                                                            |
| Cho phép           | #278 câu 9 (C3)                                                                                                                            |
| Test               | `apps/api/test/openapi-routes.test.ts` › "every /v1 route is documented…"                                                                  |
| Thay đổi           | `routes == documented` → hai chiều: mọi route có tài liệu (giữ); mọi thao tác không `planned` có route                                     |
| Đối chiếu của cổng | C4: 1 file, +21/−8, diff cả PR trùng commit; chỉ nới cho `x-levyrail-status: planned` ✅. Note: chưa bắt thao tác `planned` mà đã có route |
