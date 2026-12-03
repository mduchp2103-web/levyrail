# Sửa test đã có, được phép (luật 9)

Mục 33 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 2/12/2026                                                                                                                                                                                                                                                   |
| PR, commit         | (PR #207), `0c878bc`                                                                                                                                                                                                                                        |
| Cho phép           | Founder gõ trực tiếp trong tab C1, 2/12 (luật 9; đề xuất #278 7357701045) (C1)                                                                                                                                                                              |
| Test               | `packages/db/test/api.test.ts` (9 dòng: 42, 47, 51, 65, 74, 75, 82, 83, 90), `packages/db/test/api.pg.test.ts` (3 dòng: 37, 46, 54)                                                                                                                         |
| Thay đổi           | Chỉ đổi chuỗi scope thời thuế thành scope hiện hành: `quotes:write`/`events:write` → `actions:write`, `quotes:bind` → `actions:read` (0047 không cho key mới mang scope thuế, #207). Không khẳng định nào đổi; dòng 47 mong đợi đúng scope đã tạo ở dòng 42 |
| Đối chiếu của cổng | (C4 đối chiếu) C1: 2 file, +12/−12                                                                                                                                                                                                                          |
