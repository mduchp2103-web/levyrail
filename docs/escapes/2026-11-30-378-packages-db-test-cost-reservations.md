# Sửa test đã có, được phép (luật 9)

Mục 2 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------- |
| Ngày               | 30/11/2026                                                                                                     |
| PR, commit         | #378, `f486179`                                                                                                |
| Cho phép           | #278 câu 5 (C1)                                                                                                |
| Test               | `packages/db/test/cost-reservations.pg.test.ts` › "a hold that expires while waiting…"                         |
| Thay đổi           | +1 dòng `attempt.catch(() => undefined)` ngay sau khi tạo promise (lời từ chối không còn "unhandled")          |
| Đối chiếu của cổng | C4: 1 file, +1/−0; `expectDbError(attempt, /expires in the future/)` giữ nguyên, vẫn đỏ nếu lệnh thành công ✅ |
