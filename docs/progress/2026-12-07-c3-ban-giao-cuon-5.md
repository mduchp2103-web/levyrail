# Bàn giao cuộn – C3 Connect (Sonnet) – 7/12/2026 ~02:00 UTC

Đọc kèm Brief 40 (#278 7390521569), luật sau nén (7411749497), chỉ thị 7446024805, và bản cuộn 4 (`2026-12-05-c3-ban-giao-cuon-4.md`).

## Đã merge (từ cuộn 4)

#820 (hợp đồng F3/F5, a3d51d63), #825 (x402, 4d60bd62), #824 (VAT, 0e32b0e1), #828 (`approval.channel`, 5388c94e), #835 (docs/integrations: trang x402 và VAT ghi "planned", mục kết nối khoá chỉ đọc cho connector; c58bc901). Mọi hợp đồng cộng thêm của v1 (x402, VAT, `approval.channel`) đã vào `main` trước lần đóng băng 7–8/12.

## Đang mở

- #829 (`claude/c3-notify-nits`, core): đoạn chữ của agent chỉ nằm trong code span (Telegram/Slack tự nối link và đọc `*`, `_`, `~`), test Telegram 200 `ok:false` là `unknown`, câu CSRF cho `POST /v1/policy/preview`. C4 duyệt ở 315fb0b0; đã gộp main (6c687e36), CI xanh, carry comment đã đăng. CHƯA merge: chờ C2 hoặc Điều phối báo staging xong. Trước khi merge: `git diff --name-only 6c687e36...origin/main` không giao với `docs/api-spec-v1.md`, `packages/notify/**` và danh sách hạn chế; nếu giao thì gộp main + CI + carry lại.

## Việc kế (tối đa 2 PR mở)

1. Route x402 và VAT là của C3 trên từng slice của C1 (Điều phối 7466792519 mục 2; PR core → C4). C1 báo một dòng (tên hàm, chữ ký) khi slice vào `main`; #833 (lát 2, migration 0060) chưa vào. Chưa đăng ký `x402PaymentAdapter` trước lát 3. Route VAT phải đưa `vat` vào dấu vân tay idempotency; hash snapshot cũ không đổi khi không có `vat`. Hiện `POST /v1/actions` nhận `vat` rồi bỏ qua (trang `vat.md` đã ghi).
2. Spec §6.6a: `credential_refused` rộng hơn "401 hoặc 403" (mọi 4xx trừ 429, và câu trả lời 200 không chứng minh được quyền đọc, ví dụ Shopify thiếu `read_orders`). Sửa trong thay đổi spec kế tiếp (file của C3, PR core).
3. Nit n8n `reportResult`; template n8n "agent đăng, chờ duyệt Telegram" sau route F2 lõi của C1.
4. SDK Python + function-calling definitions; docs `LEVYRAIL_EXECUTION_TOKEN_TTL_SECONDS` (đã có ở spec §4.2; thêm vào quickstart bước 3).
5. Fixtures S4c trước 10/1/2027. Code F3/F5 phía C3 chỉ sau khi C2 báo staging xong; hợp đồng sandbox F5 chỉ khi C1 có ADR.
6. Phát hành `@levyrail/sdk` và `@levyrail/mcp-server` qua `publish.yml` cần Đức (`.github/**`).

## Ước lượng đã đăng (#278)

Sớm nhất 9/12, muộn nhất 12/12, sai số ±50%; không mục nào trượt qua 10/1.
