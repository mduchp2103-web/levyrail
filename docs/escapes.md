# Sổ lỗi lọt (R5, docs/WORKING_AGREEMENT.md §4a)

Từ 03/12/2026 (#278, Điều phối): **một file mỗi mục** trong thư mục [`docs/escapes/`](escapes/),
không còn bảng chung (mọi PR luật 9 cùng sửa một bảng nên luôn xung đột). Ghi mục mới bằng một
file mới, đúng các cột của loại mục đó (xem file cùng loại có sẵn); không sửa file của mục khác.
Các dòng cũ của ba bảng được chuyển nguyên văn, mỗi dòng một file.

## Lỗi lọt vào `main`

Mỗi lỗi phát hiện **sau** khi merge (smoke, review sau, test sau, founder báo) ghi một dòng.
Mục checklist mới thêm vào `docs/review-checklist.md` trong cùng PR.

Mỗi mục một file `docs/escapes/<YYYY-MM-DD>-<PR>-<slug>.md` với các cột: Ngày, PR gốc, Lỗi, Nguyên nhân, Test mới, Mục checklist mới.

## Mẫu lỗi đã bắt trong review

Lỗi đã bị bắt **trước** khi merge. Mục 10 của checklist kiểm từng mẫu trên mọi diff liên quan.

Mỗi mẫu một file `docs/escapes/mau-<NN>-<slug>.md` (NN tăng dần) với các cột: Mẫu, Ở đâu, Cách kiểm.

## Sửa test đã có, được phép (luật 9)

Mỗi lần founder hoặc reviewer cho phép sửa một test đã merge (quyết định #278, 30/11 08:30: chỉ đúng
dòng đã nêu, commit riêng, không đổi assertion), cổng (C4/C6) đối chiếu từng dòng và ghi ở đây.

Mỗi lần một file `docs/escapes/<YYYY-MM-DD>-<PR>-<slug>.md` với các cột: Ngày, PR và commit, Cho phép, Test, Thay đổi, Đối chiếu của cổng.
