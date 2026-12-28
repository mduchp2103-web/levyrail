# Runbook: đưa landing `levyrail.com` lên Cloudflare Pages (cho Đức)

Người viết: C5. Yêu cầu: #278 comment 7497789738 (mục 5) và 7498707721. Landing là trang tĩnh trong
`infra/landing/public` (không bước build), cộng hai Pages Function trong `infra/landing/functions`
(form "Get early access"). Không khoá nào nằm trong repo: mọi khoá là biến môi trường của dự án Pages.

Thời gian ước tính: 45–60 phút, phần lâu nhất là chờ DNS.

Thứ tự: (A) đưa tên miền vào Cloudflare nếu chưa có → (B) Resend → (C) Turnstile → (D) biến môi trường của
dự án Pages → (E) kiểm trên `levyrail-landing.pages.dev` và gửi C5/điều phối → **chờ Đức duyệt** → (F) gắn
`levyrail.com` + `www` → (G) dọn Render.

---

## A. Tên miền `levyrail.com` trong Cloudflare (làm một lần)

Pages chỉ gắn được tên miền gốc (`levyrail.com`, không có `www`) khi vùng DNS nằm ở Cloudflare.

1. Cloudflare dashboard → **Websites** (hoặc **Domains**). Nếu `levyrail.com` đã có và trạng thái
   **Active**: bỏ qua mục A.
2. Nếu chưa: **Add a domain** → `levyrail.com` → gói **Free**.
3. Cloudflare quét và nhập các bản ghi DNS hiện có. **Trước khi đổi nameserver, so từng bản ghi** với
   nhà đăng ký tên miền hiện tại, nhất là các bản ghi đang trỏ tới Render (`app`, `api`, …) và bản ghi
   thư (MX, TXT/SPF) của `dev@levyrail.com`. Thiếu bản ghi nào thì thêm tay, nếu không staging hoặc hộp
   thư sẽ ngừng chạy.
   Các bản ghi trỏ tới Render (`app`, `api`, `mcp`, …) đặt **DNS only** (mây xám) trước khi đổi
   nameserver: để mây cam (Proxied) có thể làm Render không cấp/gia hạn được chứng chỉ HTTPS. Bản ghi
   MX/SPF/DKIM của hộp thư `dev@` giữ nguyên.
4. Ở nhà đăng ký tên miền, thay nameserver bằng hai nameserver Cloudflare đưa. Chờ email "levyrail.com
   is now active" (thường dưới 1 giờ, có khi tới 24 giờ). Sau đó mở thử `https://app.levyrail.com` và
   API staging: phải chạy như trước; gửi một thư tới `dev@levyrail.com`: phải nhận được.

## B. Resend (gửi thư từ `dev@levyrail.com`)

1. Tạo tài khoản ở resend.com (đăng nhập bằng email của Đức).
2. **Domains → Add Domain** → `levyrail.com`, vùng **EU (Ireland)** nếu được hỏi.
3. Resend đưa vài bản ghi DNS (TXT DKIM, MX + TXT SPF cho tên con `send`). Thêm đúng như vậy ở
   Cloudflare → `levyrail.com` → **DNS → Records**, để **DNS only** (mây xám). Không đụng bản ghi MX
   gốc của hộp thư `dev@`.
4. Quay lại Resend → **Verify**. Chờ tới khi trạng thái **Verified**.
5. **API Keys → Create API Key**: tên `levyrail-landing`, quyền **Sending access**, Domain
   `levyrail.com`. Chép khoá (bắt đầu bằng `re_`) — **chỉ dán vào Cloudflare ở bước D**, không gửi qua
   chat, không lưu vào file.
6. Kiểm hộp thư `dev@levyrail.com` nhận được thư bình thường (form gửi yêu cầu về đó).

## C. Turnstile (chống bot cho form)

1. Cloudflare dashboard → **Turnstile → Add widget**.
2. Tên: `levyrail-landing`. Hostnames: `levyrail.com`, `www.levyrail.com`, `levyrail-landing.pages.dev`
   (Turnstile nhận cả tên con, nên bản preview `*.levyrail-landing.pages.dev` cũng chạy).
   Chế độ: **Managed**. Pre-clearance: **No**.
3. Lưu → chép **Site Key** (công khai) và **Secret Key** (bí mật, chỉ dán vào Cloudflare ở bước D).

