# Quyết định: dữ liệu cá nhân trong hệ chỉ ghi thêm (18/11/2026)

Phiên 1, brief 11 v2, PR E (audit P1-08).

**Vấn đề:** nhiều bảng của Levyrail chỉ ghi thêm (ledger, raw_events, evidence…). Nếu dữ liệu cá nhân thô nằm ở đó thì không xoá được khi người đó yêu cầu theo GDPR Điều 17.

**Quyết định:**

1. **Luật mới:** từ nay dữ liệu cá nhân mới chỉ nằm trong kho mã hoá (`pii_values`). Bảng chỉ ghi thêm, hash, log và chuỗi khối chỉ chứa id hoặc token HMAC (`piiLookupToken`).
2. **Kho mã hoá, xoá bằng huỷ khoá (crypto-shredding):**
   - Mỗi chủ thể có một khoá dữ liệu (DEK) ngẫu nhiên 32 byte.
   - Khoá này được bọc bằng KEK, theo AES-256-GCM của `node:crypto`.
   - KEK lấy từ biến môi trường `LEVYRAIL_PII_KEK` (32 byte, base64). Bản sau sẽ dùng KMS. Khoá **không bao giờ** được commit.
   - Giá trị mã hoá AES-256-GCM, với AAD gồm org, khoá và loại dữ liệu, để không chép được bản mã sang chỗ khác.
   - Xoá một người = đặt `wrapped_dek` thành null. Bản mã vẫn còn (chỉ ghi thêm) nhưng không ai đọc được nữa.
3. **`pii_subject_keys` là bảng duy nhất có UPDATE:**
   - chỉ qua hàm SECURITY DEFINER `shred_pii_subject()`;
   - trigger chặn mọi thay đổi khác, kể cả với chủ bảng;
   - ứng dụng không có quyền UPDATE.
4. **Legal hold:** người đang bị giữ theo nghĩa vụ pháp lý (GDPR Điều 17(3)(b), ví dụ lưu chứng từ thuế) thì không huỷ khoá được. Hàm trả `refused_legal_hold`, và mọi lần thử đều ghi vào `pii_erasure_log`.
5. **Token tra cứu:** `piiLookupToken(orgId, value)` = HMAC-SHA256 theo khoá riêng của từng khách (dẫn xuất từ KEK bằng HKDF, salt là org id). Nhờ đó tìm được "mã thuế này đã gặp chưa" mà không lưu giá trị thô. Cùng một giá trị ở hai khách cho hai token khác nhau.
6. **Chuỗi hash của ledger không bị ảnh hưởng**, vì ledger chỉ chứa id (có test).
7. **Chưa làm trong PR này (vòng sau):** chuyển các cột cũ còn dữ liệu cá nhân thô sang kho. Đó là `parties.display_name`, `tax_id_checks.trader_name`, `tax_id_checks.trader_address`, `tax_id_checks.raw_response`, `raw_events.payload`. Danh sách đầy đủ ở `docs/privacy/data-map.md`.
