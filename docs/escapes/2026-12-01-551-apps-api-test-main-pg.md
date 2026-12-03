# Sửa test đã có, được phép (luật 9)

Mục 19 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ngày               | 1/12/2026                                                                                                                                                                                                          |
| PR, commit         | #551, `dc421e1`                                                                                                                                                                                                    |
| Cho phép           | C6 ở #551                                                                                                                                                                                                          |
| Test               | `apps/api/test/main.pg.test.ts` › "production with sign-ups off: session route live…", "production with sign-ups off: the verify route does not exist (404)"                                                       |
| Thay đổi           | Dữ liệu dựng: hai ca `production` chạy bằng login runtime thật (`create role … in role levyrail_app`, xoá ở `afterAll`) thay cho URL superuser, vì `main()` nay từ chối login đặc quyền ngoài `development` (#514) |
| Đối chiếu của cổng | C6: chỉ thêm `DATABASE_URL: runtimeUrl` vào env của hai ca và phần dựng/xoá role; không `expect` nào đổi ✅                                                                                                        |