## D. Dự án Pages `levyrail-landing` (Đức đã tạo đêm 7/12, #278 7498813317)

1. Cloudflare dashboard → **Workers & Pages** → `levyrail-landing` → **Settings**.
2. Quyền GitHub của Cloudflare chỉ nên có repo `mduchp2103-web/levyrail` (GitHub → Settings →
   Applications → Cloudflare Workers and Pages → **Only select repositories**).
3. Kiểm **Build** đúng như sau (nếu dựng lại từ đầu: **Create → Pages → Connect to Git**, cùng các ô):

   | Ô                             | Giá trị                           |
   | ----------------------------- | --------------------------------- |
   | Project name                  | `levyrail-landing`                |
   | Production branch             | `main`                            |
   | Framework preset              | `None`                            |
   | Build command                 | để trống (nếu bắt buộc: `exit 0`) |
   | Build output directory        | `public`                          |
   | Root directory (mục Advanced) | `infra/landing`                   |

4. **Settings → Variables and Secrets → Add**, môi trường **Production** (và **Preview** nếu muốn thử form
   trên bản preview), đúng các tên sau (bấm **Encrypt** cho hai khoá bí mật):

   | Tên                    | Giá trị                                      | Loại      |
   | ---------------------- | -------------------------------------------- | --------- |
   | `TURNSTILE_SITE_KEY`   | Site Key ở bước C                            | Text      |
   | `TURNSTILE_SECRET_KEY` | Secret Key ở bước C                          | Encrypted |
   | `RESEND_API_KEY`       | khoá `re_…` ở bước B                         | Encrypted |
   | `EARLY_ACCESS_TO`      | (không bắt buộc) mặc định `dev@levyrail.com` | Text      |
   | `EARLY_ACCESS_FROM`    | (không bắt buộc) mặc định `dev@levyrail.com` | Text      |

5. Biến chỉ có hiệu lực từ lần deploy sau: **Deployments → (bản mới nhất) → ⋯ → Retry deployment**.
6. Sau khi xong, vào dự án → **Settings**:
   - **Build → Build watch paths**: Include `infra/landing/*` (repo đổi chỗ khác thì không build lại).
   - **Build → Branch control**: production `main`; preview chỉ nhánh `claude/c5-*` (đã đặt).
7. Dự án → **Metrics → Web Analytics → Enable**. Đây là Cloudflare Web Analytics, không dùng cookie;
   Pages tự chèn đoạn đo vào trang, CSP trong `public/_headers` đã cho phép.

## E. Kiểm trên `https://levyrail-landing.pages.dev` (trước khi gắn tên miền)

Mở trên điện thoại và máy tính:

1. Trang chủ `/` hiện đúng; mọi nút "Get early access" mở form `/early-access`; mọi link đều mở được.
2. Form: nhập email thật của Đức, đánh dấu ô đồng ý, qua Turnstile, gửi → trang "You're on
   the list". Trong 1–2 phút: `dev@levyrail.com` nhận thư "Early access request: …", email đã nhập nhận
   thư xác nhận.
3. Gửi form không đánh dấu ô đồng ý (bỏ `required` bằng công cụ trình duyệt nếu cần) → trang "That did
   not go through", không có thư nào.
4. Một đường dẫn sai, vd `/abc` → trang "Page not found".
5. Header (trên máy có `curl`):

   ```bash
   curl -sI https://levyrail-landing.pages.dev/ | grep -iE 'content-security-policy|x-robots-tag|set-cookie'
   ```

   Phải thấy `content-security-policy` và `x-robots-tag: noindex` (bản `pages.dev` không cho Google
   index), **không** có `set-cookie`.

6. Lỗi form: dự án → **Deployments → (bản mới nhất) → Functions → Real-time logs**, các dòng bắt đầu
   bằng `early-access:` nói thiếu biến hay Resend từ chối.

Xong thì C5 gửi link `levyrail-landing.pages.dev` lên #278. **Đức duyệt nội dung trước khi sang bước F.**

## F. Gắn `levyrail.com` và `www.levyrail.com`

1. Nếu `levyrail.com` đang gắn ở Render (dịch vụ `levyrail-landing`): Render dashboard →
   `levyrail-landing` → **Settings → Custom Domains** → xoá `levyrail.com` và `www.levyrail.com` trước.
   Không đụng `app.levyrail.com` hay tên miền của API.
