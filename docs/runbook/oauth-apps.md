# Tạo các ứng dụng OAuth (việc của founder, sau khi ADR-011 vào main)

Dành cho nút "Đăng nhập bằng Google / GitHub" (ADR-011 §2.2) và nút kết nối chỉ-đọc Notion, Shopify
(§2.5). **Apple để sau debut** (founder, 7/12); **Stripe vẫn dán khoá** (không dùng OAuth). Mỗi ứng
dụng mất khoảng 10 phút. Làm khi PR sign-in (lát 3 của ADR-011 §6) và PR kết nối (lát 6) đã vào
`main` và C1 báo ở #278; làm sớm hơn cũng được, các biến chỉ có tác dụng khi mã chạy.

Ba luật về khoá bí mật như ở `founder-staging-checklist` (runbook nội bộ): dán **thẳng vào ô của
Render**, không dán vào GitHub, chat hay file trong repo. **Client ID không bí mật; Client Secret
thì bí mật.** Cất Client Secret vào trình quản lý mật khẩu.

Cả ba nơi dưới đây cần địa chỉ gọi lại (callback / redirect URL). Dịch vụ web và API cùng một nguồn
(ADR-002) nên mọi địa chỉ nằm trên `https://app.levyrail.com` (đổi tên miền thì đổi đúng phần đầu). Ngoại lệ duy nhất: địa chỉ webhook Slack ở bước 6.4 nằm trên host của API (`https://levyrail-api.onrender.com/...`), đừng "sửa" nó về `app.levyrail.com`:

| Ứng dụng                               | Địa chỉ gọi lại                                                 |
| -------------------------------------- | --------------------------------------------------------------- |
| Google                                 | `https://app.levyrail.com/v1/auth/oauth/google/callback`        |
| GitHub                                 | `https://app.levyrail.com/v1/auth/oauth/github/callback`        |
| Notion                                 | `https://app.levyrail.com/v1/connectors/oauth/notion/callback`  |
| Shopify                                | `https://app.levyrail.com/v1/connectors/oauth/shopify/callback` |
| Google (kết nối Search Console, mục 5) | `https://app.levyrail.com/v1/connectors/oauth/google/callback`  |

Địa chỉ phải **khớp từng ký tự** (không dấu `/` thừa ở cuối, `https`, đúng chữ thường). API không
bao giờ dựng địa chỉ này từ yêu cầu đến: nó lấy từ `LEVYRAIL_APP_ORIGIN` + đường dẫn cố định, nên
`LEVYRAIL_APP_ORIGIN` của `levyrail-api` phải là `https://app.levyrail.com` (không dấu `/` cuối).

## 1. Google (đăng nhập)

- [ ] **1.1.** Google Cloud Console → tạo project `levyrail` (hoặc dùng project có sẵn) → **Google
      Auth Platform** (menu cũ: _APIs & Services → OAuth consent screen_). Làm lần lượt các tab:
      _Branding_: tên ứng dụng `Levyrail`, email hỗ trợ, và ở _Authorized domains_ thêm
      `levyrail.com`. _Audience_: **External**; khi sẵn sàng mở cho người ngoài bấm **Publish app**
      (để _Testing_ thì chỉ tối đa 100 người dùng thử đã khai báo đăng nhập được; với hai scope dưới
      đây Google không đòi kiểm duyệt dài). _Data Access_ (menu cũ: _Scopes_): **chỉ `openid` và
      `email`** (không thêm `profile` hay scope nào khác).
- [ ] **1.2.** Tab _Clients_ (menu cũ: _Credentials → Create credentials → OAuth client ID_) →
      _Create client_ → Application type **Web application** → _Authorized redirect URIs_: dán địa
      chỉ Google ở bảng trên → _Create_. Chép Client ID và Client secret ngay.
- [ ] **1.3.** Render → `levyrail-api` → _Environment_: thêm `LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID` và
      `LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET` (hai giá trị Google vừa hiện). _Save_ **một lần** cho cả
      hai: API không khởi động nếu chỉ có một trong hai, log nêu tên biến.

## 2. GitHub (đăng nhập)

- [ ] **2.1.** GitHub → _Settings → Developer settings → OAuth Apps → New OAuth App_ (một OAuth App,
      **không phải** GitHub App): Application name `Levyrail`, Homepage URL `https://levyrail.com`,
      Authorization callback URL: địa chỉ GitHub ở bảng trên.
- [ ] **2.2.** _Generate a new client secret_ và **chép ngay vào trình quản lý mật khẩu**: GitHub
      chỉ hiện nó một lần, đóng trang là mất (khi đó tạo secret mới). Quyền xin lúc đăng nhập là
      `read:user user:email` (mã tự xin, không cấu hình ở đây).
