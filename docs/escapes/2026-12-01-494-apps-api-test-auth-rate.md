# Sửa test đã có, được phép (luật 9)

Mục 14 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 1/12/2026                                                                                                                                                                               |
| PR, commit         | #494, `ec01600`                                                                                                                                                                         |
| Cho phép           | #278 1/12 03:00 mục 1 (C2)                                                                                                                                                              |
| Test               | `apps/api/test/auth/rate-limit.test.ts`, `apps/api/test/auth/session-credential.test.ts` (`beforeEach`)                                                                                 |
| Thay đổi           | +1 dòng `await awaitSafeWindow()` mỗi file + helper mới `apps/api/test/auth/window-guard.ts`: ở 10 giây cuối của phút thì chờ sang phút sau (cửa sổ cố định của `rate_limit_hit`, 0029) |
| Đối chiếu của cổng | C6: 3 file, +13/−0; không `expect` nào đổi, không mã sản phẩm; chờ ≤ 11 s < `hookTimeout` 60 s; không fake timers; 26/26 xanh ✅                                                        |
