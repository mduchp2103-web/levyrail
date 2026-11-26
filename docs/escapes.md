# Sổ lỗi lọt (R5, docs/WORKING_AGREEMENT.md §4a)

## Lỗi lọt vào `main`

Mỗi lỗi phát hiện **sau** khi merge (smoke, review sau, test sau, founder báo) ghi một dòng.
Mục checklist mới thêm vào `docs/review-checklist.md` trong cùng PR.

| Ngày       | PR gốc              | Lỗi                                                                                                                | Nguyên nhân                                                                                                                                                | Test mới                                                               | Mục checklist mới                                                                       |
| ---------- | ------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 25/11/2026 | #77, #102           | `main` đỏ: ESLint hết heap 4 GB (exit 134)                                                                         | lint có type trên cả repo lớn dần; CI không cảnh báo trước                                                                                                 | CI `pnpm lint` (sửa ở #116: heap 8 GB)                                 | — (hạ tầng)                                                                             |
| 26/11/2026 | quy trình (phiên 7) | Không thấy 4 review của Codex (#128, #127, #131, #121) suốt nhiều giờ; báo founder là "đang chờ Codex" sai sự thật | Bộ lọc theo `created_at >` một mốc giờ tự đoán (có mốc còn ở tương lai); hai agent đăng bằng **cùng một tài khoản GitHub** nên không lọc theo tác giả được | Không (quy trình) — lệnh kiểm mới trong `docs/WORKING_AGREEMENT.md` §4 | §10: "Đã đọc mọi comment bắt đầu bằng `Review of` trên PR và so SHA với head hiện tại?" |

## Mẫu lỗi đã bắt trong review

Lỗi đã bị bắt **trước** khi merge. Mục 10 của checklist kiểm từng mẫu trên mọi diff liên quan.

| Mẫu                                                                | Ở đâu                                        | Cách kiểm                                                                                                                     |
| ------------------------------------------------------------------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Đọc thấy bản nháp còn nguyên mà coi là "chưa ghi" → đăng hai lần   | LEV-003a reconcile                           | Lần ghi đang giữ: bản nháp chưa đổi vẫn phải là UNKNOWN, không suy ra FAILED rồi gửi lại                                      |
| Worker mất lease vẫn ghi được                                      | LEV-003a (#92, test đối kháng #105)          | Kiểm lại claim ngay trước lệnh ghi; worker cũ không ghi gì                                                                    |
| Marker `postid-` giả trong HTML ngoài `<body>`                     | LEV-003c (#110)                              | Chỉ đọc class của phần tử `<body>` đã parse; comment, script, textarea, template không tính                                   |
| Cancel tranh chấp với claim                                        | LEV-002b / LEV-003a                          | Cancel và claim khoá cùng dòng; chỉ một bên thắng                                                                             |
| Hết hạn rồi bị rollback                                            | LEV-002b                                     | Trạng thái EXPIRED commit trước khi trả 409; không nằm trong giao dịch bị huỷ                                                 |
| Agent cùng org đọc được action của agent khác                      | LEV-002b                                     | Lọc theo agent của key; trả 404 chung                                                                                         |
| Request bị chụp lại sau một lệnh `await`                           | LEV-004a (#115)                              | Chụp đầu vào trước mọi `await`; đếm, lưu và gửi cùng một bản                                                                  |
| Lease ngắn hơn hạn thật của adapter                                | LEV-003d (#121)                              | Kiểm lease với hạn dài nhất thực sự chạy, không chỉ giá trị cấu hình                                                          |
| ESLint hết heap                                                    | #116                                         | Lint toàn repo phải chạy được trong CI trước khi merge PR lớn                                                                 |
| Điều kiện trigger có NULL: `IF NOT (… = NULL)` không bao giờ raise | LEV-004b-1b (test của tác giả, trước review) | Trong plpgsql viết `IF (…) IS NOT TRUE`; so sánh có thể NULL dùng `IS NOT DISTINCT FROM`                                      |
| SDK HTTP tự đi theo redirect 307/308 → gửi lại POST                | LEV-004a-2 (subagent độc lập)                | Mọi lệnh gọi ghi ra ngoài đặt `redirect: "error"`; test đếm số lần server nhận                                                |
| Timeout chỉ phủ tới header, body treo mãi                          | LEV-004a-2 (subagent độc lập)                | Một AbortSignal cho cả header và body; test body dừng giữa chừng                                                              |
| Lease cấp cho cả batch, job cuối batch chạy khi lease gần hết      | LEV-003d (subagent độc lập)                  | Trước khi bắt đầu job, kiểm lease còn lại ≥ thời gian job cần                                                                 |
| Giữ chỗ không gắn với trần (giữ 0 đồng)                            | LEV-004b-1b (subagent độc lập)               | Trigger buộc `amount = cost_cap`; test với 0, 1, rất lớn                                                                      |
| Đối tượng "đã chuẩn bị" sửa được sau khi cấp                       | LEV-004a-2 (subagent độc lập)                | `Object.freeze` và so mọi trường với bản lưu riêng                                                                            |
| Phiên bản giá thêm được bậc sau khi đã dùng                        | LEV-004b-1a (subagent độc lập)               | Niêm phong theo giao dịch tạo phiên bản                                                                                       |
| Bỏ sót review vì lọc theo giờ hoặc theo tác giả                    | quy trình (phiên 7)                          | Tìm review theo **nội dung** (`Review of … at <SHA>`, `No blocking findings at`), không theo giờ hay tác giả; so SHA với head |
