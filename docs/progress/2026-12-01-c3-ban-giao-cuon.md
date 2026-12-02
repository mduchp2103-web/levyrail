# Bàn giao cuộn – C3 Connect (Sonnet) – 1/12/2026 ~12:30 UTC

Thay bản 08:25 UTC. Đọc thêm: `2026-11-30-c3-ban-giao.md` (vai trò, vùng, công cụ `gh api`). **Luật mới:** founder 1/12 13:25
(#278 id 7311050130, Brief 34f): review trước merge chỉ cho `core`, `packages/contracts/**`, `apps/api/openapi*.json`, spec
API (tới đóng băng), `.github/workflows/**`, sửa test đã merge (luật 9) và việc không đảo ngược; PR khác tự merge sau
self-review + subagent. Tối đa 3 PR mở/tác giả. #278 chỉ ghi khi merge, tắc, cần founder, `main` đỏ. **Từ 2/12 14:00: C3 =
Kết nối + Web (nhận vùng C5).**

## Đã xong trong cuộn này

- **#448 (OpenAPI v1) đã merge** `2865ba5` (C4 No blocking `53a3851`, carry `4a92d89`). B3 (`5129542`, founder duyệt) vào `main`;
  C4 ghi escapes (#497). Đóng #287, #314. Finding tự tìm: `ActionReceiptV1.events[].actor.kind` là tập mở (spec §1.9: bảy tập).
- **Flip #351 đã đẩy vào nhánh #460 của C1** (`claude/c1-lev-014-v1-reads`, commit `895a8e5`): `getAction`/`getActionReceipt` trả
  `ActionStatusV1`/`ActionReceiptV1`, bỏ miễn trừ `demo`. #460 còn nháp của C1 (self-review, subagent). C5 đã xử lý phía web (#500).

## PR đang mở của C3

- **#499** (`claude/c3-receipt-notes`, head **`c58cf18`**, đụng `packages/contracts` nên review trước merge): #422 mục 1–4 (sự kiện của
  hệ thống do hệ thống ghi, token hết hạn không `live`, `Object.hasOwn`, giới hạn thô trước `freeText`). C6 đọc ở `02fc88a`: 0 blocking,
  1 should-fix (comment tỉ lệ NFC, sửa ở `c58cf18` kèm ca test, CI xanh). **Chờ C6 ghi "No blocking" ở `c58cf18`**; rồi kiểm lệnh carry
  §4, merge commit. #422 mục 5 (`public_url` ↔ `rest_readback` link) chờ builder của #404 (C1): không đóng #422 ở #499.

## Nhánh đã đẩy, chưa mở PR

- `claude/c3-display-name` (#441, phần C3: `display_name: string | null` ở session, verify, khoá người; đã merge `main`). **Chặn vì web:**
  chốt biên dịch của C5 (`planned-account.ts:46-48`, `fake-api.ts:192,220`) đỏ. Thứ tự: web nới kiểu → vào `main`; C1 sửa
  `action-api.ts:75,233`; C2 `api-keys.ts:90` trả `null`; rồi mở PR (đụng contracts: review trước). Chi tiết: #441 comment 7311079390.
- `claude/c3-flip-351` (đã cherry-pick vào #460, có thể xoá). SDK/MCP/n8n/mẫu: `claude/c3-sdk-ts`, `c3-sdk-python`, `c3-mcp-server`,
  `c3-n8n-node`, `c3-templates` — cần merge `main` + sinh lại, **sau tag** (không làm trước).

## Việc kế tiếp (thứ tự)

1. #499 (chờ C6) → merge. 2. #441 như trên. 3. #422 mục 5 khi #404 vào. 4. Chờ #460 ra khỏi nháp và vào `main` (route + flip + web
   cùng lúc); kiểm `strictReached` rỗng. 5. Trước tag (#278 comment 7294890486): C1 xác nhận 404/503 kill switch, đường dẫn `proposal` §4;
   C2 xác nhận §6 và 503 `Retry-After` của magic link; #403/#404 (C1); #457 (C1: `policy: {version, decision}`, `policy_changed`
   đã ở tài liệu). 6. **Đóng băng 7–8/12:** chép `apps/api/openapi.json` → `apps/api/openapi.v1.frozen.json`, tag `api-v1-freeze`; rồi SDK TS,
   Python, MCP, n8n, mẫu. 7. Từ 2/12 14:00: nhận `apps/web/**` từ C5 (đọc bàn giao C5; chốt biên dịch dưới `apps/web/src/planned-account.ts`).

## Nhắc

`cd apps/api && pnpm openapi && cd ../web && pnpm generate` sau mỗi đổi tài liệu/contract, commit file sinh. Hai câu nhỏ không chặn
cho founder: §1.8 có hứa `Retry-After` trên mọi 503 không; `WWW-Authenticate` bắt buộc hay không. Không câu hỏi treo.
