# Quyết định: hạ tầng dữ liệu vòng 2 (19/11/2026)

Phiên 1, brief 15. Mỗi PR thêm một mục vào file này.

## A. API key và Idempotency-Key (migration 0011)

**API key** (`api_keys`, `api_key_events`):

1. Dạng khoá: `lr_test_` hoặc `lr_live_` + 8 ký tự a-z0-9 (phần công khai, cột `prefix`), dấu `_`, rồi 43 ký tự base64url (32 byte ngẫu nhiên). Khoá đầy đủ chỉ trả **một lần** khi tạo.
2. Chỉ lưu `secret_hash` = HMAC-SHA256(pepper, phần bí mật). Pepper lấy từ `LEVYRAIL_API_KEY_PEPPER` (≥ 32 ký tự), không bao giờ vào cơ sở dữ liệu hay git.
3. `verifyApiKey` chạy khi chưa biết khách, nên tra theo prefix bằng hàm SECURITY DEFINER `find_api_key` (bỏ qua RLS, chỉ trả HMAC). So sánh bằng `timingSafeEqual`; prefix lạ vẫn tính HMAC để thời gian gần như nhau. Lỗi là `ApiKeyError` (`malformed|unknown|bad_secret|revoked`) – phía API luôn trả 401, lý do chỉ để log.
4. Cột duy nhất được đổi là `revoked_at`, và chỉ qua `revoke_api_key()` (trigger chặn mọi đường khác, kể cả chủ bảng). Mỗi lần thu hồi ghi một dòng `api_key_events` (chỉ ghi thêm). Thu hồi khoá của khách khác → "not found".
5. Chữ ký hàm giữ như brief; thêm tham số tuỳ chọn cuối `options { pepper, mode }` (để test). `createApiKey`/`revokeApiKey` gọi trong `withOrg`; `verifyApiKey` gọi trực tiếp.

**Idempotency** (`idempotency_keys`):

1. **Bảng đệm, không phải sổ**: được UPDATE (hoàn tất) và DELETE (hết hạn). Không có trigger chỉ-ghi-thêm. Bằng chứng nằm ở các bảng chỉ ghi thêm mà request đã ghi.
2. Khoá chính `(org_id, key)`. `expires_at ≥ created_at + 24 giờ` (có CHECK). Dòng hết hạn được chiếm lại ngay.
3. `beginIdempotent` dùng `INSERT … ON CONFLICT DO UPDATE … WHERE expires_at <= now`: hai request đồng thời cùng khoá → một `new`, còn lại `in_flight`. So sánh dùng `compareIdempotent` của contracts. `replay` trả `responseStatus` và `responseBody`.
4. Request đang `in_flight` mà tiến trình chết sẽ kẹt tới khi hết hạn (24 giờ); chấp nhận ở bản này.
5. `purgeExpiredIdempotency(db, now)` (thêm tham số `db` so với brief) gọi hàm SECURITY DEFINER xoá hết dòng hết hạn của mọi khách.
6. `response_body` không được chứa dữ liệu cá nhân (nó bị xoá sau hạn, nhưng không mã hoá).
