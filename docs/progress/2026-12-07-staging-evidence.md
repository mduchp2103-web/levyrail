# Bằng chứng kiểm staging, 7/12/2026 [C2]

```
Release levyrail-api @ a6a3232 · 2026-12-07 · người chạy C2 · chế độ (A): LEVYRAIL_ENV=staging, email outbox, human check fake
§1 /health 200 ✅ · /ready 200 ✅ (qua hành trình e2e) · web ⏸ · probe ⏸ · log ⏸ (cần Render Dashboard, C2 không có)
§2.1 ✅ · 2.2 ⏸ (chế độ B) · 2.3 ✅ (header Set-Cookie, chưa xem DevTools) · 2.4 ✅ · 2.5 ⏸ (chờ 15 phút, chưa chạy)
§2.6 ✅ (cùng mã, cùng body) · 2.7 ⏸ (cần Turnstile thật) · 2.8 ⚠ (F1) · 2.9 ❌ (F1) · 2.10 ⏸ (cần log Render) · 2.11 ⏸
§3.1 ⏸ (cần psql/Render Shell) · 3.2 ✅ · 3.3 ✅ phía API, ⏸ phía giao diện · 3.4 ✅ (8 xanh, 1 đỏ do harness: F2, 17 todo)
§4.1 ✅ · 4.2 ✅ · 4.3 ✅ · 4.4 ✅ · 4.5 ✅ · 4.6 ✅ (thời gian chặn: 0,6 s) · 4.7 ⏸ (cần Restart ở Render) · 4.8 ⏸
§5 ⏸ · §6 W ⏸ (F1)
```

Cách chạy: từ container của C2, qua một proxy chuyển tiếp có sẵn trong sandbox (một địa chỉ ra ngoài
duy nhất). Không có bí mật nào trong tệp này; địa chỉ email đều là `@example.com`, tạo riêng cho lượt này.

## Kết quả theo bước

- **§2.1/2.4/2.6.** `POST /v1/auth/magic-link` → `202 {"status":"sent"}` cho địa chỉ có sẵn và chưa
  từng thấy, cùng một body. Link đọc được từ outbox; verify lần hai cùng token → `400 invalid_token`,
  không có cookie. Thời gian trả lời một mẫu mỗi bên (658 ms và 368 ms): chưa đủ mẫu để nói "không khác
  rõ rệt", ghi lại để đo kỹ hơn nếu cần.
- **§2.3.** Cookie phiên `__Host-levyrail_session`: `Path=/; Secure; SameSite=Strict; HttpOnly`, không
  `Domain`. Cookie CSRF `__Host-levyrail_csrf`: cùng thuộc tính, không `HttpOnly`.
- **§2.7 (chế độ A).** Không gửi `turnstile_token` → `400 validation_failed`; token rỗng → `400
  turnstile_failed`. Với human check `fake`, token bất kỳ khác rỗng đều qua: bước thật cần Turnstile thật.
- **§3.2/3.3.** Hai org (A, B) từ hai email. Với key của B: `GET /v1/actions/<id của A>`, `…/receipt`,
  `POST …/execution-token` và `POST /v1/approvals/<id của A>/decision` đều `404`, **body giống hệt** một id
  không tồn tại (so cả body, đã che id). Phiên của B đọc action của A → `404`, cũng giống hệt. `GET
  /v1/usage` của B không tăng khi A tạo action (A 2, B 0). `GET /v1/policy` và `/v1/kill-switch` của mỗi bên
  không chứa id org của bên kia. `POST /v1/actions` với `org_id` của A trong body, bằng key của B → `400
  validation_failed` (trường lạ), không tạo gì ở org A. Key agent trước khi được duyệt xin token → `409`.
