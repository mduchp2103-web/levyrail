# Sửa test đã có, được phép (luật 9)

| Cột                | Nội dung                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 3/12/2026                                                                                                                                                  |
| PR, commit         | #752, commit "LEV-012 S5a: list revoke_tokens_on_kill_switch in the kill switch catalogue"                                                                 |
| Cho phép           | Founder, 3/12 23:15 Warsaw (#278, comment 7393961968, điều phối ghi thay); C4, chủ `tests/critical` (#752, comment 7394073136)                             |
| Test               | `tests/critical/kill-switch-privileges.test.ts` (ghim hàm công tắc)                                                                                        |
| Thay đổi           | Thêm `"revoke_tokens_on_kill_switch"` vào `FUNCTIONS` (hàm trigger của 0052: bật công tắc thì thu hồi token còn sống; không role runtime nào được EXECUTE) |
| Đối chiếu của cổng | C4 đối chiếu khi duyệt #752: 1 file test, +1/−0; không khẳng định nào bỏ/nới                                                                               |
