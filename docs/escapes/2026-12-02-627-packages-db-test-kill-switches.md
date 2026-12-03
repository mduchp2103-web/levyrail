# Sửa test đã có, được phép (luật 9)

Mục 26 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 2/12/2026                                                                                                                                                                                      |
| PR, commit         | #627, `60b9006`                                                                                                                                                                                |
| Cho phép           | #278 2/12 7350546179 / 7350575169 mục 2 (C1)                                                                                                                                                   |
| Test               | `packages/db/test/kill-switches.pg.test.ts` › ca 2 (hình bị từ chối)                                                                                                                           |
| Thay đổi           | Bỏ đúng dòng `["org by the operator", …]`: 0042 cho operator ghi hàng `org` (khoá tài khoản). `api_key` của operator vẫn bị từ chối; hình được chấp nhận là ca 1 của `account-lock.pg.test.ts` |
| Đối chiếu của cổng | Người đối chiếu: C4 (review #627). 1 file, −1 dòng; không khẳng định nào khác đổi; ca mới khẳng định cả hai chiều                                                                              |
