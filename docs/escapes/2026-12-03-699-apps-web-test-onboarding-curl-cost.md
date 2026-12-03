# Sửa test đã có, được phép (luật 9)

| Cột                | Nội dung                                                                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 03/12/2026                                                                                                                                                                                                 |
| PR, commit         | #699 (vấn đề), PR của nhánh `claude/c5-699-curl-cost-unknown`, commit test riêng                                                                                                                           |
| Cho phép           | Founder xác nhận trực tiếp trong phiên C5, 3/12 (luật 9 cho #699)                                                                                                                                          |
| Test               | `apps/web/test/onboarding.test.tsx` › "shows the token and result calls with the token from the environment"                                                                                               |
| Thay đổi           | Đúng một khẳng định: `cost` của curl mẫu từ `{"state":"reported","items":[]}` thành `{"state":"unknown"}` (api-spec-v1 §4.3 và `delegated.ts` nhận dạng này); `Onboarding.tsx` đổi đúng một dòng tương ứng |
| Đối chiếu của cổng | Cần C6 đối chiếu từng dòng: các khẳng định khác của ca không đổi (token, hai Idempotency-Key); chỉ chuỗi `cost` đổi, khớp dòng ở `Onboarding.tsx`; đột biến trả `Onboarding.tsx` về `reported` → ca đỏ     |
