# Sửa test đã có, được phép (luật 9)

Mục 28 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 2/12/2026                                                                                                                                                                                                                                             |
| PR, commit         | #651, `30372c0`                                                                                                                                                                                                                                       |
| Cho phép           | #278 2/12 (founder, luật 9) (C3)                                                                                                                                                                                                                      |
| Test               | `tests/contract/vectors/retry.json` › "no retries left is said before the method rule"; `packages/sdk-ts/test/retry.test.ts` › "stops when the retries are used up"                                                                                   |
| Thay đổi           | N1 của C4 (#635): `retry.ts` kiểm an toàn (`not_safe_to_resend`) trước số lần (`no_retries_left`). Ca `POST` không khoá, 5 lần đã làm > 2 cho phép: `no_retries_left` → `not_safe_to_resend`; dòng cùng ca ở test đơn vị đổi theo. Ca khác giữ nguyên |
| Đối chiếu của cổng | (C4 đối chiếu)                                                                                                                                                                                                                                        |
