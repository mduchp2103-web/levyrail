# Sửa test đã có, được phép (luật 9)

Mục 3 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| Ngày               | 30/11/2026                                                                                                 |
| PR, commit         | #407, `0bb9422`                                                                                            |
| Cho phép           | #278 10:00 điểm 5 (C1)                                                                                     |
| Test               | `packages/db/test/rate-limit-quota.pg.test.ts` › "counts hits in a window…"                                |
| Thay đổi           | +6 dòng: chờ sang đầu phút sau (đồng hồ database) nếu đang ở 10 giây cuối của phút, trước vòng năm lần gửi |
| Đối chiếu của cổng | C4: 1 file, +6/−0; `expect` giữ nguyên; chờ tối đa 11 s < `testTimeout` 30 s ✅                            |