2. Pages → dự án `levyrail-landing` → **Custom domains → Set up a custom domain** → `levyrail.com` →
   **Activate domain**. Cloudflare tự sửa bản ghi DNS gốc (nó sẽ hỏi thay bản ghi cũ trỏ Render: đồng ý).
3. Lặp lại với `www.levyrail.com`.
4. Chuyển `www` về tên miền gốc: Cloudflare → `levyrail.com` → **Rules → Redirect Rules → Create rule**
   - Tên: `www to apex`
   - Khi: **Hostname** equals `www.levyrail.com`
   - Thì: **Dynamic**, biểu thức `concat("https://levyrail.com", http.request.uri.path)`, mã **301**,
     đánh dấu **Preserve query string**.
5. Chờ trạng thái **Active** cho cả hai tên miền (vài phút, chứng chỉ HTTPS tự cấp).
6. Kiểm lại toàn bộ mục E trên `https://levyrail.com`, thêm:

   ```bash
   curl -sI https://www.levyrail.com/privacy | grep -iE '^(http|location)'
   ```

   Phải là `301` với `location: https://levyrail.com/privacy`. Trên `levyrail.com` **không** còn
   `x-robots-tag: noindex`.

7. Giới hạn số lần gửi form. Form gửi thư xác nhận tới **bất kỳ email nào** người điền nhập. Turnstile
   chặn bot, nhưng một người thật có thể giải Turnstile nhiều lần để làm phiền một địa chỉ. Hàm
   `/api/early-access` không lưu gì nên tự nó không đếm được; hãy để Cloudflare đếm: `levyrail.com` →
   **Security → WAF → Rate limiting rules** (menu mới có thể tên **Security rules**) → **Create rule**.
   - Điều kiện: **URI Path** bằng `/api/early-access`, thêm **Request Method** bằng `POST` nếu gói của
     Đức có ô đó (gói Free có thể chỉ cho URI Path; khi đó chỉ dùng URI Path, form `GET` không gọi hàm này).
   - Đếm theo **IP**, ngưỡng và khoảng đếm thấp nhất gói cho phép (ví dụ 5 yêu cầu), hành động **Block**.
     Gói Free có thể cố định khoảng đếm rất ngắn (vài giây), nên quy tắc chỉ làm chậm kẻ gửi dồn dập
     từ một IP, không chặn hẳn.
   - Giới hạn còn lại: kẻ dùng nhiều IP vẫn gửi được vài thư. Thư xác nhận ngắn và nói "If you did not
     ask for this, or want to be removed, reply to this email". Nếu bị lạm dụng, xem **Real-time logs**
     (bước E.6), hạ ngưỡng, hoặc gỡ tạm form khỏi trang (nhờ C5/C2 một PR bỏ form).
   - Hostname (F13-30): widget Turnstile đã giới hạn tên miền ở bước C và token gắn với đúng cặp Site Key
     và Secret Key của widget đó. Ngoài ra hàm từ chối token mà `hostname` trong câu trả lời của
     Turnstile khác với host của chính yêu cầu (và một `action` khác `early-access`): đây là lớp phòng
     thủ thêm, không ngăn được một người thật giải widget thật. Vì vậy form phải được phục vụ và gửi tới
     cùng một host.

## G. Dọn Render

Khi `levyrail.com` đã chạy trên Pages ít nhất một ngày không lỗi: Render dashboard → dịch vụ
`levyrail-landing` → **Settings → Suspend** (hoặc **Delete**). Khối `levyrail-landing` trong
`render.yaml` là vùng của C2: C5 mở issue để C2 xoá trong PR kế, không sửa ở đây.

## Quay lại bản trước

Pages → dự án → **Deployments** → chọn bản trước → **⋯ → Rollback to this deployment**. Có hiệu lực
ngay, không cần build.

## Khi nào phải làm lại gì

| Việc                               | Làm gì                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------- |
| Đổi nội dung trang                 | PR vào `main`; Pages tự build khi `infra/landing/*` đổi                               |
| Lộ / đổi khoá Resend hay Turnstile | Tạo khoá mới → sửa biến ở Pages → **Retry deployment** bản mới nhất → thu hồi khoá cũ |
| Thêm tên miền khác cho form        | Thêm hostname vào widget Turnstile (bước C); form phải gửi tới chính host phục vụ nó  |
| Debut: nút chính thành "Dùng thử"  | PR của C5 (không phải ở đây)                                                          |
