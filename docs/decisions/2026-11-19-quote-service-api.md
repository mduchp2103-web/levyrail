# Quote Service và API HTTP v1 (2026-11-19, phiên 2)

Trạng thái: PR A đã merge; PR B (API) viết ở dưới; C và D sẽ bổ sung ở PR tương ứng.

## Quyết định của founder áp dụng (2026-11-19)

1. Số phải trả không chia hết đơn vị nhỏ nhất của token: **không làm tròn**. Quote trả `unsupported`, mã `PAYABLE_NOT_WHOLE_ATOMIC_UNITS`.
2. Có token TaxProfile nhưng chưa có dịch vụ TaxProfile: không đoán là doanh nghiệp. Tính như B2C (thu đủ VAT), `tax_profile_applied: false`, lý do `TAX_PROFILE_SERVICE_UNAVAILABLE`.
3. Định giá stablecoin: với quote dùng tỷ lệ danh nghĩa, phương pháp `peg_parity_provisional`, mã `PROVISIONAL_VALUATION`. Với determination cuối: `needs_review`, mã `VALUATION_PROVIDER_NOT_CONFIGURED`, cho tới khi founder chọn nguồn giá.
4. `agent_evidence` chỉ đẩy kết quả sang `needs_review`, không bao giờ tạo ra doanh nghiệp.

## Luồng quote (PR A, `packages/quote-service`)

`createQuote(deps, orgId, request)`:

1. Kiểm `QuoteRequest` (contracts).
2. Đọc cài đặt bên bán: `quote_policy` (bắt buộc; thiếu → `unsupported`, `SELLER_QUOTE_POLICY_MISSING`), `fx_method`, `eu_b2c_destination_election`.
3. Dựng facts (`basis: quote`, `tax_point` = bây giờ, bằng chứng nước từ `buyer_evidence`, mỗi phương án thanh toán một consideration). `declared_tax_id` và token hồ sơ chưa được phân giải không bao giờ tạo ra khách doanh nghiệp.
4. Gọi `determineTax` cho từng phương án. Nếu máy thuế báo `FX_PENDING`, đọc nguồn và quy tắc ngày từ RulePack (`fx.invoice.*`), lấy tỷ giá từ `FxSource`, dựng lại facts kèm tỷ giá. Không có tỷ giá → `pending_validation`, `FX_RATE_UNAVAILABLE`.
5. Lưu facts snapshot (nội dung = facts của mọi phương án, `bigint` ghi dạng chuỗi), tính hash, chạy lại máy thuế với hash thật.
6. Lớp ánh xạ `map.ts`: `payable = (net + tax) × 10^decimals` phải là số nguyên; giá chưa thuế → `payable = price × (1 + rate)`, giá đã gồm thuế → `payable = price`. Không nguyên → quyết định 1.
7. Ký (`signQuote`, Ed25519, khoá `LEVYRAIL_QUOTE_SIGNING_JWK`), rồi lưu một transaction: `recordQuote` (quote, options, vòng đời `created → validated → issued`) và một determination `basis: quote` (của phương án đầu tiên; số của từng phương án nằm ở `tax_quote_options`).

Máy thuế không ra `calculated` → trả `{status, quote: null, review_reasons}` (`QuoteResponse` trong contracts), **không** ký và **không** tạo quote: hợp đồng `Quote` đòi số phải trả, mà ở đây không có số đúng để ký. Facts snapshot vẫn được lưu. Middleware (`packages/x402-middleware`) đọc `status` và áp dụng `FallbackPolicy` với tình huống `quote_<status>` (mặc định chặn).

Cột `tax_determinations`: `taxable` và `tax` tính theo tiền định giá (`taxable_currency`), `tax_in_tax_currency` theo tiền thuế (`tax_currency`).

`tax_profile_applied` ở `quoteInfo` (contracts) giờ chỉ `true` khi có token **và** không có lý do `TAX_PROFILE_SERVICE_UNAVAILABLE` / `TAX_PROFILE_INVALID`. `tax_profile_ref` vẫn là sha256 của token để middleware kiểm được thanh toán.

## Bind (PR A)

