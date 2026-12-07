# Tạo các ứng dụng OAuth (việc của founder, sau khi ADR-011 vào main)

Dành cho nút "Đăng nhập bằng Google / GitHub" (ADR-011 §2.2) và nút kết nối chỉ-đọc Notion, Shopify
(§2.5). **Apple để sau debut** (founder, 7/12); **Stripe vẫn dán khoá** (không dùng OAuth). Mỗi ứng
dụng mất khoảng 10 phút. Làm khi PR sign-in (lát 3 của ADR-011 §6) và PR kết nối (lát 6) đã vào
`main` và C1 báo ở #278; làm sớm hơn cũng được, các biến chỉ có tác dụng khi mã chạy.

Ba luật về khoá bí mật như ở `docs/runbook/founder-staging-checklist.md`: dán **thẳng vào ô của
Render**, không dán vào GitHub, chat hay file trong repo. **Client ID không bí mật; Client Secret
thì bí mật.** Cất Client Secret vào trình quản lý mật khẩu.

Cả ba nơi dưới đây cần địa chỉ gọi lại (callback / redirect URL). Dịch vụ web và API cùng một nguồn
(ADR-002) nên mọi địa chỉ nằm trên `https://app.levyrail.com` (đổi tên miền thì đổi đúng phần đầu):

| Ứng dụng | Địa chỉ gọi lại                                                 |
| -------- | --------------------------------------------------------------- |
| Google   | `https://app.levyrail.com/v1/auth/oauth/google/callback`        |
| GitHub   | `https://app.levyrail.com/v1/auth/oauth/github/callback`        |
| Notion   | `https://app.levyrail.com/v1/connectors/oauth/notion/callback`  |
| Shopify  | `https://app.levyrail.com/v1/connectors/oauth/shopify/callback` |

Địa chỉ phải **khớp từng ký tự** (không dấu `/` thừa ở cuối, `https`, đúng chữ thường). API không
bao giờ dựng địa chỉ này từ yêu cầu đến: nó lấy từ `LEVYRAIL_APP_ORIGIN` + đường dẫn cố định, nên
`LEVYRAIL_APP_ORIGIN` của `levyrail-api` phải là `https://app.levyrail.com` (không dấu `/` cuối).

## 1. Google (đăng nhập)

- [ ] **1.1.** Google Cloud Console → tạo project `levyrail` (hoặc dùng project có sẵn) → _APIs &
      Services → OAuth consent screen_: User type **External**, tên ứng dụng `Levyrail`, email hỗ
      trợ, miền `levyrail.com`. **Scopes: chỉ `openid` và `email`** (không thêm `profile` hay
      scope nào khác). Trạng thái _Testing_ chỉ cho tối đa 100 người dùng thử đã khai báo: để
      trạng thái **In production** trước khi mở cho người ngoài (với hai scope này Google không
      đòi kiểm duyệt dài).
- [ ] **1.2.** _Credentials → Create credentials → OAuth client ID_ → Application type **Web
      application** → _Authorized redirect URIs_: dán địa chỉ Google ở bảng trên → _Create_.
- [ ] **1.3.** Render → `levyrail-api` → _Environment_: thêm `LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID` và
      `LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET` (hai giá trị Google vừa hiện). _Save_ **một lần** cho cả
      hai: API không khởi động nếu chỉ có một trong hai, log nêu tên biến.

## 2. GitHub (đăng nhập)

- [ ] **2.1.** GitHub → _Settings → Developer settings → OAuth Apps → New OAuth App_ (một OAuth App,
      **không phải** GitHub App): Application name `Levyrail`, Homepage URL `https://levyrail.com`,
      Authorization callback URL: địa chỉ GitHub ở bảng trên.
- [ ] **2.2.** _Generate a new client secret_. Quyền xin lúc đăng nhập là `read:user user:email`
      (mã tự xin, không cấu hình ở đây).
- [ ] **2.3.** Render → `levyrail-api` → thêm `LEVYRAIL_OAUTH_GITHUB_CLIENT_ID` và
      `LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET`. _Save_ một lần.

## 3. Notion (kết nối chỉ-đọc)

- [ ] **3.1.** Notion → _Settings → Connections → Develop or manage integrations → New
      integration_: loại **Public**. _Capabilities_: chỉ **Read content** (bỏ chọn _Update content_,
      _Insert content_, và đừng bật quyền đọc email nếu không cần). Mã còn kiểm lại quyền trên
      token nhận được và từ chối một khoản kết nối có quyền ghi.
- [ ] **3.2.** _Redirect URIs_: địa chỉ Notion ở bảng trên. Điền các trường bắt buộc (tên công ty,
      trang chính sách riêng tư, điều khoản: dùng trang của `levyrail.com`).
- [ ] **3.3.** Render → `levyrail-api` → thêm `LEVYRAIL_OAUTH_NOTION_CLIENT_ID` và
      `LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET` (_OAuth client ID / secret_ của integration). _Save_ một lần.

## 4. Shopify (kết nối chỉ-đọc)

- [ ] **4.1.** Shopify Partners → _Apps → Create app → Create app manually_ (tên `Levyrail`).
- [ ] **4.2.** _Configuration_: _App URL_ `https://levyrail.com`; _Allowed redirection URL(s)_: địa
      chỉ Shopify ở bảng trên. **Scope: chỉ `read_orders`** (không thêm bất kỳ scope `write_*`;
      mã từ chối khoản kết nối có scope ghi).
- [ ] **4.3.** Render → `levyrail-api` → thêm `LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID` và
      `LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET` (_Client ID / Client secret_ của app). _Save_ một lần.

## Sau khi lưu

Mở `https://levyrail-api.onrender.com/ready` → 200. Báo ở #278 "[Đức] OAuth: Google/GitHub/Notion/
Shopify xong, giờ …"; C2 thử đăng nhập bằng từng nhà cung cấp và ghi kết quả. Không có nút nào hiện
ra cho một nhà cung cấp chưa đủ cặp biến (`GET /v1/auth/providers` chỉ liệt kê nhà cung cấp đã cấu
hình). Đổi hay mất Client Secret: tạo lại ở nhà cung cấp, thay giá trị trong Render, _Save_.
