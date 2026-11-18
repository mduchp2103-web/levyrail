# Bản đồ dữ liệu cá nhân (data map)

Phiên 1, brief 11 v2, PR E (audit P1-08). Đây là bản đầu, viết ngày 18/11/2026; mỗi bảng hoặc cột mới phải được thêm vào đây.

**Chú giải**

- **Loại dữ liệu:**
  - **không**: không phải dữ liệu cá nhân;
  - **bí danh**: id, token HMAC, địa chỉ ví hoặc hash; tự nó không chỉ ra người cụ thể, nhưng có thể nối được (GDPR coi là dữ liệu cá nhân bí danh hoá);
  - **cá nhân**: dữ liệu cá nhân thô.
- **Cơ sở pháp lý (GDPR):**
  - **6(1)(b)**: thực hiện hợp đồng với bên bán, tức dịch vụ Levyrail;
  - **6(1)(c)**: nghĩa vụ pháp lý lưu chứng từ thuế;
  - **6(1)(f)**: lợi ích chính đáng, gồm chống gian lận, bằng chứng và kiểm toán.
- **Thời hạn:** "theo luật thuế" là thời hạn lưu chứng từ của nước liên quan. Thời hạn cụ thể của từng nước lấy từ RulePack, không ghi cứng ở đây.
- **Cách xoá:**
  - **huỷ khoá**: crypto-shredding trong kho mã hoá;
  - **xoá**;
  - **ẩn danh**;
  - **giữ**: giữ theo nghĩa vụ pháp lý, GDPR Điều 17(3)(b); khi đó dùng `legal_holds`.
- **Chưa chuyển – vòng sau:** cột còn chứa dữ liệu cá nhân thô **ngoài** kho mã hoá. Theo brief, việc chuyển các cột này sang kho làm ở vòng sau.

## Luật từ nay

Dữ liệu cá nhân **mới** chỉ được nằm trong kho mã hoá (`pii_values`). Bảng chỉ ghi thêm, hash, log và chuỗi khối chỉ được chứa id (`pii_values.id`, `subject_ref`) hoặc token HMAC (`piiLookupToken`). Quyết định ghi tại `docs/decisions/2026-11-18-du-lieu-ca-nhan.md`.

## Kho mã hoá (mới)

| Bảng               | Cột                      | Loại                | Chủ thể           | Mục đích                          | Cơ sở                    | Thời hạn                 | Cách xoá                                   |
| ------------------ | ------------------------ | ------------------- | ----------------- | --------------------------------- | ------------------------ | ------------------------ | ------------------------------------------ |
| `pii_subject_keys` | `subject_ref`            | bí danh             | bên mua           | nối khoá với người                | 6(1)(b)                  | như dữ liệu của người đó | giữ (chỉ là id)                            |
| `pii_subject_keys` | `wrapped_dek`            | không (khoá)        | –                 | giải mã dữ liệu của người         | –                        | tới khi xoá              | **huỷ khoá** (đặt null)                    |
| `pii_values`       | `ciphertext`, `nonce`    | cá nhân (đã mã hoá) | bên mua           | tên, địa chỉ… khi cần cho hoá đơn | 6(1)(b), 6(1)(c)         | theo luật thuế           | huỷ khoá (bản mã còn nhưng không đọc được) |
| `pii_erasure_log`  | `requested_by`, `reason` | bí danh             | người yêu cầu xoá | chứng minh đã xử lý yêu cầu xoá   | 6(1)(c) (GDPR Điều 5(2)) | theo luật thuế           | giữ                                        |
| `legal_holds`      | `reason`                 | không               | –                 | lý do phải giữ                    | 6(1)(c)                  | tới `held_until`         | giữ                                        |

## Bảng hiện có

