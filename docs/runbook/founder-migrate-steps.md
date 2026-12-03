# Đợt T2 (7/12): chạy migration và đưa staging lên (từng nút bấm, khoảng 45 phút)

Viết cho anh Đức, không cần biết code. Tiếp ngay sau E6 của `docs/runbook/founder-staging-checklist.md`.
Tên nút của Render có thể khác đôi chút; ý từng bước thì không đổi. Tắc ở đâu: chụp màn hình
(che khoá bí mật) và hỏi ở #278. **Đừng coi email lỗi của API trước bước 6 là sự cố**: database
chưa có bảng nên API đỏ là đúng.

Trạng thái đầu vào (3/12): Blueprint đã tạo; `levyrail-probe` và `levyrail-backup` đang
_Suspended_; E7–E11 chưa làm. Mọi dịch vụ vẫn chạy bản lúc tạo Blueprint, tức bản cũ.

## Trước khi bắt đầu (5 phút)

- [ ] Máy tính, trình quản lý mật khẩu mở, tab Render và tab #278.
- [ ] Hỏi ở #278 "SHA nào?": C2 trả lời **một SHA** của `main` có CI xanh (40 ký tự hoặc 7 ký
      tự đầu). Dùng đúng SHA đó ở mọi bước dưới; không tự chọn commit khác.
- [ ] Kiểm tên API ngay (làm E10 trước): mở `levyrail-api`, địa chỉ phải đúng
      `https://levyrail-api.onrender.com`. Sai thì **Suspend `levyrail-web`** và báo #278.

## 1. Điền các biến còn thiếu (E7) — chỉ lưu, chưa deploy

Làm đúng theo E7 của checklist (Turnstile site key trên `levyrail-web`; khoá Turnstile, Resend,
`LEVYRAIL_APP_ORIGIN`, `LEVYRAIL_EMAIL_FROM` trên `levyrail-api`). Khi Render hỏi, chọn
**Save only** (chỉ lưu, không deploy) nếu có nút đó; nếu chỉ có "Save, rebuild and deploy" thì cứ
bấm, rồi bước 4 deploy lại đúng SHA.

- [ ] Chưa đổi `LEVYRAIL_SIGNUPS_ENABLED` (vẫn `false`) cho tới khi staging xanh ở bước 7.
- [ ] E8 (cất ba khoá tự sinh vào trình quản lý mật khẩu) và E9 (Auto Sync = No) làm luôn ở đây.

## 2. Đưa dịch vụ migrate lên đúng SHA

- [ ] Render → `levyrail-migrate` → _Manual Deploy → Deploy a specific commit_ → dán SHA → bấm
      Deploy. Chờ trạng thái _Live_ (build vài phút). Đây là job, không phải web: "Live" nghĩa là
      đã build xong, chưa chạy gì.

## 3. Chạy migration

- [ ] Cũng ở `levyrail-migrate` → mục _Jobs_ hoặc _Runs_ → **Trigger Run** (_Run Job_).
- [ ] Chờ xong rồi mở log. Dòng cuối phải gồm `migrated: last migration …; runtime role
levyrail_runtime ok` và `roles-report: ok`. Chép **ba dòng cuối** của log vào #278 (không
      có khoá nào trong đó).
- [ ] Lỗi (đỏ, `failed`, `database role check failed`, `history mismatch`): **dừng**, chép log
      vào #278, không bấm gì thêm. Migration chưa áp nửa chừng khi lỗi ở bước kiểm lịch sử.

## 4. Deploy lại các dịch vụ, đúng thứ tự

Với **mỗi** dịch vụ dưới đây: _Manual Deploy → Deploy a specific commit_ → cùng SHA → chờ _Live_
rồi mới sang dịch vụ kế:

- [ ] 1. `levyrail-api` (chờ _Live_; nếu đỏ quá 5 phút: chép log ở #278)
- [ ] 2. `levyrail-worker`
- [ ] 3. `levyrail-web` (cần thiết để mang Turnstile site key, vì nó dùng lúc build)
- [ ] 4. `levyrail-landing` (nếu có nút deploy; trang giới thiệu)

## 5. Bật lại probe và backup

Hai dịch vụ này đang _Suspended_ để khỏi gửi email lỗi. **Chỉ làm sau khi API xanh (bước 6).**

- [ ] `levyrail-probe` → _Resume_ (hoặc _Resume Service_). Rồi _Manual Deploy → Deploy a specific
      commit_ → cùng SHA (nếu không deploy, nó chạy bản cũ).
- [ ] `levyrail-backup`: giữ _Suspended_ nếu các ô `BACKUP_*` còn `unset` (nó sẽ báo lỗi mỗi
      đêm). Chỉ _Resume_ khi đã có giá trị thật.

## 6. Kiểm API

- [ ] Mở trình duyệt: `https://levyrail-api.onrender.com/health` → thấy `ok`/200.
- [ ] `https://levyrail-api.onrender.com/ready` → 200 và có `"status":"ready"`. Nếu 503: chép
      nội dung (không có khoá) vào #278. Thường là vì migration chưa xong hoặc `DATABASE_URL` sai
      (làm lại E6).

## 7. Báo xong

Comment ở #278, đúng khuôn này, không kèm khoá:

```
[Founder] T2 xong
- SHA đã deploy: …
- migrate log (3 dòng cuối): …
- /health: 200 · /ready: 200 / lỗi …
- probe: Resumed / để Suspended · backup: Suspended
- Bước chưa làm được: …
```

Sau đó C2 hướng dẫn bước kế (bật đăng ký trên staging theo E7 và kiểm theo
`docs/runbook/staging-verification.md`).

## Nếu gặp trục trặc

| Thấy gì                                         | Làm gì                                                                                         |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `/ready` trả 503 sau bước 4                     | `levyrail-api` → Logs, chép 20 dòng cuối vào #278; kiểm `DATABASE_URL` (E6)                    |
| Log migrate: `database role check failed`       | `DATABASE_URL` đang là URL của chủ database: làm lại E6                                        |
| Log migrate: lịch sử lệch (`history mismatch`)  | dừng; không chạy lại; hỏi #278 (job từ chối trước khi đổi gì)                                  |
| Trang web hiện nhưng đăng ký không có ô Captcha | `levyrail-web` thiếu `VITE_TURNSTILE_SITE_KEY` lúc build: kiểm biến rồi deploy lại             |
| Lỡ dán khoá vào chat, issue hay ảnh             | huỷ khoá ở nơi tạo (Resend, Turnstile, Render), tạo mới; mục "Nếu gặp trục trặc" của checklist |
