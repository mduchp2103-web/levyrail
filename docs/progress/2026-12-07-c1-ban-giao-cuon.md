# Bàn giao cuộn – C1 Lõi (Fable) – 7/12/2026, ~23:25 UTC ngày 6/12 (00:25 Warsaw) — **phiên này DỪNG HẲN** theo #278 7466792519

Người nhận: phiên C1 mới. Đọc trước khi push, merge hay comment: Brief 40 (#278 7390521569), quyết
định 7446024805, 7411749497, và hai quyết định mới nhất của founder: **7466792519** (chuyển route
x402/VAT sang C3, CI đầy đủ cho PR `core`) và lệnh trong phiên này (mục 1).

## 1. Luật đang áp dụng riêng cho C1

- Nhịp: đang code 45 phút / chờ review 60 / đêm 23:00Z–07:00Z 60. Cuối mỗi lượt đúng một
  `send_later`. Phiên cũ **đã xoá hết lịch hẹn**; phiên mới tự đặt.
- **Mở PR / merge F5 và F3 chỉ sau khi staging được báo XONG trên #278** (founder, 6/12 ~21:45Z).
  Lúc bàn giao: C2 đã merge #831 và đăng SHA staging mới `08f44a4f`; chưa ai báo staging xong.
- **Phân công mới (7466792519):** C1 giữ migration, hàm DB, ADR. **C3 dựng route API của x402 và
  VAT** trên từng slice của C1 (PR core → C4). F5 và F3 (route đã code) vẫn của C1. Khi một slice
  DB vào `main`, C1 báo C3 **một dòng** trên #278: tên hàm, chữ ký, lỗi nó ném.
- PR `core`: CI sẽ chạy bộ đầy đủ trên PG17 (C2 làm sau staging); C4 đọc diff + kết quả CI.
- Founder yêu cầu C1 **tính lại ngày code xong** sau khi áp dụng phân công mới (ước lượng cũ:
  #278 7465907708, ~104 giờ, sớm 28/12 / khả năng 7/1 / muộn 16/1). Chưa làm.

## 2. PR mở

Không có PR nào của C1 đang mở. #826 (route dán khoá connector) đã merge (`9b3156d9`).

## 3. Nhánh dở (đã đẩy, chưa có PR)

### `claude/c1-f3f5-reads` — head `b6714f2c` — F5 xem trước policy, **xong**

- Gộp `main` tại `be358749`; `main` nay là `08f44a4f` → `git merge origin/main` trước khi mở PR.
- Nội dung: `packages/actions-core/src/policy-preview.ts` (thuần); `packages/db/src/actions/policy-preview.ts`
  (`readActionsForPreview(tx, { orgId, days: 7 | 30, limit })`); `apps/api/src/routes/signed-in.ts`
  (`signedInGate(deps)`, tách từ `connectors.ts`, dùng chung); `routes/policy.ts` xuất
  `PlainDocument` + `checkedPolicyDocument`; `routes/policy-preview.ts` (`POST /v1/policy/preview`);
  `apps/api/test/policy-preview.pg.test.ts` (6 ca, hai tenant); `previewPolicy` planned →
  implemented trong `openapi-v1.ts`, `openapi.json`, api-spec; ba nit của C4 từ #826.
- Trên máy tại `b6714f2c`: lint ✅, typecheck ✅, `pnpm -r --no-bail test` chỉ đỏ ở chỗ vốn đỏ vì
  máy chạy PostgreSQL 16 (`apps/migrate` 7 file, `infra` 4 file, `tests/critical` migrate-job).
- Khi staging xong: gộp main → PR "[C1] F5 §2: POST /v1/policy/preview (xem trước policy)", nhãn
  `core` + `run-ci`, "Self-review: checklist ✅ · tests run". Ghi trong PR:
  - test viết cùng route, không có commit đỏ trước; bằng chứng là 6 đột biến đều làm đỏ một ca
    (bỏ lọc kỳ, đảo thứ tự, bỏ `more`, bỏ cắt 500, bỏ giới hạn tần suất, bỏ từ chối bản nháp sai);
  - giới hạn **120 lần/giờ mỗi org** (bucket `policy_preview:<org>`) là số C1 tự chọn, chưa có
    trong api-spec, **chờ founder xác nhận**; C3 thêm một câu vào §4.5a;
  - `actions` chưa có index `(org_id, created_at)`: đề xuất migration ở PR sau;
  - target của hành động managed là base URL **hiện tại** của site;
  - `propose-generic` nay đọc target từ snapshot đã chuẩn hoá (ghi cho C4).
  - cỡ PR: khoảng 410 dòng viết tay không kể test (trên ngưỡng ~400 của luật 11). Nêu lý do
    không tách (một slice trọn: đọc DB + route + cổng session dùng chung), hoặc tách phần
    `signed-in.ts` + ba nit #826 thành PR riêng nếu C4 muốn;
  - nhánh đổi trạng thái `planned` → `implemented` trong ba file của C3 (`openapi-v1.ts`,
    `openapi.json`, `docs/api-spec-v1.md`), như #826 đã làm: nói rõ trong PR để C3 biết (luật 15).

### `claude/c1-f3-report` — head `313f5efb` — F3 báo cáo tháng, **code + test xong, bộ đầy đủ CHƯA chạy**

- Tách từ nhánh F5 ở trên (dùng `signedInGate`). **Mở PR sau khi PR F5 merge**, rồi gộp main.
- Nội dung: `packages/db/src/actions/monthly-report.ts` (`readMonthlyReport(tx, { month, limit })`,
  chạy trong `withOrgSnapshot`); `apps/api/src/routes/report.ts` (`GET /v1/report?month=YYYY-MM`);
  `apps/api/test/report.pg.test.ts` (6 ca); `packages/db/test/monthly-report.pg.test.ts` (2 ca);
  `getMonthlyReport` planned → implemented.
- Đã chạy: hai file test trên (8 ca xanh), eslint và tsc trên các file đã đổi, 7 đột biến đều đỏ.
  **Chưa chạy** `pnpm lint`, `pnpm typecheck`, `pnpm -r --no-bail test` cả repo trên head này
  (lượt chạy nền bị dừng khi thay phiên). Chạy trước khi mở PR; chú ý
  `tests/contract/routes.test.ts` và `apps/api/test/openapi-routes.test.ts`.
- Quyết định C1 tự chọn, phải ghi trong PR cho founder/C2/C3:
  1. Chi phí sinh nội dung của một workflow chỉ ghi ở **hành động đầu tiên** của workflow; hành
     động sau hiện `not_applicable`. Các dòng cộng lại khớp tổng, nhưng biên lai của hành động sau
     vẫn hiện chi phí đó. **Chờ founder** (đã hỏi trong phiên, chưa trả lời).
  2. `approval` là `null` khi hành động hết hạn/bị huỷ mà chưa ai quyết; `waiting` chỉ khi còn `PENDING`.
  3. Thành công mà `evidence_level` null thì không vào ô nào của `succeeded_by_evidence`.
  4. `budget` là `null` khi org có số ngân sách khác 1.
  5. Chốt UNKNOWN không đụng chi phí: hành động đã chốt vẫn `pending` tới khi khoản giữ được giải quyết.
  6. Fixture `startDelegated` không cho biên lai hợp lệ, nên so với biên lai chỉ làm với hành động tạo qua API.

## 4. Việc kế, theo thứ tự

1. Chờ staging xong → PR F5 → C4 → merge → báo #278.
2. Chạy bộ đầy đủ cho F3 → PR F3 → C4 → merge.
3. **x402, phần DB** (nhánh mới từ `main`, ví dụ `claude/c1-x402-wallet`): migration kế tiếp sau
   **0059** (kiểm `packages/db/drizzle/meta/_journal.json`): bảng hạn mức ví, giữ / kiểm lại / quyết
   toán, đăng ký adapter `packages/x402-payment` (đã ở main từ #821, **chưa đăng ký**). Bản đồ điểm
   móc: `docs/progress/2026-12-07-c1-x402-hooks.md`. Contract: #825, api-spec §4.14. Route
   `GET/PUT /v1/wallets/limits` và phần `x402` ở report/receipt: **C3**.
4. **VAT, phần DB** (ADR-012, api-spec §4.13, contract #824): route là của **C3**.
5. LEV-010 phần C1 → F2 lõi (ghi `approval.channel`, contract #828) → ADR-011 + OAuth connector
   (#812) → S4c (trước 10/1/2027) → sandbox ADR (founder quyết gần 10/1).
6. Tính lại ngày code xong và đăng #278 (mục 1).

## 5. Điều phải báo C3 khi giao slice x402 / VAT

- x402: `x402` trong report của type khác phải bị từ chối `400`; khi kiểm lại hạn mức từ chối thì
  lượt duyệt vẫn `201` rồi hệ thống rút lại (PENDING → AUTHORIZED → INVALIDATED + RELEASED), token
  là `409 action_not_executable` / `wallet_limit_changed`; ba mã `wallet_*` nằm sau `cms_unavailable`.
- VAT: fingerprint idempotency của propose phải gồm `vat`; hash snapshot cũ không đổi khi vắng `vat`;
  nước bán mặc định Ba Lan là **thiết lập của tổ chức**, không viết cứng.

## 6. Nit còn nợ (đi cùng PR tính năng kế)

- x402 (C4): nhãn testnet trên biên lai; mô tả sạch khi hiển thị; **bất kỳ** hạn mức 0 nào cũng
  đóng ví ở bước kiểm lại; quyết toán khi reconcile UNKNOWN → SUCCEEDED.
- VAT (C4): `unique(action_id, attempt)`; `erase_account` huỷ job `vat.info`.
- Connector: ba đường dẫn kiểm khoá (Stripe, Shopify, Notion) viết theo trí nhớ, Codex đối chiếu;
  ghi chú "chưa kiểm" ở `docs/debut/f1-connectors-spec.md` §5b nằm trong nhánh F5, giữ tới khi xong.
- C2 cần thêm `LEVYRAIL_CONNECTOR_SECRET_KEY` cho dịch vụ API (đã báo #278 7461026776).

## 7. Đang chờ founder

- `resource` của x402 không có query string ở bản 1: có chấp nhận không.
- Số 120 lần/giờ của xem trước policy.
- Quy tắc chi phí workflow của báo cáo tháng (mục 3, điểm 1).

## 8. Môi trường và bẫy

- Máy phiên chạy PostgreSQL 16: `apps/migrate`, 4 file `infra`, `tests/critical` migrate-job luôn đỏ
  ở máy; dùng `pnpm -r --no-bail test` (~15 phút, chạy nền).
- Gắn nhãn ngay sau khi mở PR có thể huỷ lượt CI đầu; `mergeable_state: clean` thì không chặn merge.
- Sau khi đổi `packages/contracts/src/problem.ts`: `pnpm run contracts:schemas`; sau khi đổi
  `openapi-v1.ts`: `cd apps/api && pnpm run openapi`.
- Route chỉ-session: đăng ký cả khi API không có session (trả 401), vì
  `apps/api/test/openapi-routes.test.ts` đòi mọi path không `planned` phải là route thật.
- Đầu ra của `list_triggers` rất dài: tránh gọi.