- [ ] **2.3.** Render → `levyrail-api` → thêm `LEVYRAIL_OAUTH_GITHUB_CLIENT_ID` và
      `LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET`. _Save_ một lần.

## 3. Notion (kết nối chỉ-đọc)

- [ ] **3.1.** Notion → _Settings → Connections → Develop or manage integrations → New
      integration_: loại **Public**. _Capabilities_ (tên mục có thể khác đôi chút): chỉ bật **Read
      content**; bỏ _Update content_, _Insert content_ và _Insert comments_ (cũng không cần _Read
      comments_); _User capabilities_: chọn **No user information**. **Đây là chốt chặn duy nhất**:
      Notion không cho mã thử quyền ghi (ADR-011 §2.5 theo F1 §5b), nên kiểm lại hai lần trước khi
      lưu. Nếu sau này anh đổi capabilities, báo ở #278.
- [ ] **3.2.** _Redirect URIs_: địa chỉ Notion ở bảng trên. Điền các trường bắt buộc (tên công ty,
      trang chính sách riêng tư, điều khoản: dùng trang của `levyrail.com`).
- [ ] **3.3.** Render → `levyrail-api` → thêm `LEVYRAIL_OAUTH_NOTION_CLIENT_ID` và
      `LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET` (_OAuth client ID / secret_ của integration). _Save_ một lần.

## 4. Shopify (kết nối chỉ-đọc)

- [ ] **4.1.** Shopify: vào **dev.shopify.com** (Dev Dashboard; từ _Partners → Apps_ cũng được đưa
      sang đó) → _Create app_, tên `Levyrail`. Màn hình Shopify hay đổi: tới bước này, chụp màn hình
      (che khoá) nếu thấy khác mô tả, hỏi ở #278.
- [ ] **4.2.** _App URL_ `https://levyrail.com`; **tắt** "Embed app in Shopify admin" (bật thì sau
      khi cài Shopify mở App URL trong khung nhúng). _Allowed redirection URL(s)_: địa chỉ Shopify
      ở bảng trên. Scope đặt trong một **phiên bản** của app (_Versions → Access scopes_): **chỉ
      `read_orders`** (không thêm bất kỳ scope `write_*`; mã kiểm lại trên token nhận được và từ
      chối khoản kết nối có scope ghi). Đơn hàng có dữ liệu khách nên Shopify đòi khai báo
      _Protected customer data access_ (ít nhất mức 1) trước khi app đọc đơn của cửa hàng ngoài;
      và khi chưa chọn _Distribution_ (public/unlisted hoặc custom) app chỉ cài được trên cửa hàng
      phát triển. Ghi ở #278 mục nào Shopify đang chặn, C2 sẽ hướng dẫn tiếp.
- [ ] **4.3.** Render → `levyrail-api` → thêm `LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID` và
      `LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET` (_Client ID / Client secret_ của app). _Save_ một lần.

## 5. Google (kết nối Search Console, chỉ-đọc)

Đây là **một client Google riêng**, khác client đăng nhập ở mục 1, để màn hình đồng ý của đăng nhập
không bao giờ xin quyền Search Console (ADR-011b §2.2). Cùng project `levyrail` trong Google Cloud.

- [ ] **5.1.** _APIs & Services → Library_: bật **Google Search Console API**. Trong _Data Access_
      của Google Auth Platform thêm đúng một scope: **`https://www.googleapis.com/auth/webmasters.readonly`**
      (chỉ đọc; không thêm scope ghi). Google xếp đây là scope nhạy cảm: khi để _Testing_ chỉ tối đa
      100 người dùng thử đã khai báo kết nối được, còn mở cho người ngoài thì Google đòi xác minh ứng
      dụng. Ghi ở #278 nếu Google chặn mục nào, C2 sẽ hướng dẫn tiếp.
- [ ] **5.2.** Tab _Clients_ → _Create client_ → **Web application**, tên `Levyrail connect` →
      _Authorized redirect URIs_: `https://app.levyrail.com/v1/connectors/oauth/google/callback` →
      _Create_. Chép Client ID và Client secret ngay.
- [ ] **5.3.** Render: **cả hai** dịch vụ `levyrail-api` **và** `levyrail-worker` → thêm
      `LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_ID` và `LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_SECRET`
      (cùng hai giá trị ở cả hai nơi: worker dùng chúng để đổi token mỗi lần đọc). _Save_ một lần cho
      mỗi dịch vụ. Để trống cả hai ô thì nút kết nối Google tắt và mọi lần đọc Search Console báo
      `no_credential`; chỉ điền một nửa thì dịch vụ không khởi động.

## 6. Slack (cài ứng dụng vào workspace)

