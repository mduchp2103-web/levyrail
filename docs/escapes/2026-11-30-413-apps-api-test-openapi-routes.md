# Sửa test đã có, được phép (luật 9)

Mục 4 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                      |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 30/11/2026                                                                                                                                                                    |
| PR, commit         | #413, `2932d48`                                                                                                                                                               |
| Cho phép           | #278 08:30 điểm 1 (C1)                                                                                                                                                        |
| Test               | `apps/api/test/openapi-routes.test.ts` › "an action route refuses a key holding every scope except the documented ones"                                                       |
| Thay đổi           | Một câu lệnh `const rest = API_KEY_SCOPES.filter(…)` loại thêm `policies:write`, `kill_switch:write` (database từ chối key agent mang chúng)                                  |
| Đối chiếu của cổng | C4: 1 file, +7/−1 (prettier ngắt dòng); diff cả PR của file trùng commit; không assertion nào đổi ✅. Note: route action không còn được thử với hai scope này (ca riêng ở A6) |
