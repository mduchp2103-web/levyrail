# 2026-11-18 – Hợp đồng dữ liệu (`packages/contracts`)

Brief 12 v2, phiên 2. Mọi thứ đi qua dây (API, middleware, MCP, connector) được định nghĩa
một lần ở đây bằng zod; JSON Schema sinh từ zod.

## Chuẩn đã đọc (ngày 2026-11-18)

Trong phiên làm việc, `www.rfc-editor.org` và `datatracker.ietf.org` bị chặn mạng, nên các RFC
và bản nháp IETF được đọc từ kho nguồn chính thức của nhóm tác giả trên GitHub.

| Chuẩn                               | Nguồn đã đọc                                                                                                                              | Phiên bản / commit    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| RFC 9562 (UUID, v7)                 | `ietf-wg-uuidrev/rfc4122bis`, `draft-ietf-uuidrev-rfc4122bis.md` (bản nguồn của RFC 9562)                                                 | commit `6fbd9f066668` |
| RFC 8785 (JCS)                      | Bộ test của tác giả RFC: `cyberphone/json-canonicalization` `testdata/` (ví dụ §3.2.2 và §3.2.3 của RFC)                                  | commit `32a48195b9b2` |
| RFC 9457 (Problem Details)          | `ietf-wg-httpapi/rfc7807bis` (bản nguồn của RFC 9457)                                                                                     | commit `ef2a6da13dbc` |
| Idempotency-Key                     | `ietf-wg-httpapi/idempotency`, tag mới nhất `draft-ietf-httpapi-idempotency-key-header-08` (nhánh chính đọc ở commit `1ba3ab058797`)      | -08                   |
| CloudEvents 1.0 (lõi + JSON format) | `cloudevents/spec` `cloudevents/spec.md`, `formats/json-format.md`                                                                        | commit `56b54136a608` |
| Standard Webhooks                   | `standard-webhooks/standard-webhooks` `spec/standard-webhooks.md`; thư viện tham chiếu npm `standardwebhooks` 1.1.1 (chỉ dùng trong test) | commit `3d65b1824b66` |

## Quyết định

1. **UUIDv7**: theo RFC 9562 §5.7. Trong một bộ sinh, id sau luôn lớn hơn id trước (§6.2 cách 2):
   cùng mili giây hoặc đồng hồ lùi thì 74 bit ngẫu nhiên = giá trị trước + 1; tràn thì cộng 1 ms.
   Đồng hồ và nguồn ngẫu nhiên tiêm vào được. Test tái tạo đúng test vector Phụ lục B.2.
2. **JCS**: chỉ nhận JSON thuần (object thường, mảng, chuỗi, số hữu hạn, boolean, null). `bigint`,
   `undefined`, `NaN`, `Infinity`, hàm, `Date`, chuỗi có surrogate lẻ → lỗi. Số theo cách in số của
   ECMAScript (đúng RFC 8785 §3.2.2.3); trên dây Levyrail không dùng số JSON cho tiền.
3. **ExactDecimal**: dạng tối giản là thập phân ngắn nhất nếu khai triển hữu hạn, ngược lại là phân
   số tối giản `"tử/mẫu"` (mẫu > 1, dấu ở tử). Đầu vào nhận mọi cách viết hợp lệ; đối tượng được ký
   hoặc băm chỉ chứa dạng tối giản (`CanonicalExactDecimal`).
4. **AtomicAmount**: `value` là chuỗi số nguyên không âm, không có số 0 ở đầu; `asset` kiểm **hình
   dạng** CAIP-19, không tra registry. Tiền pháp định viết theo cùng hình dạng, ví dụ
   `swift:0/iso4217:EUR` (quy ước ChainAgnostic), đúng với dạng `packages/assets` của phiên 1 đang
   dùng (SPL trên Solana dùng `token:`).
5. **CloudEvents**: thuộc tính mở rộng chỉ là String, Boolean hoặc Integer 32 bit; tên `[a-z0-9]`,
   tối đa 20 ký tự. **Sửa so với V2.1:** `evidencerefs` (mảng) không hợp lệ làm thuộc tính mở rộng,
   nên chuyển thành `data.evidence_refs`. `id` bắt buộc là UUIDv7. `type` chỉ nhận các nhóm ở V2.1
   §5, cộng `quote.*` và `obligation.*`.
6. **Problem**: `type = https://levyrail.com/problems/<code>`, `status` bắt buộc khớp bảng mã.
   Idempotency theo bản nháp -08 §6: thiếu khoá → 400, cùng khoá khác nội dung → 422, đang chạy → 409.
   `validation_failed` → 400.
7. **Idempotency-Key**: giá trị là String của RFC 9651 (trong ngoặc kép, ASCII in được), dài 1–255.
   Fingerprint = sha256 của JCS `{ method, path, body }`, nên thứ tự khoá không ảnh hưởng.
8. **Standard Webhooks**: chỉ chữ ký đối xứng `v1` (HMAC-SHA256 trên `id.timestamp.payload`, secret
   `whsec_` + base64 dài 24–64 byte). Kiểm nhiều chữ ký cách nhau bởi dấu cách (để xoay khoá), dung
   sai 5 phút cả hai chiều, so sánh hằng thời gian. Đã đối chiếu với thư viện tham chiếu ở cả hai
   chiều ký và kiểm.

## 2026-11-19 – Schema cho hai loại cài đặt thuế (phiên 1 cần)

- `EuB2cDestinationElection = { elected, from }`, giữ đúng hình dạng phiên 1 đang dùng trong
  `packages/core`. `from` (thời điểm RFC 3339 có múi giờ) có giá trị khi và chỉ khi
  `elected = true`. Cơ sở pháp lý: Chỉ thị 2006/112/EC Điều 59c(3), luật VAT Ba Lan Điều 28k khoản 4.
  Thời gian lựa chọn này ràng buộc (ít nhất 2 năm dương lịch) là quy tắc luật, do RulePack mang, không
  nằm trong schema.
- `QuotePolicy = { use_policy, max_uses, ttl_seconds, price_includes_tax, accepts_tax_profile }`.
  `max_uses ≥ 2` khi và chỉ khi `multi_use`; `ttl_seconds` từ 1 đến 3600. Cố ý **không có** công tắc
  "fail-open": khi không có quote thì dùng `fallback_policy` riêng.
- Cả hai đã có trong `CONTRACT_SCHEMAS` và JSON Schema (`schemas/*.json`). Phiên 1 có thể thay hai chỗ
  `z.record(...)` tạm thời trong `packages/db/src/settings.ts` bằng hai schema này.
