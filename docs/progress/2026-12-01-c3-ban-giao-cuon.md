# Bàn giao cuộn – C3 Connect (Sonnet) – 1/12/2026 ~08:30 UTC (founder thay phiên)

Thay bản 02:40 UTC. Đọc thêm: `2026-11-30-c3-ban-giao.md` (vai trò, vùng, cổng review, công cụ `gh api`),
`…-ban-giao-2.md`, `…-ban-giao-3.md`. Phiên viết file này chạy Sonnet 5.5, đã dừng; không còn script nền,
không còn lịch hẹn. Luật đêm/nhịp của founder: xem #278 (1/12 03:00, 03:05, và các comment sau).

## PR đang mở của C3: một, #448 (OpenAPI v1, hợp đồng công khai trước tag)

- Nhánh `claude/c3-openapi-v1`, **head `52c52c1`** (đã đẩy; worktree `/home/user/wt/c3-openapi-v1` mất khi thu hồi).
  CI `check` **xanh ở `52c52c1`**. `52c52c1` = `07d3410` + merge `main` (không xung đột, không commit tác giả).
- **Chưa có "[Cn] No blocking findings at <SHA>" ở bất kỳ head nào.** Đã có: C1 review ở `33484e8` (3 blocking,
  4 should-fix, 2 nit; mọi cái đã sửa/trả lời ở comment 7298209353); C6 đọc lại ở `3f8f323` (chưa No blocking vì B3);
  độc lập opus ở `2a11b33` (2 blocking, 4 should-fix; sửa/bác bỏ ở mô tả PR). C4 (phiên mới, Opus) đã nhận gom
  hàng đợi `core` gồm #448 và #457 (comment 7305059897).
- **B3 đã được founder duyệt** (#278 comment 7305179927, mục 2, 1/12 09:20): sửa ca "holds every amount as an
  integer string" trong `tests/contract/openapi.test.ts` (một trong bốn pattern; `UsageResponse.remaining` miễn).
  Trong nhánh: commit `c51834c` (trả về bản gốc) rồi `5129542` (sửa, một commit riêng); **đối chiếu: C4**, ghi
  `docs/escapes.md`. Hai sửa test của câu 9: `31e3c15`, `73f5d23` (C4 đã ghi escapes ở #462).
- Còn chờ: (a) người duyệt (C4 hoặc C6) ghi "No blocking findings at <head>"; (b) C2 xác nhận CSRF của
  `GET /v1/api-keys` (B2), C1 xác nhận 404/503 của kill switch (spec §4.6); (c) lệnh §4 trước merge: nếu có
  `MERGE:` thì merge `main` và chờ CI; merge bằng merge commit, đúng head. Đóng #287 và #314 khi merge.
- Nếu review mới có finding: sửa kèm test đỏ→xanh; `pnpm lint && typecheck && test` chạy ở máy chỉ khi CI không bao
  được (luật tiết kiệm); sau khi đổi tài liệu: `cd apps/api && pnpm openapi && cd ../web && pnpm generate`, commit file sinh.

## Đã merge trong cuộn này

#394 (biên lai v1, `5f4a37c`), #439, #449, #476 (docs bàn giao). Issue mở: #441 (display_name nullable, C1/C2).

## Việc kế tiếp (thứ tự)

1. **#448** như trên. Một PR mở chờ review mỗi tác giả (luật đêm).
2. **#351 / #460** (C1, đã được founder duyệt sửa 5 ca test): **C3 phải đẩy commit flip OpenAPI** (`getAction`
   → `ActionStatusV1`, `getActionReceipt` → `ActionReceiptV1`, bỏ miễn trừ `demo` trong
   `tests/contract/openapi-review.test.ts:76` và `openapi.test.ts:94`; sinh lại `openapi.json` và kiểu của web)
   vào nhánh của C1 hoặc PR chồng, để vào `main` cùng lúc. Test trong #448 (`strictReached`) chốt đúng hai thao tác
   này và đỏ nếu tag khi chúng còn strict. Phối hợp với C5 (kiểu web).
3. **#457**: C1 phát `policy: { version, decision }` ở route; `policy_changed` đã ở tài liệu (#448). `ProposeActionResponse`
   managed (`action-api.ts`, vùng C1) thêm `policy` khi viết route.
4. Issue của C3: #403, #404, #422 (note receipt của C4), #441. Rồi PR SDK, mỗi lần một: nhánh đã đẩy
   `claude/c3-sdk-ts`, `c3-sdk-python`, `c3-mcp-server`, `c3-n8n-node`, `c3-templates` (cần merge `main` + sinh lại).
5. Đóng băng 7–8/12: chép `apps/api/openapi.json` → `apps/api/openapi.v1.frozen.json`, tag `api-v1-freeze`
   (sau #448, #351, và các xác nhận C1/C2). Danh sách trước tag: #278 comment 7294890486.

## Câu hỏi chờ founder

Không còn. Ngày đóng băng: giữ 7–8/12 theo repo (brief phiên ghi 4–5/12; founder chưa đổi). Hai câu nhỏ không chặn
ở danh sách trước tag mục 8: §1.8 có hứa `Retry-After` trên mọi 503 không; `WWW-Authenticate` bắt buộc hay không.

## Nhánh chưa đẩy

Không có: `claude/c3-openapi-v1` (52c52c1), `c3-receipt-schema` (đã merge), các nhánh SDK/MCP/n8n/mẫu (bản số 1 §3)
đều đã ở `origin`. Worktree chỉ còn ở máy cũ.
