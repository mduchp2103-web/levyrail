# Lỗi lọt vào `main`

Mục 2 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột               | Nội dung                                                                                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày              | 26/11/2026                                                                                                                                                 |
| PR gốc            | quy trình (phiên 7)                                                                                                                                        |
| Lỗi               | Không thấy 4 review của Codex (#128, #127, #131, #121) suốt nhiều giờ; báo founder là "đang chờ Codex" sai sự thật                                         |
| Nguyên nhân       | Bộ lọc theo `created_at >` một mốc giờ tự đoán (có mốc còn ở tương lai); hai agent đăng bằng **cùng một tài khoản GitHub** nên không lọc theo tác giả được |
| Test mới          | Không (quy trình) — lệnh kiểm mới trong `docs/WORKING_AGREEMENT.md` §4                                                                                     |
| Mục checklist mới | §10: "Đã đọc mọi comment bắt đầu bằng `Review of` trên PR và so SHA với head hiện tại?"                                                                    |
