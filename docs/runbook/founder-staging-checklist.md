# Việc của founder trước khi deploy staging (khoảng 1 giờ, trên máy tính)

Viết cho anh Đức, không cần biết code. Làm theo thứ tự A → F (F làm riêng, tối 7/12). Mỗi bước có ô để đánh dấu.
Tên nút trên các trang web có thể khác đôi chút so với mô tả ở đây (họ đổi giao diện thường
xuyên); ý của từng bước thì không đổi. Tắc ở đâu: chụp màn hình (che phần khoá bí mật) và hỏi
ở issue #278.

Chi tiết kỹ thuật của việc deploy nằm ở `docs/lev-005/runbook-staging.md`. File này chỉ lo phần
**tài khoản và khoá** mà chỉ anh làm được.

## Ba luật về khoá bí mật

1. **Khoá bí mật chỉ dán vào hai nơi: trang Environment của Render và trình quản lý mật khẩu của
   anh.** Không gửi qua chat, không dán vào issue, PR, email, ghi chú, ảnh chụp màn hình, và không
   dán cho Claude hay Codex. Các phiên Claude không cần giá trị của khoá để làm việc.
2. Lỡ để lộ một khoá (dán nhầm chỗ, chụp nhầm ảnh): **huỷ khoá đó ngay** ở trang đã tạo ra nó
   và tạo khoá mới. Không cần hỏi ai trước.
3. Nhiều trang chỉ hiện khoá **một lần** lúc tạo. Cất vào trình quản lý mật khẩu (1Password,
   Bitwarden, …) ngay lúc đó, rồi mới bấm tiếp.

Cái gì **không** bí mật (gửi qua chat được): tên miền, _site key_ của Turnstile, địa chỉ
`…onrender.com`, tên biến.

## Trước khi bắt đầu

- [ ] Một trình quản lý mật khẩu đang mở. Tạo sẵn một mục tên `Levyrail staging`.
- [ ] Thẻ thanh toán (cho tên miền và Render).
- [ ] Đăng nhập GitHub bằng tài khoản giữ repo `levyrail`.
- [ ] Một địa chỉ email anh đọc hằng ngày (Render gửi cảnh báo về đó).

Trong file này `TENMIEN` là tên miền anh đã mua: **`levyrail.com`** (3/12). Mọi chỗ ghi `TENMIEN` bên dưới đọc là `levyrail.com`.

## A. Tên miền và Cloudflare (khoảng 15 phút, rồi chờ DNS)

- [ ] **A1.** Tạo tài khoản tại `dash.cloudflare.com` (gói Free là đủ). Bật xác thực hai bước
      cho tài khoản.
- [ ] **A2.** Mua tên miền. Dễ nhất: mua ngay trong Cloudflare (mục _Domain Registration →
      Register Domains_): khi đó tên miền tự nằm trong Cloudflare và **bỏ qua A3**.
- [ ] **A3.** (Chỉ khi mua ở nơi khác, ví dụ Namecheap.) Trong Cloudflare bấm _Add a domain_
      (hoặc _Add a site_), nhập `levyrail.com`, chọn gói Free. Cloudflare hiện **hai nameserver**
      (dạng `xxx.ns.cloudflare.com`). Sang trang của nơi bán tên miền, tìm mục _Nameservers_,
      chọn _Custom_ và thay bằng hai tên đó. Chờ Cloudflare báo _Active_ (vài phút tới vài giờ;
      có email báo). Trong lúc chờ cứ làm B và C.
- [ ] **A4.** Ghi `levyrail.com` vào #278 (không bí mật).

Chưa cần tạo bản ghi DNS nào ở bước này. Các bản ghi sẽ được thêm ở C (email) và E (trang web).

## B. Cloudflare Turnstile — chống bot ở trang đăng ký (5 phút)

- [ ] **B1.** Trong Cloudflare, vào mục _Turnstile_ → _Add widget_ (hoặc _Add site_).
- [ ] **B2.** Tên: `levyrail staging`. Hostname: thêm `levyrail.com` (một dòng là đủ cho mọi tên miền
      con như `app.levyrail.com`). Kiểu widget: _Managed_. Bấm tạo.
- [ ] **B3.** Trang hiện hai giá trị:
  - **Site key** — công khai. Ghi vào #278 cũng được.
  - **Secret key** — **bí mật**. Cất vào trình quản lý mật khẩu, tên `Turnstile secret`.

