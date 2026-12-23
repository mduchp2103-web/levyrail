# Kiểm staging sau deploy (C6, 2/12)

Dành cho người chạy release trên staging (founder, hoặc phiên được giao). Trả lời một câu: **sau
khi deploy xong, phải kiểm gì để biết staging đúng**, theo thứ tự, mỗi bước bao lâu, đỏ thì làm gì.

Không thay `docs/lev-005/runbook-staging.md` (cách deploy, biến, backup) hay
`docs/lev-005/deploy-spec.md` §7–§8 (release, kiểm release của ADR-003): file này trỏ tới chúng
và thêm phần chúng chưa có — magic link thật, hai tenant qua API, kill switch, diễn tập rollback.

**Quy ước.** Mỗi kiểm tra ghi một dòng vào bằng chứng release (mẫu ở §7): SHA, giờ UTC, kết quả,
người chạy. **Một dòng đỏ chặn mở onboarding** cho tới khi chủ vùng sửa và kiểm lại. Không sửa
cấu hình hay test để một dòng thành xanh (luật 9); ghi đỏ, mở issue cho chủ vùng.

Không dán secret, khoá API, link đăng nhập hay địa chỉ email thật vào bằng chứng, issue hay #278:
ghi "có/không", mã trạng thái, mã lỗi.

## 0. Khi nào chạy phần nào

| Lúc                                                                                 | Chạy       |
| ----------------------------------------------------------------------------------- | ---------- |
| Mọi release (kể cả chỉ đổi web)                                                     | §1         |
| Release đầu tiên; release đổi `apps/api/src/auth/**`, email, Turnstile, giới hạn IP | §1, §2 (A) |
| Một lần trước beta kín, rồi khi đổi miền gửi hoặc khoá Resend                       | §2 (B)     |
| Release đầu tiên; release có migration mới                                          | §1, §3, §4 |
| Một lần trước khách đầu tiên (18–21/12), và sau khi đổi quy trình release           | §1–§6      |

## 1. Sau mỗi deploy (~5 phút)

1. **SHA đúng.** Ở Render, `levyrail-api`, `levyrail-worker`, `levyrail-web` (và `probe`,
   `backup` nếu release đụng chúng) đều đang chạy **cùng SHA** của `main` có CI xanh. Khác SHA →
   chưa xong release (runbook-staging §2 bước 4).
