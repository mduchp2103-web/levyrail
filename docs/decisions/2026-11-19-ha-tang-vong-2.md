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

## B. Inbox / outbox và webhook đi ra (migration 0012)

**Sơ đồ**

```
 nguồn ngoài ──► recordInbox ──► inbox_events        (chỉ ghi thêm; unique org+source+event_id)
                    │ trùng + đã xử lý (kết quả ≠ invalid) ──► trả "duplicate", KHÔNG xử lý lần hai
                    ▼
               xử lý (ingest → transactions, observations, …)
                    │
                    ├──► inbox_processing   (mỗi lần xử lý một dòng: attempt, result, error)
                    └──► enqueueEvent ──► outbox_events (CloudEvent, không có dữ liệu cá nhân)
                                              │ + một dòng outbox_deliveries `pending` cho mỗi endpoint đang bật và đăng ký loại sự kiện đó
                                              ▼
                       claimDueDeliveries (FOR UPDATE SKIP LOCKED) ──► deliver (ký Standard Webhooks) ──► máy chủ khách
                                              ▲                                   │
                                              └──── dòng `retry` mới ◄────────────┘ (2xx → `delivered`)
```

1. **Inbox của connector:** `source` = rail, `event_id` = `<source_ref>#<payload_hash>`; cùng nội dung gửi lại là cùng sự kiện. Bản ghi inbox được commit **trước** khi xử lý; kết quả `invalid` (ví dụ hoàn tiền đến trước giao dịch gốc) vẫn được gửi lại và xử lý lại. Trạng thái `created/observed/duplicate/conflict/invalid` của `ingest` giữ nguyên. Với CloudEvent từ API (phiên 2), dùng thẳng id CloudEvent làm `event_id`.
2. **Payload thô vào kho mã hoá:** `ingest(…, { kek })` ghi payload vào kho (chủ thể `tenant:<orgId>`, loại `inbox_payload`) và lưu `payload_pii_id`; không có `kek` thì để null. `raw_events.payload` vẫn còn đến PR D, lúc đó `kek` sẽ bắt buộc.
3. **Endpoint:** chỉ `https` (CHECK trong DB); secret `whsec_…` sinh ngẫu nhiên, nằm trong kho (chủ thể `webhook:<id>`), trả một lần khi đăng ký. Chỉ cột `active` đổi được, qua `set_webhook_endpoint_active()`; mỗi lần đổi ghi `webhook_endpoint_events`.
4. **Outbox không chứa dữ liệu cá nhân:** `enqueueEvent` từ chối sự kiện có khoá như `display_name`, `trader_name`, `email`… ở bất kỳ tầng nào; test quét thêm bảng.
5. **Chưa làm (ghi để sau):** chặn SSRF (địa chỉ nội bộ) khi đăng ký URL; hiện chỉ kiểm `https`. Cần quyết định khi mở cho khách thật.

**Bảng trạng thái giao webhook** (`outbox_deliveries`, chỉ ghi thêm; `seq` đếm dòng, `attempt` đếm lần gửi; dòng có `seq` lớn nhất là trạng thái hiện tại)

| Trạng thái  | Khi nào                                              | `next_attempt_at` | Bước tiếp theo                                    |
| ----------- | ---------------------------------------------------- | ----------------- | ------------------------------------------------- |
| `pending`   | `enqueueEvent` (attempt 0)                           | lúc tạo           | `claimDueDeliveries` thêm dòng `claimed`          |
| `claimed`   | worker nhận (cho thuê 5 phút)                        | hết hạn thuê      | `deliver` thêm kết quả; worker chết → tới hạn lại |
| `delivered` | máy chủ trả 2xx                                      | không có          | kết thúc                                          |
| `retry`     | lỗi, và lần thử sau còn trong 24 giờ                 | giờ thử lại       | được nhận lại                                     |
| `failed`    | lỗi, và lần thử sau quá 24 giờ kể từ lúc sự kiện tạo | không có          | kết thúc (không tự thử nữa)                       |

- **Lịch thử lại:** sau lần thất bại thứ _n_ chờ 30 giây × 2^(n−1) (30 s, 1 phút, 2 phút … 4 giờ 16 phút); nếu giờ thử tiếp rơi quá 24 giờ sau khi sự kiện được tạo thì ghi `failed`. Với lịch này có tối đa 12 lần gửi.
- **Giao ít nhất một lần:** worker chết sau khi gửi mà chưa ghi kết quả → gửi lại khi hết hạn thuê. `webhook-id` = id CloudEvent, giống nhau ở mọi lần thử; người nhận chống trùng bằng `webhook-id`.
- **Hai worker:** `claim_due_deliveries()` (SECURITY DEFINER, chạy xuyên khách) dùng `FOR UPDATE SKIP LOCKED`; ràng buộc unique `(event, endpoint, seq)` là lớp chặn thứ hai. Hàm này cho role ứng dụng gọi được: chỉ worker nội bộ được dùng nó.

## C. Bộ đếm ngưỡng và snapshot (migration 0013)

Phiên này chỉ **lưu và cộng**; luật "giao dịch nào được đếm" là của Obligation Engine (phiên 3).

1. **`obligation_counter_entries`** (chỉ ghi thêm): số tiền EUR chính xác (phân số), không âm; dấu do `entry_kind` quyết định (`add` cộng, `reverse` trừ). Duy nhất `(org, counter, source_id, entry_kind)`: ghi lại cùng nguồn là `duplicate`, không cộng hai lần. Với `reverse`, `source_id` là id của chính khoản hoàn tiền (để hoàn tiền từng phần nhiều lần không đụng nhau) và bắt buộc trỏ `reverses_entry_id` tới một `add` cùng khách, cùng counter, cùng năm (trigger kiểm).
2. **`obligation_snapshots`** (chỉ ghi thêm): mỗi lần tính thêm một dòng.
3. **Định nghĩa trạng thái** (`computeObligationSnapshot`, so bằng phân số):

| Trạng thái    | Điều kiện                                                                 |
| ------------- | ------------------------------------------------------------------------- |
| `exceeded`    | tổng năm nay **>** ngưỡng, hoặc tổng năm trước **>** ngưỡng               |
| `approaching` | không `exceeded` và tổng năm nay **≥ 80 %** ngưỡng (đúng 100 % chưa vượt) |
| `below`       | còn lại                                                                   |

"Vượt" là lớn hơn hẳn (Điều 59c: tổng "không vượt quá" 10 000 EUR). Năm = năm UTC của `as_of`; năm trước = năm đó trừ 1. 4. **Hai trục thời gian:** chỉ cộng dòng có `effective_at ≤ as_of` **và** `recorded_at ≤ known_at`. Sự kiện đến muộn không đổi điều đã biết trước đó (có test). 5. **Sự kiện:** khi trạng thái **tăng** lên `approaching` hoặc `exceeded` so với snapshot gần nhất (mặc định `below`), `enqueueEvent` xếp `com.levyrail.obligation.approaching|exceeded` trong cùng giao dịch. Không phát lại khi giữ nguyên hoặc hạ. 6. **Câu hỏi cho phiên 3:** ngưỡng và `rule_id` (ví dụ `EU.VAT.59c.threshold`) do bên gọi truyền vào; phiên này không giữ giá trị luật nào.
