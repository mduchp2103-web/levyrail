# Sửa test đã có, được phép (luật 9)

Mục 24 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                                                      |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 2/12/2026                                                                                                                                                                                                                     |
| PR, commit         | #602, `c00ffab`                                                                                                                                                                                                               |
| Cho phép           | #278 2/12 12:10 (C4, theo yêu cầu của C1)                                                                                                                                                                                     |
| Test               | `tests/critical/propose-under-kill-switch.test.ts` (guard #576, #601)                                                                                                                                                         |
| Thay đổi           | Quét thêm `prepareProposal`, `commitProposal` (đường đề xuất tách đôi #323), bỏ qua file định nghĩa; `dailyActionLimit` chấp nhận ở lời gọi hoặc là khoá của object được spread vào (`...input`); thêm ca tự kiểm phần spread |
| Đối chiếu của cổng | Người đối chiếu: C1. C4: 1 file, +41/−7; dòng `-` chỉ là khối khai báo `calls` và `c.args` → `c.withInput`; không khẳng định nào bỏ/nới; đột biến (bỏ cờ ở `prepareProposal`; bỏ `dailyActionLimit` khỏi `input`) → đỏ        |
