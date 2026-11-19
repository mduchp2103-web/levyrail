# 2026-11-19 – Ba Lan chạy thật và Obligation Engine

Phiên (3), brief 17. File này ghi các quyết định của phiên; mỗi PR thêm một mục.

## 1. Phân xử Ba Lan (PR A)

- Lần A2 (`pl-2026-11-17-a2`) và lần B (`pl-2026-11-18-b`) lệch ở 12 câu. Phiên này chưa tạo lần
  trích xuất nào nên làm người phân xử, theo `knowledge/prompts/adjudicate.md` (`adjudicate-v2`).
- Kết quả: `knowledge/runs/PL/adjudication-pl-2026-11-19.yaml` – 6 câu chọn B, 3 câu chọn A, 3 câu
  trả lời mới (Q13, Q17, Q33), **không câu nào `unresolved`**.
- Trả lời mới được kiểm như một lần chạy: `pnpm knowledge:verify-run` nay nhận cả file phân xử
  (nhận ra qua khoá `adjudication_id`), kiểm câu hỏi có áp dụng, không trùng, và mỗi trả lời mới
  điền đủ `fields`, trích dẫn có nguyên văn trong bản chụp đã pin.
- Hai trích dẫn mới lấy từ trang biznes.gov.pl (nguồn bậc 2, đã pin): tên hệ thống VIES (Q13) và
  tên file JPK_V7M / JPK_V7K (Q33), vì luật VAT không gọi tên chúng.
- Mọi câu phân xử chỉ dựa vào bản chụp đã pin; **chưa có người duyệt chuyên môn**.

## 2. Hồ sơ, RulePack và kích hoạt Ba Lan (PR B)

- `pnpm knowledge:build-profile PL --runs pl-2026-11-17-a2 pl-2026-11-18-b --adjudication
knowledge/runs/PL/adjudication-pl-2026-11-19.yaml` → `knowledge/profiles/PL/2026-11-19.1.yaml`:
  37 câu trả lời, 5 câu mở (Q14, Q30, Q36, Q37, Q42 – cả hai lần đều `not_found`).
- **Thứ tự đúng là build → activate → compile**: bộ biên dịch ghi trạng thái của hồ sơ vào
  `meta.status`, và file RulePack không bao giờ bị ghi đè, nên biên dịch trước khi kích hoạt sẽ
  khoá phiên bản ở `draft`. RulePack `knowledge/rulepacks/PL/2026-11-19.1.json`, biên dịch hai lần
  cùng `content_hash` `3af8add9…ba390`.
- **Câu mở trong hồ sơ `active`.** Luật kích hoạt (2026-11-17, mục 5) đòi đủ mọi câu. Brief 17 lại
  đòi kích hoạt Ba Lan và để câu `not_found` ở cả hai lần thành `needs_review`. Để không nới luật
  mặc định (và không sửa test hiện có), thêm lựa chọn **tường minh** `knowledge:activate <hồ sơ>
--accept-open`: chỉ chấp nhận câu mở đã "chốt" (`kind: not_found` hoặc `unresolved`), không bao
  giờ câu còn chờ phân xử (`pending`); hồ sơ ghi `open_questions_accepted: true` để
  `knowledge:validate` hiểu. Mỗi câu mở trong hồ sơ nay có `kind`.
- **Kiểm hồ sơ theo `fields`**: từ extract-v2, `value` là câu trả lời bằng chữ; hồ sơ được kiểm
  bằng `fields` (như `verify-run`), không còn đòi `value` đúng `answer_type`.
- **Quản trị**: kích hoạt với ghi chú "hai lần trích xuất độc lập + phân xử; **chưa có người duyệt
  chuyên môn**" (founder quyết định không có cố vấn thuế trong lúc build). Trường riêng
  `meta.review` sẽ có ở PR E.
- **Câu hỏi cho founder – `evidence.accepted`**: cả hai lần đều ghi danh sách bằng chứng có `other`
  vì Điều 24f QĐ 282/2011 là danh sách mở ("in particular", điểm (f) "other commercially relevant
  information"). Quyết định 2026-11-17 mục 7 và test hiện có biên dịch mọi danh sách chứa `other`
  thành `needs_review`, nên **mọi giao dịch B2C có nơi cung cấp xác định qua gói Ba Lan đều trả
  `needs_review`** (`RULE_VALUE_NEEDS_REVIEW:PL.evidence.accepted`). Tôi không đổi bộ biên dịch
  (luật 6). Đề xuất: với riêng trường này, `other` là một loại bằng chứng hợp lệ (trùng kiểu
  `other` trong `EVIDENCE_KINDS` của máy thuế), nên biên dịch thành `ok`; nhưng các danh sách khác
  (ví dụ `tax.digital_reduced_rate_items`, nơi `other` che một thuế suất 8 % khác) phải giữ
  `needs_review`. Cần founder đồng ý trước khi làm.
- **`knowledge:validate` kiểm hồ sơ chỉ khi catalog nguồn hợp lệ.** Hồ sơ trích dẫn nguồn trong
  catalog; với catalog hỏng, mọi trích dẫn bị báo "unknown source", che mất lỗi thật. Test
  "reports problems with file and field" (viết khi repo chưa có hồ sơ nào) nhờ đó vẫn đúng như cũ;
  test không bị sửa.
