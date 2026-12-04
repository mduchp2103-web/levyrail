# Sửa test đã có, được phép (luật 9)

| Cột                | Nội dung                                                                                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ngày               | 4/12/2026                                                                                                                                                                                                    |
| PR, commit         | #755, commit riêng "[C3] A5a: POST /v1/actions leaves the planned exceptions of routes.test.ts"                                                                                                              |
| Cho phép           | Founder, 4/12 02:11 Warsaw (#278, comment 7397565544, điều phối ghi thay)                                                                                                                                    |
| Test               | `tests/contract/routes.test.ts`, "have no route for a planned operation, except those listed…"                                                                                                               |
| Thay đổi           | Xoá đúng dòng ngoại lệ `["POST /v1/actions", …]` và sửa chú thích trên nó: thao tác này đã là `implemented` (route generic chạy), test tự ghi "an exception that stopped being one is removed from the list" |
| Đối chiếu của cổng | C4 đối chiếu khi duyệt #755: 1 file test, 1 dòng ngoại lệ bỏ + chú thích; không khẳng định nào bỏ/nới                                                                                                        |
