# Sửa test đã có, được phép (luật 9)

Mục 18 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 1/12/2026                                                                                                                                                                                     |
| PR, commit         | #528, `625a4e4`                                                                                                                                                                               |
| Cho phép           | C6 ở #518 (nit) và #528                                                                                                                                                                       |
| Test               | `apps/api/test/auth/magic-link-verify.test.ts` › "a good token creates the account and a session…"; `apps/api/test/auth/config.test.ts` › "the sign-up throttle and the sample budget limit…" |
| Thay đổi           | +2 dòng: import `VerifyResponse` và `expect(VerifyResponse.safeParse(body).success).toBe(true)` ở ca 200; một dòng chú thích đổi chữ ("Read as a bigint from the digits, never rounded")      |
| Đối chiếu của cổng | C6: chỉ thêm khẳng định theo hợp đồng và đổi chú thích; không `expect` nào bị bỏ hay nới; không ở commit riêng (chung `625a4e4`), chấp nhận ✅                                                |
