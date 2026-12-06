# Bàn giao cuộn – C3 Connect (Sonnet) – 5/12/2026 ~22:20 UTC

Đọc kèm Brief 40 (#278 7390521569), luật sau nén (7411749497), chỉ thị 7446024805, và bản cuộn 3 (`2026-12-04-c3-ban-giao-cuon-3.md`).

## Đã merge (từ cuộn 3)

#787 #790 #794 #792 #796 #797 #799 #800 (tính năng 1 connector + hợp đồng), #803 (mock Stripe), #804 (ví dụ `stripe.refund` TS+Python + docs), #806 (spec F2 `docs/debut/f2-chat-approval-spec.md`, main 6572e11f). C1 đã merge #805 (migration 0059 `connector_accounts`).

## Đang làm

- Nhánh cục bộ + đẩy lên `claude/c3-notify` (chưa PR): `packages/notify` THUẦN (không DB, không mạng): `buildApprovalMessage` theo bảng §3 (nút chỉ khi mọi trường quyết định hiển thị đủ, loại khác "Open in dashboard"), `renderTelegram`/`renderSlack`, `parseTelegramCallbackData`/`parseSlackAction`, `formatMicros` (chính xác), `verifyTelegramSecret`, `verifySlackSignature` (v0, 5 phút), `signSlackBody` (cho fake). 28 test xanh, tsc + eslint + prettier sạch. CHỈ MỞ PR sau khi D1–D5 (#278 7446464749) có trả lời hoặc ghi rõ dùng đề xuất; non-core (không migration/contract) nhưng đụng `pnpm-lock.yaml` → carry check.
- Còn thiếu cho gói: fake server Telegram/Slack (nhận body, kiểm form) nếu cần cho test của C1; `approval.channel` D3 là việc contract (receipt, sau khi D3 chốt).

## Việc kế

1. Chờ D1/D2/D3/D5 trên #278; C4 duyệt spec; C1 đọc §5 (record_anomaly, bảng giao tin, resolve_chat_press).
2. F3/F5 mục 7 contract/OpenAPI + api-spec khi C1 đăng hình dạng read (#789); code sau staging 7/12.
3. Nit n8n reportResult; docs `LEVYRAIL_EXECUTION_TOKEN_TTL_SECONDS`; fixtures S4c trước 10/1/2027.
