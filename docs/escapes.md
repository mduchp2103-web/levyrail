# Sổ lỗi lọt (R5, docs/WORKING_AGREEMENT.md §4a)

## Lỗi lọt vào `main`

Mỗi lỗi phát hiện **sau** khi merge (smoke, review sau, test sau, founder báo) ghi một dòng.
Mục checklist mới thêm vào `docs/review-checklist.md` trong cùng PR.

| Ngày       | PR gốc    | Lỗi                                        | Nguyên nhân                                                | Test mới                               | Mục checklist mới |
| ---------- | --------- | ------------------------------------------ | ---------------------------------------------------------- | -------------------------------------- | ----------------- |
| 25/11/2026 | #77, #102 | `main` đỏ: ESLint hết heap 4 GB (exit 134) | lint có type trên cả repo lớn dần; CI không cảnh báo trước | CI `pnpm lint` (sửa ở #116: heap 8 GB) | — (hạ tầng)       |

## Mẫu lỗi đã bắt trong review

Lỗi đã bị bắt **trước** khi merge. Mục 10 của checklist kiểm từng mẫu trên mọi diff liên quan.

| Mẫu                                                              | Ở đâu                               | Cách kiểm                                                                                   |
| ---------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------- |
| Đọc thấy bản nháp còn nguyên mà coi là "chưa ghi" → đăng hai lần | LEV-003a reconcile                  | Lần ghi đang giữ: bản nháp chưa đổi vẫn phải là UNKNOWN, không suy ra FAILED rồi gửi lại    |
| Worker mất lease vẫn ghi được                                    | LEV-003a (#92, test đối kháng #105) | Kiểm lại claim ngay trước lệnh ghi; worker cũ không ghi gì                                  |
| Marker `postid-` giả trong HTML ngoài `<body>`                   | LEV-003c (#110)                     | Chỉ đọc class của phần tử `<body>` đã parse; comment, script, textarea, template không tính |
| Cancel tranh chấp với claim                                      | LEV-002b / LEV-003a                 | Cancel và claim khoá cùng dòng; chỉ một bên thắng                                           |
| Hết hạn rồi bị rollback                                          | LEV-002b                            | Trạng thái EXPIRED commit trước khi trả 409; không nằm trong giao dịch bị huỷ               |
| Agent cùng org đọc được action của agent khác                    | LEV-002b                            | Lọc theo agent của key; trả 404 chung                                                       |
| Request bị chụp lại sau một lệnh `await`                         | LEV-004a (#115)                     | Chụp đầu vào trước mọi `await`; đếm, lưu và gửi cùng một bản                                |
| Lease ngắn hơn hạn thật của adapter                              | LEV-003d (#121)                     | Kiểm lease với hạn dài nhất thực sự chạy, không chỉ giá trị cấu hình                        |
| ESLint hết heap                                                  | #116                                | Lint toàn repo phải chạy được trong CI trước khi merge PR lớn                               |