`bindQuotePayment`: `verifyQuote` (chữ ký, schema; **không** kiểm đồng hồ ở đây) → tìm thanh toán đã ingest (`rail x402`, `external_ref = network:tx`) → so số tiền/tài sản của yêu cầu với dòng đã lưu → `bindQuote` của db với `now = settled_at` (hết hạn tính theo lúc tiền thật sự chuyển, không phải lúc gọi API). Mọi lần thử đều ghi vào `quote_bindings`.
Lỗi không phải kết quả bind (chữ ký sai, quote/thanh toán không tồn tại, yêu cầu mâu thuẫn): `QuoteBindError` với `code`.

## Hiệu năng (đo bằng `test/perf.test.ts`)

Cache RulePack nóng, PGlite trong bộ nhớ, 1.000 quote một phương án, gồm cả ghi database: **p50 11,0 ms, p95 15,6 ms, p99 18,2 ms** (mục tiêu V2.1: p95 < 50 ms; chỉ báo, không chặn CI). Số trên máy CI của phiên, chỉ để so sánh.

## Câu hỏi cho founder

- Nguồn giá stablecoin cho determination cuối (hiện `VALUATION_PROVIDER_NOT_CONFIGURED`).
- Dịch vụ TaxProfile (hiện luôn `TAX_PROFILE_SERVICE_UNAVAILABLE`).
- `quote_policy` (quốc gia thành lập, tuyên bố ESS, TTL…) hiện nằm trong cài đặt `quote_policy` của bên bán; cần màn hình/CLI nhập (ngoài phạm vi đêm nay).

## API HTTP v1 (PR B, `apps/api`, Hono)

| Route                                 | Xác thực                      | Ghi chú                                                                                                     |
| ------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `POST /v1/quotes`                     | API key, scope `quotes:write` | bắt buộc `Idempotency-Key`; trả `QuoteResponse` (`quote` là JWS hoặc `null` kèm `status`, `review_reasons`) |
| `POST /v1/quotes/{id}/bind`           | scope `quotes:bind`           | bắt buộc `Idempotency-Key`; `quote` trong body phải đúng `{id}`                                             |
| `GET /.well-known/levyrail-jwks.json` | công khai                     | `Cache-Control: public, max-age=300`                                                                        |
| `GET /v1/receipts/{id}`               | công khai                     | `EvidenceReceipt` tối giản; chỉ có sau khi quote đã bind với một thanh toán                                 |
| `POST /v1/connectors/x402/webhooks`   | chữ ký Standard Webhooks      | org lấy từ `tenantid`; org lạ và chữ ký sai đều là 401; chưa ghi gì trước khi chữ ký đúng                   |
| `POST /v1/connectors/generic/events`  | scope `connectors:write`      | batch `levyrail.generic.v2` (org lấy từ API key, không có `tenantid` để ký)                                 |
| `GET /health`                         | công khai                     |                                                                                                             |

**Lỗi** luôn là `application/problem+json` (RFC 9457), không có stack trace. Bảng mã dùng `PROBLEMS` của contracts:

| Tình huống                                                                 | Mã                                                                                            | HTTP |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---- |
| Thiếu / sai API key, chữ ký webhook sai                                    | `unauthorized`                                                                                | 401  |
| Thiếu scope                                                                | `forbidden_scope`                                                                             | 403  |
| Body sai, quá 256 KiB, thiếu quote trong body bind                         | `validation_failed`                                                                           | 400  |
| Thiếu `Idempotency-Key`                                                    | `idempotency_key_missing`                                                                     | 400  |
| Cùng khoá, khác nội dung                                                   | `idempotency_key_reused`                                                                      | 422  |
| Cùng khoá, đang xử lý                                                      | `idempotency_key_in_flight`                                                                   | 409  |
| Bind: hết hạn / đã bind / lệch số tiền, tài sản, người nhận / snapshot đổi | `quote_expired` / `quote_already_bound` / `quote_amount_mismatch` / `quote_snapshot_mismatch` | 409  |
| Quote không có, thanh toán chưa ingest, biên nhận không có                 | `quote_not_found` / `not_found`                                                               | 404  |
| Quá thời gian xử lý (mặc định 10 s)                                        | `tax_quote_unavailable`                                                                       | 503  |
| Lỗi khác                                                                   | `internal`                                                                                    | 500  |

**Idempotency:** `beginIdempotent` / `completeIdempotent` của db. Gửi lại đúng khoá và nội dung → trả lại đúng response cũ (header `Idempotent-Replayed: true`). Nếu xử lý lỗi bất ngờ, khoá giữ response 500 đã lưu (không chạy lại ngầm); client dùng khoá mới. Middleware gửi một `Idempotency-Key` mới cho mỗi lần gọi báo giá.

