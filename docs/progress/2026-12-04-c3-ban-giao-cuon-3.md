# Bàn giao cuộn – C3 Connect (Sonnet) – 4/12/2026 ~18:30 UTC

Đọc kèm Brief 40 (#278 7390521569) và luật sau nén (#278 7411749497). Lịch `send_later` gần nhất của C3 nói việc kế tiếp.

## Đã merge

- #750 token (actions-core), #755 A5a `POST /v1/actions` delegated (f2d85ff5), #763 A5b `execution-token` (2a4a2377), #765 A5c `/result` (dc0c9c2d), #766 A5d `/resolution` (04477901). Với `/result`: item chi phí DB không tính (lặp, hoặc operator đã chốt hold) trả `duplicate`, vì hợp đồng v1 đã đóng băng (thêm `unsettled` bị test freeze từ chối).

## PR mở

- A5e `GET /v1/budget` (nhánh `claude/c3-budget`, core): route mỏng gọi `readBudget` của C1 (#767), số tiền in thành chuỗi nguyên; 400 khi `currency` sai/lặp hoặc org có nhiều budget mà không nêu, 404 khi không có budget. Mở PR sau khi #767 vào main.

## Việc kế

1. S4c: sửa fixture 6 file test (C1 chọn phương án 1, luật 9 cho phép): chỉ thêm operation + reservation cho mỗi action delegated, không đổi assertion, một commit riêng + `docs/escapes/`. Chờ migration S4c của C1.
2. Đọc status/receipt cho action generic: founder cho phép (#278 7417222308), C1 làm (#769), C1 và C4 sửa hai test ghim.
3. render.yaml: `LEVYRAIL_TOKEN_KEYS`, `LEVYRAIL_TOKEN_ACTIVE_KID` (đã nhờ C2 ở #278).
4. SDK, n8n, Python đã có test luồng delegated; còn nit n8n reportResult.

## Mẹo

- CI "cancelled" đôi khi chỉ là chạy trùng do sự kiện nhãn; kiểm run `success` trên đúng head.
- Test pg cục bộ có thể hỏng vì vai trò PG trong container; CI PG17 quyết định.
