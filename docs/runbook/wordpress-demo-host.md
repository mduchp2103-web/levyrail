# Runbook: nơi host site WordPress demo (`demo.levyrail.com`)

Trạng thái: đề xuất của C2, 8/12/2026, **chờ Đức chọn**. Chưa ai chạy thử các bước dưới trên máy chủ thật.
Nguồn yêu cầu: `docs/lev-005/spec.md` §2 và quyết định của Đức ở #278 (comment 7496713317): phần (b) "kiểm sau"
của demo là **một site WordPress riêng**, rẻ và ổn định, khoảng 3–5 USD/tháng.

## Site cần có gì (không thương lượng)

- HTTPS với chứng chỉ công khai (Let's Encrypt). Application Password của WordPress **chỉ hoạt động trên HTTPS**.
- REST API bật, địa chỉ `https://demo.levyrail.com/wp-json/` trả lời được **từ máy chủ Render ở Frankfurt**
  (worker và verifier gọi từ đó, không phải từ trình duyệt).
- Một user `levyrail-bot` với vai trò **Author** và một Application Password (`docs/lev-005/spec.md` §2).
- Giao diện có lớp `postid-<n>` trên `<body>` của bài (Twenty Twenty-Four/Five có). Verifier cần nó.
- Bình luận tắt, XML-RPC tắt, cập nhật nhỏ tự động bật.

## Hai cách, và cái tôi đề xuất

| Cách                                                                                      | Giá (xem lại trang giá của nhà cung cấp: các bài so sánh tôi đọc lệch nhau, và giá có thể đã đổi trong 2026) | Ưu                                                                | Nhược                                                                                                                                                 |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. VPS nhỏ ở EU (Hetzner Cloud, Falkenstein), WordPress + Caddy bằng Docker** (đề xuất) | khoảng 5–6 EUR/tháng chưa VAT, đã gồm IPv4 (cần kiểm trên trang giá)                                         | Không có tường lửa của host chen vào REST; giá không nhảy; có SSH | Anh tự cập nhật hệ điều hành và WordPress (khoảng 15 phút/tháng); chỉ có sao lưu nếu bật (thêm khoảng 20% giá)                                        |
| B. Gói "managed WordPress" giá rẻ (Hostinger, Raidboxes, v.v.)                            | từ khoảng 3 USD (năm đầu) đến 8–11 EUR/tháng; giá gia hạn thường cao gấp nhiều lần                           | Không phải quản máy                                               | Nhiều nhà cung cấp rẻ có tường lửa chặn hoặc giới hạn gọi REST không qua trình duyệt, nên có thể làm hỏng demo; khó biết trước; gia hạn đắt hơn nhiều |

Lý do đề xuất A: demo này sống bằng việc worker/verifier **đọc và ghi qua REST từ Render**. Một tường lửa của host
rẻ chặn nhầm là cách làm demo hỏng đúng lúc quay video, và khó sửa vì phải nhờ hỗ trợ của host. Trên VPS anh kiểm soát hết.
Nếu anh không muốn quản máy, chọn B nhưng **làm bước 6 và chạy seed (bước 7) trước khi trả tiền cả năm** (nhiều nơi cho hoàn tiền 30 ngày).

## Các bước (cách A, khoảng 45 phút, FOUNDER)

1. **Tạo VPS.** Hetzner Cloud → project mới → Server: vị trí Falkenstein (hoặc Nuremberg), hình ảnh Ubuntu 24.04,
   loại rẻ nhất hiện có dùng CPU x86 chia sẻ (cỡ 2 vCPU, 4 GB), bật IPv4, thêm khoá SSH của anh, **không** bật mật khẩu root.
   Bật Backups (tôi đề xuất bật; thêm khoảng 20% giá; xem cuối file).
2. **Tên miền.** Ở nơi quản `levyrail.com` thêm bản ghi `A`: `demo` → địa chỉ IPv4 của VPS. (Đừng dùng Cloudflare
   proxy cho bản ghi này: để "DNS only", để Let's Encrypt cấp chứng chỉ trực tiếp.)
3. **Cài Docker** trên VPS (theo trang chính thức của Docker cho Ubuntu), đặt tường lửa chỉ mở cổng 22, 80, 443 (Hetzner Cloud Firewall trong Dashboard là dễ nhất).
4. **Dựng WordPress.** Tạo thư mục `/opt/demo` với hai file dưới, rồi `docker compose up -d`. Caddy tự xin chứng chỉ
   Let's Encrypt cho `demo.levyrail.com`. Thay `<MẬT-KHẨU-DB>` và `<MẬT-KHẨU-ROOT-DB>` bằng chuỗi ngẫu nhiên
   (`openssl rand -hex 24`), cất vào trình quản lý mật khẩu, **không** gửi cho tôi.

   `docker-compose.yml`:

   ```yaml
   services:
     db:
       image: mariadb:11
       restart: unless-stopped
       environment:
         MARIADB_DATABASE: wordpress
         MARIADB_USER: wordpress
         MARIADB_PASSWORD: <MẬT-KHẨU-DB>
         MARIADB_ROOT_PASSWORD: <MẬT-KHẨU-ROOT-DB>
       volumes: [db:/var/lib/mysql]
     wordpress:
       image: wordpress:6-php8.3-apache
       restart: unless-stopped
       depends_on: [db]
       environment:
         WORDPRESS_DB_HOST: db:3306
         WORDPRESS_DB_NAME: wordpress
         WORDPRESS_DB_USER: wordpress
         WORDPRESS_DB_PASSWORD: <MẬT-KHẨU-DB>
         WORDPRESS_CONFIG_EXTRA: |
           define('FORCE_SSL_ADMIN', true);
           define('DISALLOW_FILE_EDIT', true);
           define('WP_AUTO_UPDATE_CORE', 'minor');
       volumes: [wp:/var/www/html]
     caddy:
       image: caddy:2
       restart: unless-stopped
       ports: ["80:80", "443:443"]
       volumes: [./Caddyfile:/etc/caddy/Caddyfile:ro, caddy:/data]
   volumes: { db: {}, wp: {}, caddy: {} }
   ```

   `Caddyfile`:

   ```caddyfile
   demo.levyrail.com {
       respond /xmlrpc.php 403
       reverse_proxy wordpress:80
   }
   ```

   (Dòng `respond /xmlrpc.php 403` tắt XML-RPC. Caddy báo cho WordPress biết kết nối là HTTPS qua header
   `X-Forwarded-Proto`, và ảnh WordPress chính thức đọc header đó.)

5. **Cài WordPress.** Mở `https://demo.levyrail.com`, chạy trình cài đặt (tên site "Levyrail demo", user quản trị
   riêng, mật khẩu mạnh). Rồi trong wp-admin: Settings → Permalinks → "Post name"; Settings → Discussion → tắt bình
   luận; Appearance → chọn Twenty Twenty-Five; **Posts → Add New → viết một bài thử và bấm Publish** (bước 6 cần
   một bài đã đăng). Sau đó làm bước 1–2 của mục "C1 — site WordPress demo cho worker" trong
   `docs/runbook/founder-2026-12-07.md` (user `levyrail-bot`, vai trò Author, Application Password; nếu không thấy
   mục Application Passwords thì dừng và ghi lên #278).
6. **Kiểm từ Render** (tôi làm khi anh báo xong bước 5; không cần mật khẩu): chạy một lần
   `tsx infra/checks/outbound.ts https://demo.levyrail.com/wp-json/` trên Render (như
   `docs/lev-005/runbook-staging.md` mục 4) và đọc bài thử công khai tìm lớp `postid-<n>`. **Lưu ý:** lệnh kiểm
   chỉ chứng minh TLS hợp lệ; nó báo "đạt" cả khi site trả 403. Tôi chỉ coi là đạt khi trạng thái là **200**. Lần
   gọi có xác thực (đọc bài nháp bằng Application Password) chỉ xảy ra ở lần chạy seed đầu của bước 7; nếu lần đó
   báo lỗi 401/403 thì nghĩa là tường lửa hoặc mật khẩu, và tôi báo trên #278.
7. **Đặt vào Render và tạo bài nháp:** làm đúng mục "C1 — site WordPress demo cho worker" của
   `docs/runbook/founder-2026-12-07.md` (bước 3: bài nháp thuộc `levyrail-bot`; bước 4: ba biến
   `LEVYRAIL_CRED_WP_EUROVN_BLOG`, `LEVYRAIL_DEMO_BLOG_URL`, `LEVYRAIL_DEMO_BLOG_DRAFTS`, điền cả ba trong một lần).
   Địa chỉ site là `https://demo.levyrail.com`.
8. **Báo trên #278:** "[Đức] demo.levyrail.com xong: HTTPS ok, user levyrail-bot, Application Password đã cất".

## Hằng tháng (khoảng 15 phút)

Đăng nhập SSH, `sudo apt update && sudo apt upgrade`, rồi `cd /opt/demo && sudo docker compose pull && sudo docker compose up -d`, mở wp-admin xem có cập nhật plugin/giao
diện (nên giữ **không** cài plugin nào ngoài cái tắt XML-RPC). Gia hạn tên miền. Không dùng site này cho nội dung thật.

## Chưa chắc / cần Đức quyết

- Hai cách A/B.
- **Lệch spec cần Đức duyệt:** `docs/lev-005/spec.md` §2 đòi "giới hạn đăng nhập admin" và "sao lưu bởi host". Tôi đề
  xuất **bật Hetzner Backups** (đúng spec, thêm khoảng 20% giá). Giới hạn đăng nhập: bản này **chưa có** (cần
  plugin, mà tôi muốn giữ site không plugin); thay bằng mật khẩu admin dài ngẫu nhiên và không chia sẻ. Nếu anh
  muốn đúng spec, tôi thêm một plugin giới hạn đăng nhập vào bước 5.
- Tôi **chưa** chạy thử file compose ở trên trên máy thật. Nếu lần đầu có lỗi, dán dòng lỗi đầu tiên lên #278.
