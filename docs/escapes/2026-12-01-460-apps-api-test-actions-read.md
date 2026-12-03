# Sửa test đã có, được phép (luật 9)

Mục 16 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 1/12/2026                                                                                                                                          |
| PR, commit         | #460, `41416d5`                                                                                                                                    |
| Cho phép           | #278 1/12 09:20 mục 1 (C1)                                                                                                                         |
| Test               | `apps/api/test/actions-read.test.ts` › receipt JSON                                                                                                |
| Thay đổi           | `ActionReceipt` → `ActionReceiptV1` (import, `safeParse`, `parse`); `verification` mong đợi thêm `planned_checks: ["rest_readback", "public_url"]` |
| Đối chiếu của cổng | C4: 1 file, +8/−4, diff cả PR trùng commit; khẳng định khác giữ nguyên ✅                                                                          |
