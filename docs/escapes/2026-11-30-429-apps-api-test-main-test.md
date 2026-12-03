# Sửa test đã có, được phép (luật 9)

Mục 9 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 30/11/2026                                                                                                                                                        |
| PR, commit         | #429, `1efce85`                                                                                                                                                   |
| Cho phép           | C4 ở #429 (`9fc979e`)                                                                                                                                             |
| Test               | `apps/api/test/main.test.ts` › "starts, answers /health without touching the database, and closes"                                                                |
| Thay đổi           | env `{ ...good, PORT: "0" }` → `{ ...good, ...DEPLOYED, PORT: "0" }`: bốn biến production nay bắt buộc (hai secret, proxy hops, `LEVYRAIL_SIGNUPS_ENABLED=false`) |
| Đối chiếu của cổng | C4: dòng `-` của file chỉ là dòng env và import; không `expect` nào đổi; vẫn `production`, database vẫn không tới được ✅                                         |
