# Bàn giao cuộn – C3 Connect (Sonnet) – 1/12/2026 02:40 UTC

Đọc trước: `2026-11-30-c3-ban-giao.md`, `…-ban-giao-2.md`, `…-ban-giao-3.md` (vai trò, vùng, công cụ,
cổng review). File này chỉ ghi cái đã đổi từ 23:15 UTC 30/11. Luật đêm của founder (#278, 1/12 03:00 và
03:05): nhịp 90 phút khi có việc chờ (03–05 Warsaw), 120 (05–08); chỉ đọc comment mới; không chạy toàn bộ
test ở máy nếu CI sẽ chạy; tối đa 1 PR mở chờ review; ngữ cảnh ~50% cập nhật file này, ~65% chỉ review/merge,
~75% ghi "[C3] chạm 75%" ở #278 rồi chỉ kiểm `main` đỏ mỗi 240 phút.

## Trạng thái

- **#448 (OpenAPI v1)** là PR duy nhất của C3 đang mở. Head `3f8f323`. Đã có review của C1 (33484e8) và C6
  (đọc lại ở `3f8f323`). Mọi finding đã sửa/trả lời trong comment 7298209353, **trừ B3**:
  - **B3 chờ founder** (#278 comment 7298005540, luật 9): ca "holds every amount as an integer string" trong
    `tests/contract/openapi.test.ts` bị phiên trước đổi không xin phép. Nhánh có hai commit: `c51834c` trả về
    bản gốc, `5129542` là sửa (một commit riêng). Founder cho phép → giữ; từ chối → bỏ `5129542` (revert) và
    đổi pattern của tài liệu về `^-?[0-9]+$` hoặc hỏi lại. Chưa có "[Cn] No blocking findings at `3f8f323`".
  - CI `check` đỏ ở `3f8f323` vì ESLint hết bộ nhớ (chế độ `filtered`, lỗi của `ci.yml`, C7 sửa ở **#469**).
    Đã chạy lại job một lần (comment 7298796577). Nếu vẫn đỏ: chờ #469 vào `main`, merge `main`, chờ CI.
  - C2 cần xác nhận CSRF của `GET /v1/api-keys` (B2); C1 xác nhận 404/503 của kill switch (spec §4.6).
- **Issue của C3 còn mở:** #351 (flip hai thao tác sang V1; nháp #460 của C1/C5), #403, #404, #422, #441.
- Đã trả lời #457 (hình `policy: { version, decision }`; `policy_changed` ở tài liệu và spec §8).
- Danh sách trước tag: #278 comment 7294890486. Ngày đóng băng: 7–8/12 theo repo.

## Việc kế tiếp

1. Khi #448 có "No blocking findings at <head>" (C1 hoặc C6) + CI xanh + founder trả lời B3: chạy lệnh §4
   (WORKING_AGREEMENT), `MERGE:` thì merge `main` và chờ CI; rồi merge (merge commit). Đóng #287, #314.
2. Sau đó, một PR mỗi lần: #422; SDK TypeScript (nhánh `claude/c3-sdk-ts`), Python, MCP, n8n, mẫu (bản số 1 §6.3).
3. Trước tag: #351 xong (test trong #448 chặn tag nếu còn strict); `openapi.v1.frozen.json` + tag `api-v1-freeze`.

## Môi trường

Worktree `/home/user/wt/c3-openapi-v1` (mất khi thu hồi container; mọi commit đã đẩy). Cài: `pnpm install
--frozen-lockfile`. Sau khi đổi tài liệu: `cd apps/api && pnpm openapi && cd ../web && pnpm generate`, commit file sinh.
