# Sửa test đã có, được phép (luật 9)

Mục 6 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 30/11/2026                                                                                                                                                                                   |
| PR, commit         | #419, `816a604`                                                                                                                                                                              |
| Cho phép           | #278 10:00 điểm 6 (C7)                                                                                                                                                                       |
| Test               | 6 file: `apps/migrate/test/{auth-role,migrate,temporary}.pg.test.ts`, `infra/test/{drill,roles-report.pg,seed.pg}.test.ts` (`beforeAll`)                                                     |
| Thay đổi           | SQL tạo `levyrail_app`/`levyrail_auth`: `if not exists … then create role` → `begin create role … exception when duplicate_object or unique_violation then null; end;`, cùng thuộc tính role |
| Đối chiếu của cổng | C4: 6 file, +8/−16; chỉ câu SQL trong `beforeAll`, không `expect` nào đổi ✅                                                                                                                 |
