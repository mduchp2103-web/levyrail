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
