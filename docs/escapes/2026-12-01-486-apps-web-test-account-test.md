# Sửa test đã có, được phép (luật 9)

Mục 15 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                       |
| ------------------ | ------------------------------------------------------------------------------ |
| Ngày               | 1/12/2026                                                                      |
| PR, commit         | #486, —                                                                        |
| Cho phép           | #278 1/12 09:20 mục 3 (C5)                                                     |
| Test               | `apps/web/test/account.test.ts`, `onboarding.test.tsx`, `receipt.test.tsx`     |
| Thay đổi           | Không dùng: C5 rút yêu cầu (7304227590), đổi mã để test đã merge giữ nguyên    |
| Đối chiếu của cổng | C6: `git diff origin/main...87840a4 -- apps/web/test` không có dòng `-` nào ✅ |