| Giá trị    | Dán vào đâu ở Render (bước E)                         | Tên biến chính xác          |
| ---------- | ----------------------------------------------------- | --------------------------- |
| Secret key | dịch vụ `levyrail-api` → Environment                  | `LEVYRAIL_TURNSTILE_SECRET` |
| Site key   | dịch vụ `levyrail-web` → Environment (dùng lúc build) | `VITE_TURNSTILE_SITE_KEY`   |

## C. Resend — gửi email đăng nhập (15 phút, rồi chờ xác minh)

- [ ] **C1.** Tạo tài khoản tại `resend.com` (gói miễn phí đủ cho beta). Bật xác thực hai bước.
- [ ] **C2.** _Domains → Add Domain_. Nhập **tên miền con** `mail.levyrail.com` (không nhập tên miền
      gốc: tách riêng để thư của Levyrail không ảnh hưởng tới email thường của anh sau này).
      Vùng: chọn vùng ở **châu Âu** nếu có (Ireland).
- [ ] **C3.** Resend hiện một bảng bản ghi DNS (thường 3–4 dòng: một `MX`, hai hoặc ba `TXT`
      cho SPF, DKIM, và có thể DMARC). Mở Cloudflare ở tab khác → `levyrail.com` → _DNS → Records →
      Add record_, và chép **từng dòng đúng nguyên văn**:
  - _Type_ đúng như Resend ghi (`MX` hoặc `TXT`);
  - _Name_ đúng như Resend ghi (ví dụ `send.mail` hoặc `resend._domainkey.mail`). Cloudflare tự
    thêm `.levyrail.com` vào cuối, nên **đừng gõ lặp tên miền**;
  - _Content_ / _Value_: bấm nút chép của Resend rồi dán, không gõ tay;
  - dòng `MX` có thêm ô _Priority_: điền số Resend ghi;
  - nếu Cloudflare hỏi _Proxy status_: để **DNS only** (đám mây xám).

  Nếu Resend có nút đăng nhập Cloudflare để tự thêm bản ghi thì dùng nút đó cũng được.

- [ ] **C4.** Quay lại Resend bấm _Verify_ (hoặc _Verify DNS Records_). Trạng thái thành
      _Verified_ sau vài phút tới một giờ. Chưa xanh sau một giờ: so lại từng dòng ở C3, lỗi
      thường gặp là tên bị lặp (`send.mail.levyrail.com.levyrail.com`).
- [ ] **C5.** _API Keys → Create API Key_. Tên: `levyrail-staging`. Quyền: **Sending access**
      (không chọn Full access). Domain: `mail.levyrail.com`. Khoá hiện **một lần**, bắt đầu bằng
      `re_`: cất vào trình quản lý mật khẩu, tên `Resend API key staging`.

| Giá trị                     | Dán vào đâu ở Render (bước E)        | Tên biến chính xác        |
| --------------------------- | ------------------------------------ | ------------------------- |
| API key `re_…` (**bí mật**) | dịch vụ `levyrail-api` → Environment | `LEVYRAIL_RESEND_API_KEY` |
| Địa chỉ gửi (không bí mật)  | dịch vụ `levyrail-api` → Environment | `LEVYRAIL_EMAIL_FROM`     |
| Chữ `resend` (không bí mật) | dịch vụ `levyrail-api` → Environment | `LEVYRAIL_EMAIL_PROVIDER` |

Địa chỉ gửi: `Levyrail <login@mail.levyrail.com>`.

> Ba tên biến của Resend ở bảng trên là tên **chính thức**: `render.yaml` khai báo sẵn hai tên
> đầu (Render sẽ hỏi ở E5); `LEVYRAIL_EMAIL_PROVIDER` anh thêm tay ở E7, khi C2 báo bật.

## D. Hai thứ tự tạo trên máy (5 phút)

- [ ] **D1. Hai mật khẩu cho database.** Vào trình quản lý mật khẩu, dùng công cụ sinh mật khẩu:
      dài **48 ký tự, chỉ chữ và số** (tắt ký tự đặc biệt). Tạo **hai** cái khác nhau, đặt tên
      `runtime role password` và `auth runtime role password`.
- [ ] **D2. Hạn mức chi tiêu ở Anthropic.** Vào `console.anthropic.com` → _Settings → Limits_
      (hoặc _Billing_), đặt hạn mức chi tiêu hằng tháng cho workspace dùng cho Levyrail. Đây là
      chặn cuối cùng về chi phí, không phụ thuộc vào mã của chúng ta.

