# Sửa test đã có, được phép (luật 9)

Mục 8 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 30/11/2026                                                                                                                               |
| PR, commit         | #424, `ed31b57`                                                                                                                          |
| Cho phép           | #278 10:00 điểm 1 (C2)                                                                                                                   |
| Test               | `apps/api/test/auth/config.test.ts` › "outside development the fake and console senders and the fake human check are refused"            |
| Thay đổi           | Tách thành ca production (giữ ba lời từ chối) và ca staging (chỉ còn từ chối `console`) theo ADR-005 §8 mục 2; thêm ca staging nhận fake |
| Đối chiếu của cổng | C4: lời từ chối production và console-staging giữ nguyên; bỏ đúng hai lời từ chối fake ở staging mà ADR cho phép ✅                      |
