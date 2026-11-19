# Quote Service và API HTTP v1 (2026-11-19, phiên 2)

Trạng thái: PR A đã viết; các phần B, C, D sẽ bổ sung vào file này ở PR tương ứng.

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
