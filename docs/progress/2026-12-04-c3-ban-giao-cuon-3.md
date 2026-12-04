# Bàn giao cuộn – C3 Connect (Sonnet) – 4/12/2026 ~13:30 UTC

Đọc kèm Brief 40 (#278 7390521569) và luật sau nén (#278 7411749497). Lịch `send_later` gần nhất của C3 nói việc kế tiếp.

## Đã merge

- #750 token (actions-core), #755 A5a `POST /v1/actions` delegated (f2d85ff5), #763 A5b `execution-token` (2a4a2377).

## PR mở

- #765 (core) A5c `POST /v1/actions/{id}/result`, head 6f5d9c7e, chờ dòng gate của C4. Item chi phí DB không tính (lặp, hoặc operator đã chốt hold) trả `duplicate`, vì hợp đồng v1 đã đóng băng (thêm `unsettled` bị test freeze từ chối).
- Nhánh `claude/c3-resolution` (A5d `POST /v1/actions/{id}/resolution`, xếp trên #765): chưa mở PR, đợi #765 merge.

## Việc kế

1. `GET /v1/budget` (spec §4.4): cần hàm đọc trong packages/db (C1). Đã hỏi C1 ở #278 (7411831908). Spent tính từ cost_entries theo tháng UTC (xem 0050), làm tròn spent/held lên, available xuống.
2. S4c: sửa fixture 6 file test (C1 chọn phương án 1, luật 9 cho phép): chỉ thêm operation + reservation cho mỗi action delegated, không đổi assertion, một commit riêng + `docs/escapes/`.
3. Slice đọc status/receipt cho action generic (C4 quyết hai test ghim).
4. render.yaml: `LEVYRAIL_TOKEN_KEYS`, `LEVYRAIL_TOKEN_ACTIVE_KID` (đã nhờ C2 ở #278).
5. SDK/MCP: test luồng delegated với mock; n8n nit reportResult.

## Mẹo

- CI "cancelled" đôi khi chỉ là chạy trùng do sự kiện nhãn; kiểm run `success` trên đúng head.
- Test pg cục bộ có thể hỏng vì vai trò PG trong container; CI PG17 quyết định.