Khoá GPG và nơi lưu backup (bucket S3) **chưa cần tối nay**: không có thì job backup báo lỗi mỗi
đêm (có email) nhưng mọi thứ khác vẫn chạy. Làm sau theo `docs/lev-005/runbook-staging.md` §0 và §7.

## E. Render (khoảng 25 phút)

- [ ] **E1.** Tạo tài khoản tại `render.com` bằng nút **GitHub** (đăng nhập bằng tài khoản giữ
      repo). Bật xác thực hai bước.
- [ ] **E2. Thẻ thanh toán.** _Billing_ (ở menu tài khoản/workspace) → thêm thẻ. `render.yaml`
      dùng các gói trả tiền (database và các dịch vụ gói _starter_); Render hiện tổng tiền
      hằng tháng ở màn hình tạo Blueprint (E5) **trước khi** anh bấm xác nhận — đọc số đó, thấy
      lạ thì dừng và hỏi ở #278.
- [ ] **E3. Nơi nhận cảnh báo.** _Integrations → Notifications_ (hoặc _Settings →
      Notifications_): bật email cho deploy hỏng và **cron job thất bại**, về địa chỉ anh đọc
      hằng ngày.
- [ ] **E4. Nối repo.** _New → Blueprint_. Render xin quyền vào GitHub: chọn **Only select
      repositories** → chỉ `levyrail`. Chọn repo, nhánh `main`.
- [ ] **E5. Render đọc `render.yaml` và hỏi giá trị cho một số biến.** Điền theo bảng dưới. Ô
      nào chưa có giá trị thì gõ đúng chữ `unset` (đừng để trống), **trừ hai ô mật khẩu của D1** (phải là mật khẩu thật, nếu không job release sẽ từ chối). Các ô OAuth, secret Telegram và URL của mcp cũng là ngoại lệ: điền đúng như bảng dưới, vì `unset` làm dịch vụ đó không khởi động. Kiểm vùng là **Frankfurt**.
      Rồi bấm _Apply_ / _Deploy Blueprint_.

  | Render hỏi biến (dịch vụ)                                                                                               | Điền gì tối nay                                                                                                                                                                                                                                                        |
  | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `LEVYRAIL_RUNTIME_ROLE_PASSWORD` (levyrail-migrate)                                                                     | mật khẩu `runtime role password` của D1                                                                                                                                                                                                                                |
  | `LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD` (levyrail-migrate)                                                                | mật khẩu `auth runtime role password` của D1: **ít nhất 24 ký tự** (D1 cho 48), khác mật khẩu kia (**không** gõ `unset` ở ô này: job release sẽ từ chối)                                                                                                               |
  | `LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD` (levyrail-migrate)                                                              | mật khẩu thứ ba, **khác** hai mật khẩu kia, 24 ký tự trở lên (`openssl rand -hex 24`); **không** gõ `unset`: job release dừng khi thiếu nó. Cũng dùng đúng mật khẩu này ở `DATABASE_URL` của worker                                                                    |
  | `DATABASE_URL` (levyrail-api)                                                                                           | tạm: `postgres://levyrail_runtime:MATKHAU@HOST:5432/DBNAME` (thay `MATKHAU`; sửa lại ở E6). Worker có ô riêng ngay dưới                                                                                                                                                |
  | `DATABASE_URL` (levyrail-worker)                                                                                        | tạm: `postgres://levyrail_worker_runtime:MATKHAU3@HOST:5432/DBNAME` (MATKHAU3 là mật khẩu worker ở ô trên; sửa HOST, DBNAME ở E6). Từ đợt có migration 0107 người dùng phải là `levyrail_worker_runtime` (`docs/runbook/worker-db-login.md`)                           |
  | `DATABASE_URL_AUTH` (levyrail-api)                                                                                      | tạm: `postgres://levyrail_auth_runtime:MATKHAU2@HOST:5432/DBNAME` (thay `MATKHAU2` bằng mật khẩu thứ hai của D1; sửa lại ở E7)                                                                                                                                         |
  | `LEVYRAIL_APP_ORIGIN` (levyrail-api)                                                                                    | `https://app.levyrail.com` (không có dấu `/` ở cuối)                                                                                                                                                                                                                   |
  | `LEVYRAIL_TURNSTILE_SECRET` (levyrail-api)                                                                              | Secret key của B3                                                                                                                                                                                                                                                      |
  | `LEVYRAIL_RESEND_API_KEY` (levyrail-api)                                                                                | khoá `re_…` của C5                                                                                                                                                                                                                                                     |
  | `LEVYRAIL_EMAIL_FROM` (levyrail-api)                                                                                    | `Levyrail <login@mail.levyrail.com>`                                                                                                                                                                                                                                   |
  | `LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID`, `_CLIENT_SECRET`, `LEVYRAIL_OAUTH_GITHUB_CLIENT_ID`, `_CLIENT_SECRET` (levyrail-api) | **để trống cả hai ô của mỗi nhà cung cấp** (hoặc điền cả hai theo `docs/runbook/oauth-apps.md`). **Không** gõ `unset`: các biến này cần 8–512 ký tự, nên `unset` làm api không khởi động                                                                               |
  | `LEVYRAIL_TELEGRAM_WEBHOOK_SECRET` (levyrail-api)                                                                       | kết quả của lệnh `openssl rand -hex 32` (64 ký tự; xem `docs/runbook/telegram-bot.md` mục 2; **không** dùng nút Generate của Render, **không** gõ `unset`: cần 32–256 ký tự `A-Za-z0-9_-`). Cất vào trình quản lý mật khẩu; dùng lại đúng giá trị này khi anh tạo bot. |
  | `LEVYRAIL_API_URL` (levyrail-mcp)                                                                                       | `https://levyrail-api.onrender.com` (phải là một URL; `unset` làm dịch vụ mcp không khởi động)                                                                                                                                                                         |
  | `LEVYRAIL_PROBE_API_URL` (levyrail-probe)                                                                               | `https://levyrail-api.onrender.com`                                                                                                                                                                                                                                    |
  | `LEVYRAIL_CRED_WP_EUROVN_BLOG` (levyrail-worker)                                                                        | `unset` (blog demo làm sau)                                                                                                                                                                                                                                            |
  | `LEVYRAIL_DEMO_BLOG_URL`, `LEVYRAIL_DEMO_BLOG_DRAFTS` (levyrail-migrate)                                                | `unset`                                                                                                                                                                                                                                                                |
  | `BACKUP_GPG_PUBLIC_KEY`, `BACKUP_GPG_RECIPIENT`, `BACKUP_REMOTE`, `RCLONE_CONFIG_OFFSITE_*` (levyrail-backup)           | `unset`                                                                                                                                                                                                                                                                |

