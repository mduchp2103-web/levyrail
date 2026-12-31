# Bot Telegram của Levyrail: tạo bot và nối webhook (F2, bước liên kết)

Dành cho Đức (hoặc người vận hành). Bước này chỉ làm **một lần cho mỗi môi trường** (staging, production). Bản đầu của bot chỉ **liên kết tài khoản**: người dùng tạo mã trên dashboard rồi gửi `/start <mã>` cho bot. Bot trả lời `/start` ngay trong phản hồi của webhook nên **API không cần token của bot**; token dùng ở máy anh để gọi `setWebhook` (bước 4) và, để bot **gửi lời mời duyệt** tới chat đã liên kết, ở biến của `levyrail-worker` (bước 6). Không commit, không dán vào chat hay issue.

Cần: tài khoản Telegram của anh, `levyrail-api` đã chạy với `LEVYRAIL_CHAT_CODE_KEY` (xem `docs/lev-005/runbook-staging.md` §1 bước 4), và địa chỉ HTTPS công khai của API (staging: `https://levyrail-api.onrender.com`, production: địa chỉ `api.<tên miền>`).

## 1. Tạo bot (một lần)

1. Trong Telegram nhắn **@BotFather** → `/newbot` → đặt tên hiển thị và username (kết thúc bằng `bot`).
2. BotFather trả về **token** dạng `123456:ABC…`. Cất vào trình quản lý mật khẩu. Ai có token là điều khiển được bot.
3. Muốn bot chỉ hiện ở chat riêng: `/setjoingroups` → chọn bot → **Disable** (webhook cũng bỏ qua nhóm và kênh, nhưng đỡ bị mời nhầm).
4. Dùng hai bot riêng cho staging và production (hai token, hai bí mật), để mã liên kết thử không lẫn với thật.

## 2. Sinh bí mật webhook (mỗi môi trường một giá trị)

```bash
openssl rand -hex 32
```

Ra 64 ký tự chữ và số. **Không dùng nút Generate của Render**: giá trị Render sinh là base64 có `+`, `/`, `=` và Telegram từ chối. Cất giá trị vào trình quản lý mật khẩu. Hai môi trường phải khác nhau, và khác `LEVYRAIL_CHAT_CODE_KEY`, `LEVYRAIL_SESSION_SECRET`, `LEVYRAIL_IP_HASH_KEY`, `LEVYRAIL_API_KEY_PEPPER` (API từ chối khởi động nếu trùng, câu lỗi không nêu giá trị).

## 3. Đặt biến trên Render

`levyrail-api` → Environment → Add → tên `LEVYRAIL_TELEGRAM_WEBHOOK_SECRET`, giá trị ở bước 2 → Save → **Restart**. (Nếu biến đã có từ bước E5 của `founder-staging-checklist` (runbook nội bộ), giữ nguyên nó: bỏ qua bước 2 và dùng đúng giá trị đó ở bước 4; đừng thêm biến thứ hai.) (Render bỏ qua biến `sync: false` mới của một service đã tồn tại, nên phải nhập tay cả ở staging lẫn production; Blueprint mới tạo sẽ hỏi giá trị.) Không dùng Blueprint "Manual Sync" trên staging. Triển khai vẫn chỉ qua "Deploy a specific commit".

Kiểm tra: `GET /ready` vẫn 200. Gọi thử không có header bí mật phải bị từ chối:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<api>/internal/chat/telegram -H 'content-type: application/json' -d '{}'
```

Kết quả đúng: `401`. Nếu ra `404`: biến chưa được nạp (chưa Restart) hoặc `LEVYRAIL_CHAT_CODE_KEY` chưa có (khi đó API đã từ chối khởi động, xem log).

## 4. Nối webhook với Telegram (ở máy anh)

Đặt token và bí mật vào biến shell **chỉ trong phiên này** (đừng ghi vào file, đừng để vào lịch sử shell: bắt đầu dòng lệnh bằng một dấu cách nếu shell của anh bỏ qua dòng đó):

```bash
read -rs TG_TOKEN        # dán token, Enter
read -rs TG_SECRET       # dán bí mật ở bước 2, Enter
curl -s "https://api.telegram.org/bot${TG_TOKEN}/setWebhook" \
  --data-urlencode "url=https://<api>/internal/chat/telegram" \
  --data-urlencode "secret_token=${TG_SECRET}" \
  --data-urlencode 'allowed_updates=["message","callback_query"]'
