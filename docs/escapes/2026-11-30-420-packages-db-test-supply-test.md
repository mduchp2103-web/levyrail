# Sửa test đã có, được phép (luật 9)

Mục 5 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| Ngày               | 30/11/2026                                                                                                |
| PR, commit         | #420, `fe7765a`                                                                                           |
| Cho phép           | #278 11:18 điểm 8 (C1)                                                                                    |
| Test               | `packages/db/test/supply.test.ts` › "property: random allocations and reversals never exceed the payment" |
| Thay đổi           | Tham số thứ ba `120_000` cho `it(...)` (+ 2 dòng comment); thuộc tính, bộ sinh, `numRuns: 15` giữ nguyên  |
| Đối chiếu của cổng | C4: 1 file, +3/−1; không assertion nào đổi ✅                                                             |