- [ ] **E6. Sửa `DATABASE_URL`.** Khi database `levyrail-db` báo _Available_: mở nó → mục
      _Connections_ → **Internal Database URL**. Trong URL đó chỉ lấy hai mẩu: `HOST` (dạng
      `dpg-…-a`, nằm sau dấu `@`) và `DBNAME` (sau dấu `/` cuối cùng). Mở `levyrail-api` →
      _Environment_ → sửa `DATABASE_URL` thành
      `postgres://levyrail_runtime:MATKHAU@HOST:5432/DBNAME`. Với `levyrail-worker`: cùng `HOST` và `DBNAME`, nhưng từ đợt có migration 0107 người dùng là `levyrail_worker_runtime` và mật khẩu là mật khẩu riêng của nó (`docs/runbook/worker-db-login.md`); trước đợt đó có thể dùng tạm login runtime như api.
      **Đừng dán nguyên Internal Database URL**: đó là tài khoản chủ database, API sẽ từ chối chạy.
- [ ] **E7. Kiểm các khoá của B, C, D.** Năm biến của `levyrail-api` và mật khẩu thứ hai trên
      `levyrail-migrate` đã được Render hỏi ở E5. Giờ làm ba việc (mỗi dịch vụ → _Environment_ →
      sửa → _Save_):
  - `levyrail-api` → `DATABASE_URL_AUTH`: sửa thành
    `postgres://levyrail_auth_runtime:MATKHAU2@HOST:5432/DBNAME` với `HOST`, `DBNAME` như E6
    (`MATKHAU2` là mật khẩu thứ hai của D1, **khác** mật khẩu trong `DATABASE_URL`).
  - `levyrail-api`: ô nào ở E5 anh đã gõ `unset` trong bốn biến `LEVYRAIL_APP_ORIGIN`,
    `LEVYRAIL_TURNSTILE_SECRET`, `LEVYRAIL_RESEND_API_KEY`, `LEVYRAIL_EMAIL_FROM` thì điền giá
    trị thật trước khi bật đăng ký (khi đăng ký còn tắt, API không đọc bốn biến này).
  - `levyrail-web` → _Add Environment Variable_: `VITE_TURNSTILE_SITE_KEY` = Site key của B3 (`0x4AAAAAAGd5dFC78dETB4yK`, công khai, founder đã lấy 3/12)
    (không bí mật; dùng lúc build). Vì tự deploy đang tắt, sau khi thêm biến bấm _Manual Deploy →
    Deploy latest commit_ trên `levyrail-web`; không build lại thì trang đăng ký vẫn mang khoá rỗng.

  **Chưa đổi** `LEVYRAIL_SIGNUPS_ENABLED` (đang là `false`) và **chưa thêm**
  `LEVYRAIL_EMAIL_PROVIDER`: C2 sẽ báo ở #278 khi nào bật, sau khi bản release đầu chạy ổn.
  Nếu một biến thiếu hoặc sai dạng, API không khởi động và log nêu **tên biến** (không in giá
  trị).

  **Lúc bật trên staging (quyết định 2/12): không gửi thư thật.** Trên `levyrail-api` →
  _Environment_, làm một lượt rồi _Save_ một lần:
  - đổi `LEVYRAIL_ENV` từ `production` thành `staging` (chỉ ở `levyrail-api`; các dịch vụ khác
    giữ nguyên);
  - thêm `LEVYRAIL_EMAIL_PROVIDER` = `outbox` (thư đăng nhập nằm lại trong máy chủ, không gửi đi);
  - thêm `LEVYRAIL_E2E_SECRET`: chạy `openssl rand -base64 48` trên máy anh, dán kết quả **thẳng
    vào Render** và cất vào trình quản lý mật khẩu (đây là khoá bí mật: ai có nó đọc được thư
    đăng nhập trên staging; không dùng lại giá trị nào khác);
  - thêm `LEVYRAIL_HUMAN_CHECK` = `fake` (để bài kiểm tự động chạy được; Turnstile thật kiểm ở
    cửa sổ bên dưới);
  - đổi `LEVYRAIL_SIGNUPS_ENABLED` thành `true`.

  **Một cửa sổ ngắn gửi thư thật (một lần trước beta kín, C2/C6 báo giờ):** đổi
  `LEVYRAIL_EMAIL_PROVIDER` thành `resend`, xoá `LEVYRAIL_HUMAN_CHECK`, _Save_; đăng nhập thử
  bằng đúng hộp thư của anh; xong thì đặt lại `outbox` và `fake`, _Save_. Chi tiết:
  `docs/runbook/staging-verification.md` §2. Môi trường có khách thật (sau này) mới chạy
  `production` + `resend` thường xuyên, và ở đó **không bao giờ** có `LEVYRAIL_E2E_SECRET`,
  `outbox` hay `fake`.

