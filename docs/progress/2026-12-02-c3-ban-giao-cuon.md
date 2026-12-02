# Bàn giao cuộn cuối – C3 Connect (Sonnet) – 2/12/2026 ~09:00 UTC, cho phiên C3 Kết nối + Web (từ 14:00 Warsaw)

Thay `2026-12-01-c3-ban-giao-cuon.md`. Đọc thêm: `2026-11-30-c3-ban-giao.md` (vùng, công cụ `gh api`) và `2026-12-02-c5-ban-giao-cuon.md`
(**vùng `apps/web/**` về C3** từ 2/12 14:00). Luật hiện hành: Brief 34f (#278 7311050130): review trước merge cho `core`,
`packages/contracts/**`, `openapi*.json`, spec API (tới đóng băng), `.github`, sửa test đã merge (luật 9), việc không đảo ngược; PR khác tự
merge sau self-review + subagent khác model, CI xanh (comment `[C3] merge trước-review`), reviewer đọc sau.

## PR mở của C3: không có. Nhánh dở: không (mọi việc đã đẩy)

Đã merge trong ca 1–2/12: #448 (OpenAPI v1), #499, #513, #541, #553, #560, #583, #588, #594; flip OpenAPI vào #460 (C1), #527, #531 (C1), #568
(C2, nhánh `claude/c2-lev-008-usage-route`, `a2d2a95`). Đóng: #287, #314, #441, #507, #544, #561.
Nhánh `claude/c3-*` còn trên remote chỉ là lịch sử, trừ các nhánh SDK ở dưới.

## Hàng đợi (theo thứ tự)

1. **Đóng băng (`api-v1-freeze`)** — bước kế tiếp, chưa làm vì founder 09:25 cấm việc mới. Điều kiện đã đủ: C1 xác nhận §4 (7334679808) và mọi mục
   của nó đã xử lý (#588, #594), C2 xác nhận §6 (7332756765, #583). Cách làm: trên `main` mới nhất, `cd apps/api && pnpm openapi`, chép
   `apps/api/openapi.json` → `apps/api/openapi.v1.frozen.json` (đường dẫn mà `tests/contract/freeze*.ts` đọc), chạy `cd tests/contract && npx vitest run`:
   phải **xanh, 0 skipped** (đã thử khô: 410 xanh ở 1/12; nay ~428). PR (đụng contracts/openapi → C4 đọc trước), rồi tag `api-v1-freeze`
   chỉ khi C4 và founder đồng ý (`gh api repos/mduchp2103-web/levyrail/git/refs -f ref=refs/tags/api-v1-freeze -f sha=<merge commit>`). Hạn nội bộ 6/12; repo 7–8/12.
2. **#422 mục 5** (`public_url.evidence.url` = `link` của `rest_readback`): chờ builder của #404 (C1; #586 đã vào phần lý do huỷ). Giữ #422 mở.
   **#403** (C1, migration 0042 `actions_cms_post_plan`) vẫn mở.
3. **Web (vùng mới):** đọc bàn giao C5. Việc chờ founder (luật 9): đổi alias `ActionStatus`/`ActionReceipt` sang kiểu sinh; test onboarding fake timers.
   `api-keys.test.tsx > the secret is never written…` chỉ đỏ ở cấu hình `--no-isolate --sequence.shuffle` (issue cho người giữ). Chốt biên dịch ở
   `apps/web/src/planned-account.ts` và `levyrail-api.ts` (`GeneratedV1Fits`): đổi contract làm chúng đỏ — đúng ý.
4. **Sau tag:** SDK TS, Python, MCP, n8n, mẫu: nhánh `claude/c3-sdk-ts`, `c3-sdk-python`, `c3-mcp-server`, `c3-n8n-node`, `c3-templates` (xếp chồng;
   cần merge `main` + sinh lại từ `openapi.json`); mỗi lần một PR, đọc spec §1.8 (không tự gửi lại POST không có key; kill switch là ngoại lệ).
5. Theo dõi: `quota_exceeded` chưa trong `PROBLEMS` (C2 §6.5, chờ #289 của C1); `DELETE /v1/session` ghi `401` thừa (hiền; test đã merge đòi 401); mã lỗi
   cục bộ của C2 (`localProblem`) để sau tag.

## Mẹo (đã học, đừng lặp)

- Sau mỗi đổi tài liệu/contract: `cd apps/api && pnpm openapi && cd ../web && pnpm generate`, commit file sinh.
- Trước khi nói xong: chạy cả `cd tests/contract && npx tsc -p tsconfig.json` (lần #560 CI đỏ vì tôi chỉ chạy typecheck `contracts`/`api`).
- Sửa test đã merge = luật 9: hỏi founder trước (kiểu "đúng các dòng này"), commit riêng, C4 đối chiếu + `docs/escapes.md`. Test của **chính PR chưa merge** thì sửa tự do.
- Ca "every 429 and 503 comes with Retry-After" và "documents 401 and 403 on every secured v1 operation" đã merge: mã thừa/thiếu mà đòi sửa chúng thì chọn
  cách không đụng test (ví dụ để 503 trong `default`).
- Lệnh kiểm carry §4 nằm ở `docs/WORKING_AGREEMENT.md` §4: có `MERGE:` → merge `main`, sinh lại, chờ CI, comment carry rồi mới merge.
- `git fetch` trước khi tin `origin/main` (một lần tôi tưởng flip mất vì bản `origin/main` cũ).

## Câu hỏi chờ founder

Không. (Tag đóng băng: founder đồng ý khi C4 đọc xong PR đóng băng.)
