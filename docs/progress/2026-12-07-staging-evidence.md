# Bằng chứng kiểm staging, 7/12/2026 [C2]

```
Release levyrail-api @ a6a3232 · 2026-12-07 · người chạy C2 · chế độ (A): LEVYRAIL_ENV=staging, email outbox, human check fake · chạy lại §2.8–2.9 @ c7f6ffe2 (SHA từ Điều phối) 10/12
§1 /health 200 ✅ · /ready 200 ✅ (qua hành trình e2e; hb và errors5m chưa ghi) · SHA khớp ⏸ (cần Render Dashboard) · web ⏸ (chưa chạy) · probe ⏸ · log ⏸ (cần Render Dashboard, C2 không có)
§2.1 ✅ (qua API) · 2.2 ⏸ (chế độ B) · 2.3 ✅ (header Set-Cookie, chưa xem DevTools) · 2.4 ✅ · 2.5 ⏸ (chờ 15 phút, chưa chạy)
§2.6 ⚠ (mã và body ✅, thời gian chưa đủ mẫu) · 2.7 ⏸ (cần Turnstile thật) · 2.8 ⚠ (10/12, hops=2: trần 3 đúng; chưa kiểm outbox và IP khác) · 2.9 ⚠ (10/12: 429 là trần IP 10/giờ, chưa phải giới hạn theo email; chưa đếm thư) · 2.10 ⏸ (cần log Render) · 2.11 ⏸ (chờ LEV-006 trên staging)
§3.1 ⏸ (cần psql/Render Shell) · 3.2 ✅ · 3.3 ⏸ (bước ở dashboard; phía API ✅) · 3.4 ⚠ (8 xanh, 1 đỏ do harness: F2, 17 todo)
§4.1 ✅ · 4.2 ✅ · 4.3 ✅ · 4.4 ✅ · 4.5 ✅ · 4.6 ✅ · 4.7 ⏸ (đã deploy 10/12, chưa kiểm lại) · 4.8 ⏸ (cần giao diện web) · thời gian chặn: 0,6 s
§5 ⏸ (cần Render Dashboard) · §6 W ⚠ (c đo 7/12, hops=2 đã đặt và đo lại 10/12; a, b, d và mạng khác chưa)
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
turnstile_failed`. Với human check `fake`, chỉ token cố định `fake-human-token` qua (token khác → `400 turnstile_failed`): bước thật cần Turnstile thật.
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