- [ ] **E8. Cất bốn khoá Render tự sinh.** `levyrail-api` → _Environment_: chép
      `LEVYRAIL_API_KEY_PEPPER`, `LEVYRAIL_SESSION_SECRET`, `LEVYRAIL_IP_HASH_KEY`,
      `LEVYRAIL_CHAT_CODE_KEY` vào trình quản lý mật khẩu. Mất `LEVYRAIL_API_KEY_PEPPER` là mọi API
      key đã cấp hết dùng được; mất `LEVYRAIL_CHAT_CODE_KEY` làm mọi mã liên kết chat đang chờ hết
      hiệu lực. Render đã tự điền bốn khoá này (dạng base64): chỉ chép, đừng gõ tay, đừng đổi.
      Riêng `LEVYRAIL_TELEGRAM_WEBHOOK_SECRET` (bảng E5) thì **không** dùng _Generate_.
- [ ] **E9. Tắt Auto Sync của Blueprint.** _Blueprints_ → chọn Blueprint → _Settings_ → _Auto
      Sync_ = **No**.
- [ ] **E10. Kiểm tên API (bắt buộc).** Mở `levyrail-api`, xem địa chỉ của nó. Phải **đúng**
      `https://levyrail-api.onrender.com`. Nếu khác (ví dụ có thêm đuôi `-abcd`): bấm
      **Suspend** ở dịch vụ `levyrail-web` ngay, và ghi địa chỉ thật vào #278. (Trang web chuyển
      tiếp đăng nhập tới địa chỉ đó; sai tên là gửi cho dịch vụ của người khác.)
- [ ] **E11. Tên miền riêng cho trang web.** `levyrail-web` → _Settings → Custom Domains → Add_
      → `app.levyrail.com`. Render hiện một bản ghi `CNAME` cần tạo. Sang Cloudflare → _DNS → Add
      record_: Type `CNAME`, Name `app`, Target là giá trị Render ghi, _Proxy status_ **DNS
      only** (đám mây xám). Quay lại Render bấm _Verify_; chứng chỉ HTTPS tự cấp sau vài phút.
      (Trang giới thiệu `levyrail-landing` → `levyrail.com` và `www`: làm y như vậy, lúc nào cũng được.)