**Biên nhận** tìm quote qua `rcpt_<uuid>` ↔ `qt_<uuid>` mà không có ngữ cảnh org. Với role ứng dụng có RLS, route công khai cần một hàm SECURITY DEFINER (phiên 1, migration) — xem câu hỏi bên dưới. Test (PGlite) không có RLS.

**OpenAPI 3.1:** `apps/api/openapi.json` sinh từ JSON Schema của contracts (`pnpm --filter @levyrail/api openapi`); test so file với bản sinh lại.

### Câu hỏi cho phiên 1 / founder (PR B)

- Cần hàm SECURITY DEFINER `find_receipt(receipt_id)` để route biên nhận công khai chạy dưới RLS (phiên 1, migration).
- Bí mật webhook theo org (`WebhookSecrets`) hiện là cổng tiêm vào; chưa có bảng lưu `whsec_` (phiên 1).

## Determination cuối khi thanh toán settle (PR C)

Chạy trong worker của `apps/api` (`createSettleWorker`: hàng đợi + vòng lặp, từng thanh toán một; `createApp({ onPaymentStored })` gọi `worker.notify` sau khi webhook đã ghi xong, **không chặn** response webhook). Hàm thuần: `settlePayment(deps, orgId, transactionId)`.

1. Đọc CloudEvent `payment.settled` đã lưu của thanh toán (`raw_events` qua `observations`).
2. Có `quote_id` và `quote_outcome: bound` → xác minh chữ ký quote đã lưu → `bindQuote` của db (ghi `quote_bindings`; kết quả `bound` thêm event quote `bound`) với `now = settled_at` và `pay_to` = bên nhận thật trong sự kiện.
   - `bound`: tính lại bằng máy thuế với **`tax_point = settled_at`**, facts lấy từ snapshot của quote (đúng phương án), tỷ giá tính lại theo ngày của tax point (cùng quy tắc ngày trong RulePack), snapshot facts mới (`basis: final`) được lưu; số tiền phải trả máy thuế ra phải bằng số tiền thật (nếu lệch → `needs_review`, `FINAL_AMOUNT_DIFFERS_FROM_PAYMENT`). Lưu determination `basis: final` liên kết `quote_id` và `transaction_id`.
   - Không `bound` (`expired`, `already_bound`, lệch số tiền/tài sản/người nhận, snapshot đổi): determination cuối `needs_review`, lý do `QUOTE_EXPIRED` / `QUOTE_REUSED` / `QUOTE_AMOUNT_MISMATCH`… (vẫn liên kết quote và payment).
3. Không có quote (`gross_fallback`, `not_used`, hoặc không có CloudEvent) → `needs_review`, `NO_BOUND_QUOTE`; không chạy máy thuế (không có snapshot, không có gì đủ tin cậy để tính).
4. Stablecoin: nguồn giá `final` chưa có → `needs_review`, `VALUATION_PROVIDER_NOT_CONFIGURED` (quyết định 3). Khi có `ValuationSource` thật trả giá đúng tại `settled_at`, đường tính ra `calculated` đã được kiểm bằng một nguồn giá giả trong test.
5. Mỗi thanh toán chỉ có **một** determination cuối: chạy lại trả bản đã lưu; hai worker chạy cùng lúc bị tuần tự hoá bằng advisory lock theo thanh toán, và toàn bộ (bind + ghi determination) nằm trong một transaction.
6. Sự kiện CloudEvent `com.levyrail.tax.determined` vào outbox: **bỏ qua** vì `enqueueEvent` của phiên 1 chưa có trên `main`; sẽ thêm khi có (một lời gọi ở cuối `settlePayment`).

**Không làm được trong test đêm nay:** "thanh toán bằng EUR (tiền pháp định) → `calculated`" không đi qua được đường quote vì registry tài sản không có hồ sơ tài khoản CAIP-10 cho `swift` (`canonicalAccountId` từ chối), nên không thể có quote tiền pháp định lưu trong database. Đường `calculated` được kiểm bằng stablecoin + nguồn giá giả. Câu hỏi: có cần thanh toán tiền pháp định qua x402/quote không? Nếu có, `packages/assets` cần hồ sơ tài khoản cho `swift`.