- **F1 (issue #871). Hai giới hạn theo IP không hành xử như cấu hình, và `LEVYRAIL_TRUSTED_PROXY_HOPS=0` không có phép
  đo (kiểm tra W chưa xong).** Từ một địa chỉ ra ngoài duy nhất: (a) đăng ký tài khoản mới bị `429
rate_limited` (`RateLimit-Limit: 3`) chỉ sau ít nhất 8 tài khoản mới trong ngày, trong khi giới hạn là 3; (b) 15 lần
  `POST /v1/auth/magic-link` liên tiếp (mặc định 10 mỗi giờ) không lần nào bị `429`. Cả hai khớp với giả
  thuyết "API đang đếm theo địa chỉ socket của proxy Render, và địa chỉ đó đổi giữa các request" (nhiều
  proxy phía trước), nên giới hạn không gắn với người dùng thật. Chưa chứng minh. Lưu ý: giả định ghi
  trong `render.yaml:88-91` và `docs/lev-005/runbook-staging.md:76` là "hops=0 thì mọi người chung một
  địa chỉ, giới hạn quá chặt", trái với điều quan sát được; hai chỗ đó cần sửa sau kiểm tra W. Lời giải
  thích thay thế chỉ áp dụng cho (b): `LEVYRAIL_RL_MAGIC_IP_PER_HOUR` có thể đã đặt cao ở staging; (a)
  không phải lỗi cấu hình vì phản hồi cho thấy `RateLimit-Limit: 3`. Việc cần làm ở Render, theo
  runbook-staging mục W: (1) đọc `LEVYRAIL_RL_MAGIC_IP_PER_HOUR` và `LEVYRAIL_SIGNUPS_PER_IP_DAY` trên
  `levyrail-api`; (2) kiểm tra giả thuyết: địa chỉ socket có đổi giữa các request không. Với hops=0 API
  bỏ qua và không ghi `X-Forwarded-For`, nên cần bật tạm một dòng log địa chỉ socket và header này, rồi
  đếm số phần tử ở đường qua web và đường gọi thẳng; (3) quyết định `LEVYRAIL_TRUSTED_PROXY_HOPS`; (4)
  chạy lại §2.8–§2.9. Trước khi xong, không dựa vào giới hạn theo IP để chống lạm dụng. Địa chỉ
  ra ngoài của C2 (7/12) bị chặn đăng ký mới đến 00:00 UTC.
- **F1 — đã đo (check W, 7/12 ~22:12Z, staging `fcb4f52f`).** `GET /internal/e2e/client-address`, 12 lần: `forwarded_for_count` luôn 2; `socket` đổi giữa 3 địa chỉ 10.x; mục cuối của `X-Forwarded-For` đổi giữa ít nhất 4 địa chỉ (cạnh Render); mục đầu (client) ổn định giữa các lần. Thêm `X-Forwarded-For: 1.2.3.4` giả: count 3, mục giả ở ngoài cùng bên trái, hai mục thật giữ nguyên. Kết luận: giả thuyết đúng (hops=0 đếm theo socket đổi, giới hạn chia theo proxy) và `LEVYRAIL_TRUSTED_PROXY_HOPS=2`. Hạn chế: mẫu từ một mạng (egress sandbox), cần một mạng khác xác nhận `forwarded_for_count=2`; `levyrail-mcp` chưa đo. §2.8–§2.9 chạy lại sau khi Đức đặt `2` ở `levyrail-api` (cần Restart).
- **F1 — chạy lại sau deploy (10/12, 00:55–01:05Z; Điều phối chốt SHA deploy `c7f6ffe2`, mình không đối chiếu được SHA với Render).** `post-deploy.sh`: `/ready` 200, `/health` 200, `/v1/auth/providers` 200 (`["google","github"]`), `hops` = 2. §2.8: kịch bản 12 lần đăng ký từ một IP, dừng ở lần 4: lần 1–3 `verify` 200, lần 4 → 429 `rate_limited`, `Retry-After: 83029` (đến 00:00Z 11/12), `RateLimit-Limit: 3`; chưa kiểm outbox và chưa thử từ IP khác. **§2.9 chưa chứng minh:** cùng một email xin liên kết, 5 lần được nhận rồi lần 6 → 429 `Retry-After: 216` với `RateLimit-Limit: 10`; đó là trần IP `LEVYRAIL_RL_MAGIC_IP_PER_HOUR` (mặc định 10; IP này đã gửi 4 yêu cầu ở §2.8 và 1 yêu cầu địa chỉ lạ trước đó, tức là yêu cầu thứ 11), không phải giới hạn theo email; chưa đếm thư trong outbox. Phép thử token rỗng cho 429 vì cùng trần IP, nên chưa kết luận. §2.6 và §4.7 chưa chạy lại (§4.7 cần khoá agent của org A và một lần Restart; §2.6 cần địa chỉ đã biết); chạy lại sau khi trần IP/giờ và hạn mức đăng ký (00:00Z 11/12) làm mới. Hạn chế như trên: một mạng (egress sandbox). Đăng nhập Google/GitHub thật: chờ Đức bấm.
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
- §1 web, probe, log; §2.2/2.5/2.7/2.10; §3.1 (psql); §5 rollback; W (F1: a, b, d, mạng khác); §2.6, §2.7 (token rỗng), §2.8 (outbox, IP khác), §2.9 (giới hạn theo email) và §4.7 sau deploy; chế độ (B) thư thật.