Lúc này vài dịch vụ còn báo đỏ là **bình thường**: database chưa có bảng. Bước chạy migration và
deploy theo đúng thứ tự (`docs/lev-005/runbook-staging.md` §2) nằm ở
`docs/runbook/founder-migrate-steps.md` (đợt T2, 7/12, từng nút bấm).

## F. npm và PyPI — chỗ đăng gói SDK (khoảng 20 phút, làm riêng, tối 7/12)

Hai SDK (`@levyrail/sdk` cho TypeScript, `levyrail` cho Python) sẽ được đăng **trước beta mở
22/12**. Việc đăng gói do C3 chuẩn bị; anh chỉ tạo **tài khoản và tổ chức** để tên gói thuộc về
anh. Không cần xong trước khi deploy staging; làm tối 7/12 cùng đợt tạo tài khoản. Cùng ba luật
về khoá bí mật ở đầu file.

- [ ] **F1. npm.** Tạo tài khoản tại `npmjs.com` bằng email anh đọc hằng ngày. Bật xác thực hai
      bước (_Account → Two-Factor Authentication_, chọn **Authorization and publishing**).
- [ ] **F2. Tổ chức npm tên `levyrail`.** _Add Organization_ → tên **`levyrail`** → chọn gói
      **Free** (gói miễn phí chỉ đăng được gói công khai, đúng ý ta). Tên này quyết định tên gói
      `@levyrail/sdk`. Nếu tên đã có người giữ: dừng, ghi ở #278, đừng chọn tên khác.
- [ ] **F3. PyPI.** Tạo tài khoản tại `pypi.org` (cùng email). Bật xác thực hai bước (ứng dụng
      xác thực hoặc khoá cứng) và **lưu mã khôi phục** vào trình quản lý mật khẩu: PyPI không
      cho đăng gói nếu không có hai bước.
- [ ] **F4. Kiểm tên `levyrail` trên PyPI.** Mở `pypi.org/project/levyrail/`. Hiện "404 Not
      Found" nghĩa là tên còn trống (đúng ý). Đã có gói của người khác: dừng, ghi ở #278.
- [ ] **F5. Chưa tạo khoá đăng gói.** Khoá đăng (npm _granular access token_, PyPI _API token_
      hoặc _trusted publisher_) sẽ tạo sau, khi C3 gửi bước đăng và anh duyệt workflow
      `.github`. Lúc đó C3 hoặc C2 hướng dẫn từng nút bấm. **Không tạo sớm, không dán vào chat.**

Cất tên đăng nhập và mã khôi phục vào mục `Levyrail staging` của trình quản lý mật khẩu (như D1).

## G. Báo xong

Viết một comment ở #278 với **đúng các mục sau, không kèm khoá nào**:

```
[Founder] staging checklist xong
- Tên miền: …
- Cloudflare Active: có / đang chờ
- Turnstile site key: … (công khai)
- Resend mail.levyrail.com: Verified / đang chờ
- Render: Blueprint đã tạo; địa chỉ API: https://…onrender.com; tổng tiền/tháng Render báo: …
- npm org `levyrail` / PyPI (mục F, tối 7/12): đã tạo / chưa
- Bước chưa làm được: …
```

## Nếu gặp trục trặc

| Thấy gì                                               | Làm gì                                                                                                                                                         |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Resend không _Verified_ sau một giờ                   | so lại từng bản ghi ở C3 (tên lặp, thiếu _Priority_ của `MX`, đám mây cam thay vì xám)                                                                         |
| Render báo thiếu giá trị cho một biến                 | gõ `unset` (bảng E5), không để trống; trừ hai mật khẩu D1 (phải là mật khẩu thật) và các ô có dòng riêng ở E5 (OAuth, secret Telegram, URL mcp: điền như bảng) |
| `levyrail-api` thoát với `database role check failed` | `DATABASE_URL` đang là URL của chủ database: làm lại E6                                                                                                        |
| Lỡ dán khoá vào chat, issue hay ảnh                   | huỷ khoá ở nơi tạo (Resend → API Keys, Turnstile → Rotate secret, Render → sửa biến), tạo mới                                                                  |
| Tổng tiền Render khác xa dự tính                      | đừng bấm xác nhận; chụp màn hình bảng giá (không có khoá trong đó) và hỏi ở #278                                                                               |