- **§4.** Chạy bằng phiên của người (có CSRF) và hai key agent của A, một key của B.
  `POST /v1/kill-switch` scope `org` → `201`; ngay sau đó key agent của A đề xuất → `403
  kill_switch_active` (scope `org`) sau 0,6 s tính từ lúc bấm (gồm cả mạng), usage của A không tăng; key
  agent của B đề xuất bình thường, `GET /v1/kill-switch` của B → org `off`. Key agent của A tự tắt switch →
  `403 forbidden_scope`, switch vẫn `on`. Tắt org rồi bật switch scope `api_key` cho key A1: A1 → `403
  kill_switch_active` (scope `api_key`), key A2 của cùng org → bình thường; tắt → cả hai lại đề xuất được,
  `GET` ghi đúng `since`. Cuối cùng **switch org A đang để BẬT** cho bước 4.7.

## Phát hiện

- **F1. Hai giới hạn theo IP không hành xử như cấu hình, và `LEVYRAIL_TRUSTED_PROXY_HOPS=0` không có phép
  đo (kiểm tra W chưa xong).** Từ một địa chỉ ra ngoài duy nhất: (a) đăng ký tài khoản mới bị `429
  rate_limited` (`RateLimit-Limit: 3`) chỉ sau ít nhất 8 tài khoản mới trong ngày, trong khi giới hạn là 3; (b) 15 lần
  `POST /v1/auth/magic-link` liên tiếp (mặc định 10 mỗi giờ) không lần nào bị `429`. Cả hai khớp với giả
  thuyết "API đang đếm theo địa chỉ socket của proxy Render, và địa chỉ đó đổi giữa các request" (nhiều
  proxy phía trước), nên giới hạn không gắn với người dùng thật. Chưa chứng minh: cũng có thể
  `LEVYRAIL_RL_MAGIC_IP_PER_HOUR` đã được đặt cao ở staging. Việc cần làm ở Render, theo runbook-staging
  mục W: (1) đọc `LEVYRAIL_RL_MAGIC_IP_PER_HOUR` và `LEVYRAIL_SIGNUPS_PER_IP_DAY` trên `levyrail-api`; (2)
  đếm số phần tử `X-Forwarded-For` mà API nhận ở đường qua web và đường gọi thẳng; (3) quyết định
  `LEVYRAIL_TRUSTED_PROXY_HOPS`. Trước khi xong, không dựa vào giới hạn theo IP để chống lạm dụng. Địa chỉ
  ra ngoài của C2 hiện bị chặn đăng ký mới đến 00:00 UTC.
- **F2. Một bước của hành trình e2e đỏ chỉ vì harness.** Test "outbox không có secret / sai secret / địa
  chỉ chưa gửi → 404 như đường lạ" nhận `200`: proxy sandbox gắn secret e2e thật vào mọi request tới máy chủ
  API. Gọi trực tiếp: sai secret + địa chỉ có thật → `404`; không có secret + địa chỉ chưa gửi → `404`. Đây
  không phải lỗi sản phẩm; test chạy đúng khi người chạy có secret của chính mình (không qua proxy gắn
  header).
- **F3. Hạn mức action staging là 20 mỗi ngày, trang landing nói 100.** `GET /v1/usage` trả `limit 20`,
  khớp cột "tuần đầu" của `docs/lev-005/runbook-staging.md`. Landing nói 100 mỗi ngày (mặc định của mã).
  Khi mở beta thì đặt `LEVYRAIL_FREE_DAILY_ACTIONS=100` cho khớp, hoặc đổi chữ trên landing.
- **F4. Ngân sách của workspace mẫu là USD.** Đề xuất action với ước tính EUR bị `422 budget_unavailable`;
  USD thì được. Prompt cài đặt và SDK dùng USD; nếu có người dùng EUR thì lỗi này sẽ gặp (chưa phải việc
  của lượt kiểm này).

## Còn lại (cần người, không phải C2)

- 4.7 Restart `levyrail-api`, rồi kiểm lại: key agent của org A (thuộc phiên `c2-s3-a-*`) vẫn bị `403
  kill_switch_active`. Sau đó tắt switch (hoặc bỏ tài khoản thử).
- §1 web, probe, log; §2.2/2.5/2.7/2.10; §3.1 (psql); §5 rollback; W (F1); chế độ (B) thư thật.