2. **`GET /health`** → 200.
3. **`GET /ready`** → 200, body `status: "ready"`, `worker.heartbeat_age_ms` dưới 10 000 (không
   `null`), header `Levyrail-Schema: current` (sau release có migration) hoặc `ahead` (chỉ khi
   đang rollback, §5). `Cache-Control: no-store`. Header `Levyrail-Env` (from the release with issue #1909): `staging` on staging, `production` on the live service (`docs/runbook/staging-to-production.md` §2); a wrong value stops the check. 503 → đọc `reason` (`database` hoặc `schema`):
   `schema` sau release = job migrate chưa chạy hoặc chạy ở SHA khác.
   - Khi #641 đã merge: header `Levyrail-Errors-5m` có mặt; ngay sau deploy là `0`. Số > 0 khi
     chưa ai dùng → mở log api tìm lỗi 500 trước khi đi tiếp.
   - `/ready` không có credential: body và header **không** được chứa tên org, email, đường
     dẫn request, chuỗi kết nối hay thông báo lỗi của database. Thấy bất kỳ thứ gì như vậy → đỏ.
4. **Qua web.** `https://<web>/v1/session` không cookie → cùng mã trạng thái và body lỗi như gọi
   thẳng API (thường 401). Khác → rewrite sai (runbook-staging §4, kiểm tra W).
5. **Probe.** Lần chạy kế tiếp của `levyrail-probe` (≤ 5 phút) thành công; không có email cảnh
   báo mới của Render.
6. **Log khởi động.** Log api không có `database role check failed`, worker không lặp lỗi kết nối.

## 2. Magic link thật (Resend) và chống lạm dụng free tier (~15 phút)

Staging chạy hai chế độ (điều phối trả lời thay founder, #278 7360619995):

- **(A) Thường ngày:** `LEVYRAIL_ENV=staging`, `LEVYRAIL_EMAIL_PROVIDER=outbox`, không thư nào
  gửi ra ngoài. Mọi lượt kiểm tự động, test tải và thử lạm dụng chạy ở chế độ này. "Có email
  hay không" thì đọc `GET /internal/e2e/outbox` (`Authorization: Bearer <LEVYRAIL_E2E_SECRET>`; xem
  `tests/e2e/README.md`), thay cho hộp thư. Cấu hình theo `docs/lev-005/deploy-spec.md` §4,
  hàng "Staging that runs the end-to-end test" (một instance api: outbox nằm trong bộ nhớ).
- **(B) Cửa sổ thư thật, ngắn:** một lần trước beta kín. Trên staging đặt
  `LEVYRAIL_EMAIL_PROVIDER=resend` cùng `LEVYRAIL_RESEND_API_KEY`, `LEVYRAIL_EMAIL_FROM` và
  Turnstile thật (bỏ `LEVYRAIL_HUMAN_CHECK=fake`); miền gửi phải đã xác minh ở Resend. Thư chỉ
  gửi tới hộp thư của founder. Chạy xong các bước có nhãn (B) thì **trả về (A)** ngay: đặt lại
  `outbox` và human check `fake`, deploy, rồi chạy lại §1. Ghi giờ mở và giờ đóng cửa sổ vào
  §7. Mã cho phép `resend` trên `staging` (`apps/api/src/auth/config.ts`).
- Môi trường beta có khách thật chạy `production` với Resend. Ở đó chỉ chạy bước 1–3 và 10,
  dùng hộp thư của founder.

Mỗi bước dưới đây ghi chế độ của nó. Thiếu điều kiện của chế độ đó thì ghi "chưa chạy được,
thiếu X", không đánh xanh.

Ở (B) dùng hai hộp thư thật của founder (gọi là **A** và **B**); ở (A) dùng hai địa chỉ bất
kỳ rồi đọc outbox. Cần một trình duyệt thường và một cửa sổ ẩn danh.

1. **Gửi.** (A, B) Trên web, nhập email A, qua Turnstile, gửi. Trang nói "đã gửi" (không nói email có
   tài khoản hay chưa). Ở (B): email tới trong 2 phút, không vào spam.
   Ở (A): outbox có đúng một thư cho địa chỉ đó.
2. **Email đúng.** (B) Người gửi là miền của Levyrail (không `resend.dev`); header
   `Authentication-Results` có `spf=pass` và `dkim=pass`; link trỏ tới **miền web của staging**,
   `https`; email không chứa gì khác ngoài link và câu hướng dẫn (không mã khoá API, không tên org
   của người khác). **Link không bị Resend viết lại**: href phải là đúng địa chỉ web của
   staging, không phải một địa chỉ chuyển hướng của Resend. Bị viết lại → tắt _click tracking_ và
   _open tracking_ của miền gửi ở Resend (Domains → miền → Configuration), xin link mới, kiểm lại:
   bật thì token đăng nhập đi qua máy chủ của bên thứ ba và nằm trong log của họ (review #648, N1).
3. **Đăng nhập.** (A, B) Bấm link → vào được workspace của A. Cookie phiên có `Secure`, `HttpOnly`,
   `SameSite=Strict`, `Path=/`, không `Domain`; cookie CSRF không `HttpOnly` (đúng thiết kế) — xem
   trong DevTools.
4. **Một lần.** (A) Bấm lại đúng link đó (cửa sổ ẩn danh) → bị từ chối, không đăng nhập.
5. **Hết hạn.** (A) Xin link mới, chờ quá thời hạn của link (15 phút: `magicLinkTtlSeconds`, mặc
   định 900 trong `apps/api/src/auth/magic-link.ts`), bấm → bị từ chối.
6. **Không dò email.** (A) Gửi cho một địa chỉ chưa từng đăng ký và cho A: cùng mã trạng thái, cùng
   body, thời gian trả lời không khác rõ rệt.
7. **Turnstile.** (B: cần Turnstile thật) `POST /v1/auth/magic-link` bằng `curl` không token Turnstile, hoặc token bịa →
   bị từ chối (4xx), **không** có email nào được gửi (kiểm hộp thư và trang Logs của Resend).
   Ở (A) human check là `fake`, nên bước này không chạy ở chế độ đó.
8. **Giới hạn theo IP.** (A) Từ cùng một IP, đăng ký số tài khoản mới vượt
   `LEVYRAIL_SIGNUPS_PER_IP_DAY` (tuần đầu: 3) bằng các alias `a+1@…`, `a+2@…` → lần vượt bị
   `429`, outbox không có thư mới. **Trước bước này phải xong kiểm tra W** (`LEVYRAIL_TRUSTED_PROXY_HOPS`):
   nếu API thấy địa chỉ proxy của Render, mọi người dùng chung hạn mức — ghi rõ giá trị
   `LEVYRAIL_TRUSTED_PROXY_HOPS` đang dùng. Kiểm thêm từ một IP khác (mạng điện thoại): vẫn đăng
   ký được.
9. **Giới hạn tốc độ.** (A) Gửi liên tục `POST /v1/auth/magic-link` cho cùng một email → tới ngưỡng
   thì `429` có `Retry-After`; outbox không có nhiều thư hơn số giới hạn cho phép.
10. **Log sạch.** (A, B) Xuất log api trong khoảng của §2 (mỗi chế độ một lần), chạy
    `infra/checks/log-scan.sh <file> <phần trước @ của email A>`: phải thoát 0 (log không chứa
    email, link hay token).
11. **Account lock** (A; khi LEV-006/#628 đã vào staging): khoá tài khoản B theo spec
    `docs/lev-012/spec.md` §5.3 → B xin link mới không đăng nhập được, key của B bị từ chối; mở
    khoá → lại được.

## 3. Hai tenant (~15 phút)

1. **RLS trên database.** Job `tsx infra/checks/rls-smoke.ts` theo runbook-staging §5 dòng 2
   (sau seed, trước khi có org khác; đọc kỹ điều kiện ở đó). Kết quả: dòng `ok`, mã thoát 0.
2. **Qua API, hai org thật.** A và B (từ §2, hoặc tài khoản demo của seed) mỗi bên tạo một API
   key ở dashboard. Với key của A tạo một action (theo workflow mẫu). Rồi với key của **B**:
   - `GET /v1/actions/<id của A>` → **404** với body lỗi chung, giống hệt một id không tồn tại
     (so cả body, không chỉ mã);
   - `GET /v1/usage`, `GET /v1/policy`, `GET /v1/kill-switch` → chỉ số liệu của B (usage của B
     không tăng khi A tạo action);
   - gửi `org_id` hay `client_id` của A trong body của một `POST` → bị từ chối hoặc bỏ qua, không
     bao giờ tạo gì trong org A (luật 2).
3. **Dashboard.** Đăng nhập B: không thấy action, key, policy nào của A; đổi id trong URL thành id
   của A → trang "không tìm thấy", không lộ tiêu đề hay số tiền.
4. **Hành trình e2e.** `tests/e2e/journey.test.ts` (README trong thư mục đó) chạy với
   `E2E_BASE_URL` của staging: mọi bước không phải `todo` xanh. **Lưu ý cấu hình:** hành trình đọc
   magic link qua `/internal/e2e/outbox`, chỉ có khi `LEVYRAIL_ENV=staging` và
   `LEVYRAIL_EMAIL_PROVIDER=outbox`; còn runbook-staging nói staging chạy `LEVYRAIL_ENV=production`
   để giống hệt production. Hai điều này không cùng đúng trên một stack — **câu hỏi mở cho founder
   và C2** (§8). Cho tới khi chốt: chạy e2e trên stack riêng hoặc trong một khung giờ đổi biến có
   ghi lại, rồi đặt lại và chạy lại §1, §2.

## 4. Kill switch (~10 phút)

Cần A và B, mỗi bên một key agent (không gắn người) và phiên dashboard.

1. **Bật cho org A** từ dashboard của A (hoặc `POST /v1/kill-switch` bằng credential của
   **người**, scope `org`, `state: "on"`, có lý do) → 201. Đo thời gian từ lúc bấm tới khi bước 2
   bị chặn; ghi vào bằng chứng.
2. Key agent của A đề xuất action → **`kill_switch_active`** (scope `org`); không action nào được
   tạo, usage của A không tăng.
3. **Không lan sang tenant khác.** Key agent của B đề xuất cùng lúc → bình thường.
   `GET /v1/kill-switch` của B → org `off`.
4. **Agent không tự gỡ được.** Key agent của A gọi `POST /v1/kill-switch` tắt đi → bị từ chối
   (`wrong_principal_kind` hoặc thiếu scope); switch vẫn `on`.
5. **Theo key.** Tắt switch org; bật switch scope `api_key` cho một key của A → key đó bị chặn,
   key khác của A vẫn đề xuất được.
6. **Tắt hết** → mọi key của A đề xuất lại được. `GET /v1/kill-switch` ghi đúng `since`.
7. **Qua restart.** Bật lại switch org A, restart `levyrail-api` (Dashboard → Restart), kiểm
   bước 2 lần nữa (switch nằm ở database, không ở bộ nhớ), rồi tắt.
8. Màn kill switch trên web nói đúng trạng thái (câu chữ của #631: chỉ nói switch workspace đang
   tắt/bật, không hứa gì thêm).

## 5. Diễn tập rollback (~20 phút, một lần trước khách đầu tiên)

Mục đích: chứng minh runbook-staging §3 chạy được trên Render thật (chưa ai thử).

1. Ghi SHA hiện tại **N** và SHA tốt trước đó **P** (release trước, CI xanh). Nếu giữa P và N có
   migration: kiểm nó tương thích ngược (thêm, không bỏ/đổi) và journal `when` của P không muộn hơn
   migration mới (deploy-spec §7: 0022/0023 là ngoại lệ đã biết; nếu P dừng ở 0022 thì **không**
   diễn tập với P đó, chọn P khác).
2. Deploy `levyrail-api`, `levyrail-worker`, `levyrail-web` về **P** (không chạy migrate). Đo
   thời gian tới khi cả ba khoẻ.
3. §1 với P: `/ready` 200, `Levyrail-Schema: ahead` nếu có migration giữa P và N, `current` nếu
   không. 503 → đọc body, mở issue cho C2, roll forward ngay (bước 5).
4. Một lượt ngắn: đăng nhập A, đề xuất một action, `GET` lại nó; B vẫn 404 với action đó.
5. **Roll forward** về N theo runbook-staging §2 bước 4 (không chạy lại migrate). §1 với N.
6. Thử nút _Rollback_ của Render (trang Deploys) cho riêng `levyrail-web` rồi deploy lại N: ghi
   lại nó có dùng đúng build cũ không.
7. Ghi tổng thời gian rollback và roll forward, và mọi bước runbook sai/thiếu → issue cho C2.

## 6. Các kiểm tra đã có ở chỗ khác (chỉ ghi kết quả)

Theo `docs/lev-005/runbook-staging.md` §5 (ADR-003, ADR-005a): (1) role, (2) RLS
(`rls-smoke`, cũng là §3.1 ở đây), (3) PITR + `verify-restore.sh`, (4) HTTPS ra ngoài, (5) log
không chứa nội dung khách, (W) rewrite và số proxy. Backup đêm đầu: log có `backup ok:` và bucket
có hai tệp mới (runbook-staging §7). Load test của C4 (runbook-staging §8): **sau** đó phải chạy
lại §2.8–§2.9 ở giá trị thật để chứng minh hạn mức đã đặt lại.

## 7. Mẫu bằng chứng

Mỗi lần kiểm ghi vào `docs/progress/<ngày>-staging-evidence.md` (một PR docs), hoặc nơi founder
chọn:

```
Release <SHA> · <ngày> · người chạy <Cn/founder>
§1 SHA khớp ✅ · /health 200 ✅ · /ready 200 current hb=<ms> errors5m=<n> ✅ · web ✅ · probe ✅ · log ✅
§2.1 … §2.11: ✅ / ❌ <mã, issue #> / ⏸ chưa chạy được: <thiếu gì>
§3.1 … §3.4
§4.1 … §4.8 (thời gian chặn: <s>)
§5 (P=<SHA>, rollback <phút>, forward <phút>)
§6 (1)…(5), (W)
```

## 8. Câu hỏi mở và phụ thuộc

- **Chế độ staging (đã chốt 2/12, #278 7360619995):** `staging` + `outbox` thường ngày; một cửa
  sổ Resend thật trước beta kín (§2 (B)); beta có khách thật mới dùng `production` + Resend.
  `docs/lev-005/runbook-staging.md` (vùng C2/C7) nói staging chạy `production`: lệch với quyết
  định này, C6 báo C2 ở #278, không sửa chéo.
- **Resend:** bộ gửi #648 (1/3) và cấu hình khởi động #673 (2/3) đã merge; `render.yaml` #681
  (3/3) theo sau. §2 (B) chạy được khi cả ba đã deploy (ADR-005 §8 mục 6:
  `LEVYRAIL_EMAIL_PROVIDER=resend`, `LEVYRAIL_RESEND_API_KEY`, `LEVYRAIL_EMAIL_FROM`).
- **Turnstile:** `levyrail-web` lấy site key lúc build; đổi khoá phải build lại web.
- **5xx trên `/ready`:** header `Levyrail-Errors-5m` từ #641 (`0057c99`); probe đọc nó và bật
  luật `api_5xx_rate` ở #656. Probe mới cần API từ `0057c99`: rollback api thì rollback cả probe.
- File này do C6 giữ; sai lệch với runbook của C2 (vùng Deploy) → issue, không sửa chéo.
