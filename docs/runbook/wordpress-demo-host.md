# Runbook: nơi host site WordPress demo (`demo.levyrail.com`)

Trạng thái: bản của C2 ngày 8/12/2026, cập nhật 11/12 theo quyết định của Đức (Điều phối 7626509021): **ưu tiên miễn phí, phức tạp cũng được**.
Phương án chính là **Oracle Cloud Always Free (mục O)**; Hetzner (A) và hosting rẻ (B) là dự phòng, chỉ khi Oracle không được.
Chưa ai chạy thử các bước dưới trên máy chủ thật. **Các chi tiết riêng của Oracle (giới hạn, tên menu, cách thu hồi máy rảnh) tôi viết theo hiểu biết, chưa đọc được trang chính thức** (mạng của phiên bị chặn): nếu màn hình khác, ghi lên #278, đừng ép làm theo.
Nguồn yêu cầu: `docs/lev-005/spec.md` §2 và quyết định của Đức ở #278 (comment 7496713317): phần (b) "kiểm sau"
của demo là **một site WordPress riêng**, rẻ và ổn định, khoảng 3–5 USD/tháng.

## Site cần có gì (không thương lượng)

- HTTPS với chứng chỉ công khai (Let's Encrypt). Application Password của WordPress **chỉ hoạt động trên HTTPS**.
- REST API bật, địa chỉ `https://demo.levyrail.com/wp-json/` trả lời được **từ máy chủ Render ở Frankfurt**
  (worker và verifier gọi từ đó, không phải từ trình duyệt).
- Một user `levyrail-bot` với vai trò **Author** và một Application Password (`docs/lev-005/spec.md` §2).
- Giao diện có lớp `postid-<n>` trên `<body>` của bài (Twenty Twenty-Four/Five có). Verifier cần nó.
- Bình luận tắt, XML-RPC tắt, cập nhật nhỏ tự động bật.

## Mục O (chính): Oracle Cloud Always Free, khoảng 60–90 phút nếu không gặp trở ngại

Cái được: một máy ảo ARM (Ampere A1, tối đa 4 CPU và 24 GB RAM cho cả tài khoản) và ổ đĩa tới 200 GB **miễn phí**, không hết hạn.
Demo này chỉ cần **1 CPU, 6 GB RAM, ổ 50 GB**. Cái giá: đăng ký khó, và có ba chỗ dễ tắc.

**Ba chỗ dễ tắc (đọc trước khi bắt đầu):**

1. **Đăng ký có thể bị từ chối.** Oracle đòi thẻ ghi nợ/tín dụng thật (họ giữ tạm một khoản nhỏ rồi hoàn, không trừ tiền khi chỉ dùng
   tài nguyên Always Free) và hay từ chối thẻ ảo, thẻ trả trước và một số thẻ ngân hàng. Dùng thẻ thường, tên và địa chỉ **khớp đúng thẻ**.
   Bị từ chối thì thử lại với thẻ khác một lần; nếu vẫn không được thì chuyển sang dự phòng (mục A hoặc B), đừng thử nhiều lần.
2. **Vùng (region) chọn lúc đăng ký và không đổi được.** Chọn một vùng ở châu Âu, **không** chọn Frankfurt nếu thấy vùng khác gần:
   Frankfurt thường hết dung lượng ARM miễn phí. Gợi ý theo thứ tự: Amsterdam, Zurich, Stockholm, Milan, Paris, London, Frankfurt
   (gần máy Render ở Frankfurt thì tốt hơn, nhưng demo không cần nhanh). Nếu bước O3 báo **"Out of capacity"** thì thử lại sau vài
   giờ hoặc ngày khác; đó là chuyện thường. Nâng tài khoản lên **Pay As You Go** (vẫn miễn phí khi chỉ dùng phần Always Free, nhưng
   Oracle cấp dung lượng cho nó dễ hơn) thường giải quyết; cần thẻ như chỗ tắc số 1 (Oracle có thể giữ tạm một khoản xác minh trên thẻ lúc nâng cấp, hoàn lại sau).
3. **Máy rảnh có thể bị Oracle thu hồi.** Oracle nói máy Always Free dùng CPU quá thấp liên tục (khoảng dưới 20% trong 7 ngày) có thể bị
   dừng/thu hồi, mà site demo gần như rảnh. Tôi **không chắc** nâng lên Pay As You Go (O1) có tránh được việc này; mở site thường xuyên cũng không chắc đổi được số đo CPU của Oracle.
   Vì vậy **trước mỗi buổi quay/thử, kiểm site còn sống** (mở `https://demo.levyrail.com/wp-json/` thấy JSON). Nếu máy
   bị thu hồi, dựng lại theo runbook này mất khoảng một giờ (dữ liệu demo nhỏ, tạo lại được).

**O1. Đăng ký.** `cloud.oracle.com` → Sign up for Free Tier. Chọn **Home region** như trên. Sau khi vào được console, nên bấm
_Upgrade_ sang Pay As You Go ngay (không phát sinh phí khi chỉ dùng tài nguyên Always Free; **không** tạo máy "paid" nào khác).

**O2. Mạng.** Console → Networking → _Virtual cloud networks_ → _Start VCN Wizard_ → _Create VCN with Internet Connectivity_ (tên `demo`).
Mở VCN → _Security Lists_ → _Default Security List_ → _Add Ingress Rules_: nguồn `0.0.0.0/0`, giao thức TCP, cổng đích `80` và một luật
nữa cho `443` (cổng 22 đã mở sẵn).

**O3. Tạo máy.** Compute → _Instances_ → _Create instance_: tên `demo`; _Image_: **Ubuntu 24.04** (Canonical, bản `aarch64`/ARM);
_Shape_: **VM.Standard.A1.Flex**, **1 OCPU, 6 GB** (nhớ nhãn "Always Free-eligible"); mạng: VCN `demo`, subnet **công khai**, bật
_Assign a public IPv4 address_; SSH: dán khoá công khai của anh (hoặc để Oracle sinh và tải khoá riêng về, cất vào trình quản lý mật khẩu);
_Boot volume_: **50 GB**; Báo "Out of capacity" thì xem chỗ tắc số 2.
Khi máy ở trạng thái _Running_, chép **Public IP**.

**O4. Tên miền.** Ở nơi quản `levyrail.com` thêm bản ghi `A`: `demo` → Public IP của máy (**"DNS only"**, không bật proxy Cloudflare, như bước 2
của mục A dưới đây). Nếu DNS chưa kịp, có thể dùng tạm địa chỉ dạng `<IP với dấu gạch>.sslip.io` (ví dụ `203-0-113-9.sslip.io`) trong Caddyfile ở bước 4 **chỉ để thử
HTTPS**; **đừng chạy trình cài WordPress (bước 5) trên địa chỉ đó**, vì WordPress lưu địa chỉ site vào database và đổi sang
`demo.levyrail.com` sau đó làm hỏng liên kết. Chờ `demo.levyrail.com` trỏ đúng rồi mới làm bước 5.

**O5. Mở tường lửa trong máy.** Ảnh Ubuntu của Oracle có luật `iptables` chặn mọi cổng ngoài 22, **kể cả khi O2 đã mở**; đây là chỗ tắc phổ biến nhất
(cổng 80/443 "không vào được" dù đúng hết). SSH vào máy (`ssh ubuntu@<IP>`) rồi:

```bash
sudo iptables -I INPUT 1 -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 1 -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

Nếu `netfilter-persistent` không có: `sudo apt-get install -y iptables-persistent` rồi chạy lại dòng cuối. Kiểm (Docker chưa cài nên chưa có gì nghe ở cổng 80): từ máy anh `curl -I http://<IP>`. **"Connection refused" là đạt.**
"No route to host" nghĩa là luật `iptables` trên vẫn đang chặn; "timeout" nghĩa là thiếu luật Security List ở O2.

**O6. Cài Docker.** Theo trang chính thức của Docker cho Ubuntu (bản `arm64`/`aarch64`): thêm kho apt của Docker rồi
`sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin`; dùng `sudo` cho lệnh `docker`, hoặc thêm `ubuntu` vào nhóm `docker` (`sudo usermod -aG docker ubuntu`) rồi đăng xuất và SSH lại. Các ảnh trong file compose
bên dưới (`mariadb`, `wordpress`, `caddy`) đều có bản ARM.

**O7. Dựng WordPress.** Làm đúng **bước 4 đến bước 8** của mục A dưới đây (file `docker-compose.yml`, `Caddyfile`, cài WordPress, kiểm từ Render, đặt vào Render, báo #278),
thay "VPS" bằng máy Oracle này. Khác biệt duy nhất: trên Oracle, tường lửa là **hai lớp** (Security List ở O2 và `iptables` ở O5), không phải Hetzner Cloud Firewall.

**Sao lưu tối thiểu (thay "Hetzner Backups" của spec):** Oracle chỉ cho **một số ít bản sao lưu ổ đĩa miễn phí** (tôi nhớ là 5, **chưa kiểm**); vượt số đó
trên tài khoản Pay As You Go thì **tính tiền**. Vì vậy làm bản sao lưu ổ boot **bằng tay** (Compute → Boot volumes → _Create manual backup_, giữ tối đa vài bản) và **không** bật chính sách
tự động `bronze` (nó giữ nhiều bản theo tháng và năm). Thêm: mỗi tuần, trong thư mục `/opt/demo`, chạy
`sudo docker compose exec -T db sh -c 'mariadb-dump -uroot -p"$MARIADB_ROOT_PASSWORD" wordpress' | gzip > ~/wp-$(date +%F).sql.gz` và tải về máy (cho tới khi có cron).
Demo dữ liệu nhỏ, dựng lại được: mất không nghiêm trọng.

**Thời gian Đức làm:** O1 15 phút (không tính chờ duyệt thẻ), O2 10, O3 10, O4 5, O5 5, O6 10, O7 30 → **khoảng 90 phút**, cộng thời gian chờ nếu "Out of capacity".

**Nếu Oracle không được** (thẻ bị từ chối, hết dung lượng nhiều ngày, bị thu hồi lặp lại): dùng mục A (Hetzner; Điều phối nói từ 26/6/2026 Hetzner hạn chế tạo server mới cho khách mới và
giá CX23 đã tăng, nên **kiểm trang tạo server trước**) hoặc B (hosting WordPress rẻ, thử REST trước khi trả cả năm). Dùng lại bước 4–8 của mục A (B không có Docker/Caddy, nên với B chỉ bước 5–8).

## Hai cách dự phòng (A và B), và cái tôi đề xuất trước 11/12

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
   `founder-2026-12-07` (runbook nội bộ) (user `levyrail-bot`, vai trò Author, Application Password; nếu không thấy
   mục Application Passwords thì dừng và ghi lên #278).
6. **Kiểm từ Render** (tôi làm khi anh báo xong bước 5; không cần mật khẩu): chạy một lần
   `tsx infra/checks/outbound.ts https://demo.levyrail.com/wp-json/` trên Render (như
   `docs/lev-005/runbook-staging.md` mục 4) và đọc bài thử công khai tìm lớp `postid-<n>`. **Lưu ý:** lệnh kiểm
   chỉ chứng minh TLS hợp lệ; nó báo "đạt" cả khi site trả 403. Tôi chỉ coi là đạt khi trạng thái là **200**. Lần
   gọi có xác thực (đọc bài nháp bằng Application Password) chỉ xảy ra ở lần chạy seed đầu của bước 7; nếu lần đó
   báo lỗi 401/403 thì nghĩa là tường lửa hoặc mật khẩu, và tôi báo trên #278.
7. **Đặt vào Render và tạo bài nháp:** làm đúng mục "C1 — site WordPress demo cho worker" của
   `founder-2026-12-07` (runbook nội bộ) (bước 3: bài nháp thuộc `levyrail-bot`; bước 4: ba biến
   `LEVYRAIL_CRED_WP_EUROVN_BLOG`, `LEVYRAIL_DEMO_BLOG_URL`, `LEVYRAIL_DEMO_BLOG_DRAFTS`, điền cả ba trong một lần).
   Địa chỉ site là `https://demo.levyrail.com`.
8. **Báo trên #278:** "[Đức] demo.levyrail.com xong: HTTPS ok, user levyrail-bot, Application Password đã cất".

## Hằng tháng (khoảng 15 phút)

Đăng nhập SSH, `sudo apt update && sudo apt upgrade`, rồi `cd /opt/demo && sudo docker compose pull && sudo docker compose up -d`, mở wp-admin xem có cập nhật plugin/giao
diện (nên giữ **không** cài plugin nào ngoài cái tắt XML-RPC). Gia hạn tên miền. Không dùng site này cho nội dung thật.

## Chưa chắc / cần Đức quyết

- Mục O (Oracle) là chính theo Đức; A/B chỉ khi O không được.
- **Lệch spec cần Đức duyệt:** `docs/lev-005/spec.md` §2 đòi "giới hạn đăng nhập admin" và "sao lưu bởi host". Với mục O, sao lưu là
  **bản sao lưu ổ boot làm tay (số lượng miễn phí giới hạn) cộng một bản dump database mỗi tuần**, không phải sao lưu tự động của host; nếu theo mục A thì tôi đề
  xuất **bật Hetzner Backups** (đúng spec, thêm khoảng 20% giá). Giới hạn đăng nhập: bản này **chưa có** (cần
  plugin, mà tôi muốn giữ site không plugin); thay bằng mật khẩu admin dài ngẫu nhiên và không chia sẻ. Nếu anh
  muốn đúng spec, tôi thêm một plugin giới hạn đăng nhập vào bước 5.
- Tôi **chưa** chạy thử file compose ở trên trên máy thật. Nếu lần đầu có lỗi, dán dòng lỗi đầu tiên lên #278.
