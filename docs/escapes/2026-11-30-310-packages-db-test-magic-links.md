# Sửa test đã có, được phép (luật 9)

Mục 1 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| Ngày               | 30/11/2026                                                                                              |
| PR, commit         | #310, `302bcf9`                                                                                         |
| Cho phép           | #278 câu 3 (C1)                                                                                         |
| Test               | `packages/db/test/magic-links.pg.test.ts` › "levyrail_auth can do nothing else…"                        |
| Thay đổi           | +1 dòng vào danh sách mong đợi: `sign_in_with_magic_link(text,text,text,interval,integer,numeric,text)` |
| Đối chiếu của cổng | C4: 1 file, +1/−0; diff cả PR của file cũng chỉ dòng đó; `toEqual` và các khẳng định khác giữ nguyên ✅ |
