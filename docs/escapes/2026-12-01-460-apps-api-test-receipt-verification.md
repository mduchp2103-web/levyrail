# Sửa test đã có, được phép (luật 9)

Mục 17 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 1/12/2026                                                                                                                                                                                                                                               |
| PR, commit         | #460, `e11f763`                                                                                                                                                                                                                                         |
| Cho phép           | #278 1/12 09:20 mục 1 (C1)                                                                                                                                                                                                                              |
| Test               | `apps/api/test/receipt-verification.test.ts` › 4 ca (trước verification, rows của lần verification cuối, hai site, route level)                                                                                                                         |
| Thay đổi           | Parse bằng `ActionReceiptV1`; thêm `planned_checks`; helper dựng dữ liệu qua `claimJobs` → `beginDispatch` → `recordDispatchOutcome` và job `verify` thật, bằng chứng `pass` hợp lệ thay cho chèn thô; `evidence` mong đợi đổi theo bằng chứng được lưu |
| Đối chiếu của cổng | C4: 1 file, +86/−33, diff cả PR trùng commit; 3 dòng `expect` bị thay đúng 3 chỗ; ca bằng chứng xấu không đổi; không ca nào yếu đi ✅                                                                                                                   |
