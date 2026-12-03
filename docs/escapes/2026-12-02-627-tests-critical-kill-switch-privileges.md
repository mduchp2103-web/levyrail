# Sửa test đã có, được phép (luật 9)

Mục 27 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 2/12/2026                                                                                                                                   |
| PR, commit         | #627, `8235642`                                                                                                                             |
| Cho phép           | Founder xác nhận trực tiếp trong phiên C4, 2/12 (C4)                                                                                        |
| Test               | `tests/critical/kill-switch-privileges.test.ts` (ghim hàm công tắc)                                                                         |
| Thay đổi           | Thêm `"kill_switch_state"` vào `FUNCTIONS` và `"kill_switch_state(uuid)"` vào `APP_MAY_RUN` (hàm đọc trạng thái của 0042, tenant được chạy) |
| Đối chiếu của cổng | Người đối chiếu: C6. C4: 1 file, +2/−0; không khẳng định nào bỏ/nới; tên ca vẫn nói "the two" (nay ba hàm), để nguyên cho bản sửa tối thiểu |
