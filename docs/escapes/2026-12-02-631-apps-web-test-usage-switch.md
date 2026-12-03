# Sửa test đã có, được phép (luật 9)

Mục 25 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| Ngày               | 2/12/2026                                                                                                |
| PR, commit         | #631, `4fc92b1`                                                                                          |
| Cho phép           | #278 2/12 (founder, luật 9)                                                                              |
| Test               | `apps/web/test/usage-switch.test.tsx` dòng 33 (hằng số `OFF`, 5 ca kill switch)                          |
| Thay đổi           | câu `OFF` bỏ vế "proposals and execution tokens are accepted" (quota hết hay khoá tài khoản vẫn từ chối) |
| Đối chiếu của cổng | C6 đối chiếu: 1 file, +1/−1; không `expect` nào đổi                                                      |