| Bảng                                                    | Cột có dữ liệu cá nhân                                | Loại                                                          | Chủ thể           | Mục đích                                                 | Cơ sở            | Thời hạn                      | Cách xoá                                               |
| ------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------- | ----------------- | -------------------------------------------------------- | ---------------- | ----------------------------- | ------------------------------------------------------ |
| `organizations`                                         | `name`                                                | không (tên công ty) hoặc cá nhân (người bán là cá nhân)       | bên bán           | tài khoản khách                                          | 6(1)(b)          | hết hợp đồng + theo luật thuế | giữ; **chưa chuyển – vòng sau** nếu là cá nhân         |
| `tax_registrations`                                     | `tax_id`                                              | cá nhân nếu bên bán là cá nhân                                | bên bán           | khai thuế                                                | 6(1)(c)          | theo luật thuế                | giữ                                                    |
| `parties`                                               | `display_name`                                        | **cá nhân**                                                   | bên mua           | hoá đơn                                                  | 6(1)(b), 6(1)(c) | theo luật thuế                | **chưa chuyển – vòng sau**                             |
| `parties`                                               | `country_code`, `kind`                                | bí danh                                                       | bên mua           | xác định nơi đánh thuế                                   | 6(1)(c)          | theo luật thuế                | giữ                                                    |
| `party_tax_ids`                                         | `tax_id`                                              | cá nhân nếu bên mua là cá nhân kinh doanh                     | bên mua           | B2B, đảo ngược nghĩa vụ thuế                             | 6(1)(c)          | theo luật thuế                | giữ                                                    |
| `tax_id_checks`                                         | `trader_name`, `trader_address`                       | **cá nhân**                                                   | bên mua           | bằng chứng kiểm tra VIES                                 | 6(1)(c)          | theo luật thuế                | **chưa chuyển – vòng sau**                             |
| `tax_id_checks`                                         | `raw_response`                                        | cá nhân (có thể chứa tên, địa chỉ)                            | bên mua           | bằng chứng                                               | 6(1)(c)          | theo luật thuế                | **chưa chuyển – vòng sau**                             |
| `identifiers`                                           | `value` (địa chỉ ví)                                  | bí danh                                                       | bên mua           | nhận lại khách                                           | 6(1)(b)          | theo luật thuế                | giữ                                                    |
| `agents`                                                | `external_ref`, `mandate`                             | bí danh                                                       | chủ agent         | chứng minh uỷ quyền                                      | 6(1)(b), 6(1)(f) | theo luật thuế                | giữ                                                    |
| `raw_events`                                            | `payload`                                             | **cá nhân** (bản gốc nhận được, có thể chứa tên, ví, mã thuế) | bên mua           | bằng chứng nguồn                                         | 6(1)(c), 6(1)(f) | theo luật thuế                | **chưa chuyển – vòng sau**                             |
| `transactions`                                          | `buyer_party_id`, `agent_id`                          | bí danh                                                       | bên mua           | thanh toán                                               | 6(1)(b)          | theo luật thuế                | giữ                                                    |
| `observations`                                          | `correlation_keys` (ví người trả)                     | bí danh                                                       | bên mua           | nối các lần thấy một payment                             | 6(1)(f)          | theo luật thuế                | giữ                                                    |
| `evidence`                                              | `value` (quốc gia IP, quốc gia khai)                  | bí danh                                                       | bên mua           | bằng chứng nơi tiêu dùng (QĐ thực thi 282/2011 Điều 24b) | 6(1)(c)          | theo luật thuế                | giữ                                                    |
| `fx_rates`, `rule_packs`, `jurisdictions`               | –                                                     | không                                                         | –                 | –                                                        | –                | –                             | –                                                      |
| `ledger_entries`                                        | `account`                                             | bí danh (chỉ id)                                              | –                 | sổ cái, chuỗi hash                                       | 6(1)(c)          | theo luật thuế                | giữ; **không bao giờ** ghi dữ liệu cá nhân thô vào đây |
| `supplies`                                              | `buyer_party_id`, `agent_id`, `description`           | bí danh (`description` không được chứa dữ liệu cá nhân)       | bên mua           | cung cấp                                                 | 6(1)(b)          | theo luật thuế                | giữ                                                    |
| `supply_events`                                         | `data`                                                | không (không được chứa dữ liệu cá nhân)                       | –                 | –                                                        | 6(1)(b)          | theo luật thuế                | giữ                                                    |
| `allocations`, `settlements`, `payouts`, `payout_items` | –                                                     | không                                                         | –                 | tiền                                                     | 6(1)(c)          | theo luật thuế                | giữ                                                    |
| `facts_snapshots`                                       | `content`                                             | bí danh (chỉ id, quốc gia, token; không tên hay mã thuế thô)  | bên mua           | tái lập quote                                            | 6(1)(c)          | theo luật thuế                | giữ                                                    |
| `tax_quotes`                                            | `tax_profile_ref` (sha256 của token), `seller_tax_id` | bí danh                                                       | bên mua, bên bán  | quote                                                    | 6(1)(b), 6(1)(c) | theo luật thuế                | giữ                                                    |
| `tax_quote_options`, `quote_events`                     | `pay_to` (ví bên bán)                                 | bí danh                                                       | bên bán           | quote                                                    | 6(1)(b)          | theo luật thuế                | giữ                                                    |
| `quote_bindings`                                        | –                                                     | không                                                         | –                 | –                                                        | 6(1)(b)          | theo luật thuế                | giữ                                                    |
| `tax_determinations`                                    | `liable_party_id`                                     | bí danh                                                       | bên chịu thuế     | kết quả thuế                                             | 6(1)(c)          | theo luật thuế                | giữ                                                    |
| `tax_settings`                                          | `approved_by`                                         | bí danh (id người duyệt)                                      | nhân viên bên bán | ai đã duyệt cài đặt                                      | 6(1)(c), 6(1)(f) | theo luật thuế                | giữ                                                    |