unset TG_TOKEN TG_SECRET
```

`allowed_updates` phải có cả hai: `message` (mã liên kết trong DM) và `callback_query` (nút Approve/Reject trên lời mời duyệt). Thiếu `callback_query` thì bấm nút không tới Levyrail và nút cứ quay. Đặt lại webhook với danh sách mới là đủ, không cần đổi bí mật.

Trên Windows (PowerShell 7), cùng lệnh; token và bí mật không hiện trên màn hình và không vào lịch sử:

Dán **hai dòng đầu riêng** rồi nhập token và bí mật vào hai lời nhắc. Chỉ sau đó mới dán khối thứ hai: dán cả hai khối một lần thì `Read-Host` có thể đọc nhầm các dòng dán sau làm token.

```powershell
$tok = Read-Host -AsSecureString "Token"
$sec = Read-Host -AsSecureString "Secret"
```

```powershell
$t = ConvertFrom-SecureString $tok -AsPlainText
$s = ConvertFrom-SecureString $sec -AsPlainText
Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$t/setWebhook" -Body @{
  url             = "https://<api>/internal/chat/telegram"
  secret_token    = $s
  allowed_updates = '["message","callback_query"]'
}
(Invoke-RestMethod "https://api.telegram.org/bot$t/getWebhookInfo").result.allowed_updates
Remove-Variable tok, sec, t, s
```

Dòng trước `Remove-Variable` in ra `allowed_updates` hiện tại: phải có cả `message` và `callback_query`. Nếu anh dừng giữa chừng, chạy lại `Remove-Variable tok, sec, t, s` bằng tay để xoá token khỏi bộ nhớ của cửa sổ đó (hoặc đóng cửa sổ).

Telegram trả `{"ok":true,"result":true,"description":"Webhook was set"}`. Xem lại: `getWebhookInfo` (cùng dạng URL) phải cho đúng `url`, `pending_update_count` gần 0 và không có `last_error_message`.

## 5. Thử đầu cuối

1. Đăng nhập dashboard → tạo mã liên kết Telegram (hiện đúng một lần, sống 10 phút).
2. Mở chat **riêng** với bot → gửi `/start <mã>`.
3. Bot trả lời "This Telegram account is linked. Confirm it in the Levyrail dashboard…". Quay lại dashboard xác nhận danh tính.
4. Gửi `/start` không mã hoặc mã sai: bot hướng dẫn / báo mã không hợp lệ; gửi quá nhiều mã sai thì bot im lặng một lúc (có chủ ý).

## 6. Cho bot gửi lời mời duyệt (worker, sau khi PR nối dây của worker đã deploy)

Chỉ cần khi anh muốn Telegram **đẩy** lời mời duyệt tới chat đã liên kết (không có bước này thì lời mời vẫn hiện trên dashboard, bộ gửi của worker chỉ tắt, không lỗi).

1. Render → `levyrail-worker` → Environment, thêm hai biến (`sync: false` nên Blueprint **không** tự thêm cho dịch vụ đã có, phải gõ tay):
   - `LEVYRAIL_TELEGRAM_BOT_TOKEN` = token của bot (cùng token đã dùng ở bước 4, đúng môi trường). **Khác** `LEVYRAIL_TELEGRAM_WEBHOOK_SECRET`.
   - `LEVYRAIL_APP_ORIGIN` = địa chỉ dashboard, `https://…`, **không** có `/` cuối, đúng giá trị của `levyrail-api`. Có token mà thiếu hoặc sai origin thì worker **không khởi động** (có chủ ý: link trong lời mời sẽ hỏng).
2. Save, **Restart** worker.
3. Thử: tạo một hành động cần duyệt cho tenant đã liên kết Telegram → bot gửi một tin có nút Approve/Reject trong vài giây. Không tới: xem log worker (không có token hay URL trong log) và `docs/lev-005/runbook-staging.md`.

Telegram trả lỗi rõ ràng "chưa nhận" (429, không nối được) thì worker tự gửi lại; mọi trường hợp không rõ kết quả (hết giờ, 5xx) **không** gửi lại: anh duyệt trên dashboard (quy tắc 5).

## Đổi hoặc thu hồi

- **Đổi bí mật**: sinh giá trị mới → đổi biến trên Render → Restart → chạy lại `setWebhook` (bước 4) với giá trị mới. Giữa hai việc đó webhook bị từ chối (401), không mất tài khoản đã liên kết.
- **Lộ token bot**: BotFather `/revoke` để lấy token mới, rồi chạy lại bước 4 và đổi biến của worker (bước 6) + Restart. Lộ bí mật webhook: làm như đổi bí mật.
- **Tắt hẳn**: xoá biến `LEVYRAIL_TELEGRAM_WEBHOOK_SECRET` + Restart (route trả 404) và gọi `deleteWebhook`.
