# Sửa test đã có, được phép (luật 9)

Mục 12 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 1/12/2026                                                                                                                                                                                                                              |
| PR, commit         | #477, `a8f7140`                                                                                                                                                                                                                        |
| Cho phép           | #278 1/12 03:12 (C7)                                                                                                                                                                                                                   |
| Test               | `infra/test/roles-report.pg.test.ts` › "a group role as a member of the other group is a finding", "a group that is itself a member of another role is a finding"                                                                      |
| Thay đổi           | `GRANT … TO levyrail_auth` + `try/finally REVOKE` trên kết nối riêng → helper `failuresIn(setup)`: `begin`, `GRANT`, báo cáo trên cùng kết nối, `rollback` (thành viên không bao giờ thấy được từ gói khác); thêm ca chứng minh cô lập |
| Đối chiếu của cổng | C6: 1 file, +44/−14; hai regex `levyrail_auth is a member of …` và `mine(...)` giữ nguyên; đột biến bỏ `begin`/`rollback` → ca mới đỏ; 15/15 xanh trên PostgreSQL 17 ✅                                                                |