- [ ] **6.1.** [api.slack.com/apps](https://api.slack.com/apps) → _Create New App_ → _From scratch_, tên `Levyrail`. _OAuth & Permissions_ → _Redirect URLs_: `https://app.levyrail.com/v1/chat/slack/install/callback` (khớp từng ký tự). _Bot Token Scopes_: **chỉ** `chat:write`, `im:write`, `im:history` (không thêm _User Token Scopes_).
- [ ] **6.2.** Render → `levyrail-api` → thêm `LEVYRAIL_SLACK_CLIENT_ID` và `LEVYRAIL_SLACK_CLIENT_SECRET` (_Basic Information → App Credentials_). _Save_ một lần. Để trống cả hai thì nút cài tắt; chỉ điền một nửa thì API không khởi động. Route cài chỉ bật khi có thêm đăng nhập và `LEVYRAIL_CONNECTOR_SECRET_KEY`: biến này phải có **cùng một giá trị** ở `levyrail-api` (niêm phong) và `levyrail-worker` (mở khi đọc); sinh bằng `openssl rand -base64 32`, một dòng, không dùng nút Generate của dashboard.
- [ ] **6.3.** Liên kết bằng mã trong tin nhắn riêng và nút Approve/Reject đều vào **một** địa chỉ của API, ký bằng _Signing Secret_ của ứng dụng. _Basic Information → App Credentials → Signing Secret_ → Render → `levyrail-api` → thêm `LEVYRAIL_SLACK_SIGNING_SECRET` (32 đến 256 chữ và số, khác mọi khoá khác; cần `LEVYRAIL_CHAT_CODE_KEY` đã có ở api). Chọn _Save only_, rồi _Deploy a specific commit_ đúng commit Điều phối nêu (đừng dùng _Deploy latest commit_), và **đợi deploy Live trước khi làm 6.4**: Slack gọi địa chỉ ngay khi bạn dán, và khi biến chưa có thì route chưa tồn tại, bước xác minh sẽ báo lỗi.
- [ ] **6.4.** _Event Subscriptions_ → bật → _Request URL_: `https://levyrail-api.onrender.com/internal/chat/slack` (host của **API**, không phải `app.levyrail.com`: web chỉ chuyển tiếp `/v1/*` và `/public/*`). Đợi chữ _Verified_. _Subscribe to bot events_: **chỉ** `message.im`. _Interactivity & Shortcuts_ → bật → _Request URL_: **cùng** địa chỉ trên. Lưu cả hai trang. Việc cài ứng dụng vào workspace thật là nút _Add to Slack_ của Levyrail ở 6.6, nút _Install_ hay _Reinstall_ của Slack không thay được nó (chỉ bấm nếu Slack đòi).
- [ ] **6.5.** _App Home_ → _Show Tabs_ → bật _Messages Tab_ và tick _Allow users to send Slash commands and messages from the messages tab_. Không có bước này người dùng không nhắn được mã vào tin nhắn riêng với ứng dụng.
- [ ] **6.6.** Thử: dashboard → kết nối Slack → _Add to Slack_ → cho phép. Rồi lấy mã liên kết ở dashboard và gửi nguyên văn vào tin nhắn riêng với ứng dụng Levyrail trong Slack; dashboard hiện danh tính chờ xác nhận: bấm xác nhận. Rồi tạo một hành động cần duyệt và bấm Approve hoặc Reject trong Slack: thấy một câu trả lời riêng (chỉ mình bạn thấy) là nửa Interactivity chạy.
- [ ] **6.7.** Khi phần gửi tin nhắn duyệt qua Slack đã chạy và trước khi dùng thật: tạo **một** hành động thử cần duyệt (loại `http.request`, `stripe.refund` hoặc `shopify.refund_order`; loại khác không có nút), rồi xem kỹ tin nhắn trong tin nhắn riêng với ứng dụng Levyrail. Cả hai nút (Approve, Reject) phải hỏi lại một lần nữa rồi mới được tính. Định dạng này chưa được kiểm tra với Slack thật.

## Sau khi lưu

Render → `levyrail-api` → _Events_: lần deploy mới nhất phải là **Live** (nếu thất bại, Render giữ
bản cũ chạy và `/ready` vẫn 200 dù biến chưa có hiệu lực; log nêu tên biến sai). Rồi mở
`https://levyrail-api.onrender.com/ready` → 200. Báo ở #278 "[Đức] OAuth: Google/GitHub/Notion/
Shopify/Slack xong, giờ …"; C2 thử đăng nhập bằng từng nhà cung cấp và ghi kết quả. Nút đăng nhập Google
và GitHub chỉ hiện khi cặp biến của nhà cung cấp đó đã đặt (`GET /v1/auth/providers`); Notion và
Shopify chưa đặt thì nút kết nối báo lỗi 404. Đặt nửa cặp (chỉ ID hoặc chỉ secret) thì API không
khởi động. Đổi hay mất Client Secret: tạo lại ở nhà cung cấp, thay giá trị trong Render, _Save_.
