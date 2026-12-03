# Sửa test đã có, được phép (luật 9)

Mục 22 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 2/12/2026                                                                                                                                                                                               |
| PR, commit         | #594, `7eadf6d`                                                                                                                                                                                         |
| Cho phép           | #278 2/12 08:34 mục 2 (C3)                                                                                                                                                                              |
| Test               | `tests/contract/api-schemas.test.ts` › tiền của estimate và `cost.items`; `tests/contract/openapi-review.test.ts` › "are exactly these paths"                                                           |
| Thay đổi           | B1: `"9".repeat(30)` → `"9223372036854775807"` (vẫn nhận) + hai khẳng định từ chối `"9223372036854775808"`; B3/N9: thêm `ProposeGenericActionResponse.snapshot_schema`, `ActionReceiptV1.policy.reason` |
| Đối chiếu của cổng | C4: 2 file, +5/−1, diff cả PR trùng commit; không assertion nào khác đổi ✅                                                                                                                             |
