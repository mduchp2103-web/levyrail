# Đợt T2 (7/12): chạy migration và đưa staging lên (từng nút bấm, khoảng 45 phút)

Viết cho người bấm nút, không cần biết code. Tiếp ngay sau E6 của `docs/runbook/founder-staging-checklist.md`.
Tên nút của Render có thể khác đôi chút; ý từng bước thì không đổi. Tắc ở đâu: chụp màn hình
(che khoá bí mật) và hỏi ở #278. **Đừng coi email lỗi của API trước bước 6 là sự cố**: database
chưa có bảng nên API đỏ là đúng.

Trạng thái đầu vào (3/12): Blueprint đã tạo; `levyrail-probe` và `levyrail-backup` đang
_Suspended_; E7–E11 chưa làm. Mọi dịch vụ vẫn chạy bản lúc tạo Blueprint, tức bản cũ.

## Trước khi bắt đầu (5 phút)

- [ ] Máy tính, trình quản lý mật khẩu mở, tab Render và tab #278.
- [ ] Hỏi ở #278 "SHA nào?": C2 trả lời **một SHA** của `main` có CI xanh (đủ 40 ký tự, kèm
      tên nhánh `release-<8 ký tự đầu>`). Dùng đúng SHA đó ở mọi bước dưới; không tự chọn commit khác.
- [ ] Kiểm tên API ngay (làm E10 trước): mở `levyrail-api`, địa chỉ phải đúng
      `https://levyrail-api.onrender.com`. Sai thì **Suspend `levyrail-web`** và báo #278.

## 1. Điền các biến còn thiếu (E7) — chỉ lưu, chưa deploy

Làm đúng theo E7 của checklist (Turnstile site key trên `levyrail-web`; khoá Turnstile, Resend,
`LEVYRAIL_APP_ORIGIN`, `LEVYRAIL_EMAIL_FROM` trên `levyrail-api`) và sửa `DATABASE_URL_AUTH` của
`levyrail-api` thành URL thật (E6). Khi Render hỏi, chọn
**Save only** (chỉ lưu, không deploy) nếu có nút đó; nếu chỉ có "Save, rebuild and deploy" thì cứ
bấm, rồi bước 4 deploy lại đúng SHA.

- [ ] Chưa đổi `LEVYRAIL_SIGNUPS_ENABLED` (vẫn `false`) cho tới khi staging xanh ở bước 7.
- [ ] E8 (cất bốn khoá tự sinh vào trình quản lý mật khẩu) và E9 (Auto Sync = No) làm luôn ở đây.

## 2. Đưa dịch vụ migrate lên đúng SHA

- [ ] Đây là **cron job**, nên không dùng "Deploy a specific commit" mà dùng nhánh phát hành
      `release-<8 ký tự đầu của SHA>` (C2 tạo nhánh này tại SHA trước khi đăng SHA). Render →
      `levyrail-migrate` → _Settings → Build & Deploy → Branch_ = tên nhánh đó → _Save Changes_ →
      _Manual Deploy → Deploy latest commit_. **Không bao giờ build khi Branch là `main`.** Chờ
      _Live_ (build vài phút; với job, "Live" nghĩa là đã build xong, chưa chạy gì). Log phải có
      dòng `Checking out commit` kèm đúng 40 ký tự của SHA; khác thì dừng và hỏi ở #278 (levyrail-ops #4).

## 3. Chạy migration

- [ ] Cũng ở `levyrail-migrate` → mục _Jobs_ hoặc _Runs_ → **Trigger Run** (_Run Job_). Bấm
      **đúng một lần**; đừng bấm lại khi nó đang chạy (Render huỷ lần đang chạy).
- [ ] Chờ xong rồi mở log. Job làm ba việc nối nhau nên log dài; **tìm và chép ba dòng này** vào
      #278 (không có khoá nào trong đó):
  1. dòng bắt đầu bằng `migrated: last migration …; runtime role levyrail_runtime ok`;
  2. dòng bắt đầu bằng `seed ok: created …` (hoặc `seed skipped: …` nếu blog demo còn `unset`);
  3. dòng cuối cùng `roles-report: ok`.
- [ ] Lỗi (đỏ, `failed`, một dòng bắt đầu bằng `MigrateError:` hoặc `roles-report: … finding(s)`
      hoặc `FAIL …`): **dừng**, chép các dòng lỗi vào #278, **không chạy lại, không bấm gì
      thêm**. Riêng lỗi `MigrateError: … another history` thì job từ chối _trước khi_ đổi gì;
      các lỗi khác có thể đã đổi một phần database, nên chỉ C2 quyết bước kế.
- [ ] **Xong (xanh) thì _Suspend_ ngay `levyrail-migrate`.** Lịch của nó là `0 0 31 2 *` (ngày không
      tồn tại) nhưng đêm 9/12 Render vẫn tự chạy nó; để _Resumed_ là có thể có một lần chạy
      migration ngoài ý muốn. Lần sau cần chạy: _Resume_ → đặt Branch = nhánh phát hành mới như bước 2 (_Save
      Changes_) → _Deploy latest commit_ → _Trigger Run_ → xong thì _Suspend_ lại.

## 4. Deploy lại các dịch vụ, đúng thứ tự

Với **mỗi** dịch vụ dưới đây: _Manual Deploy → Deploy a specific commit_ → cùng SHA → chờ _Live_
rồi mới sang dịch vụ kế:

- [ ] 1. `levyrail-api` (chờ _Live_; nếu đỏ quá 5 phút: chép log ở #278)
- [ ] 2. `levyrail-worker`
- [ ] 3. `levyrail-web` (cần thiết để mang Turnstile site key, vì nó dùng lúc build)
- [ ] 4. `levyrail-landing` (trang giới thiệu)

## 5. Kiểm API

- [ ] Mở trình duyệt: `https://levyrail-api.onrender.com/health` → 200.
- [ ] `https://levyrail-api.onrender.com/ready` → 200 và có `"status":"ready"`. Nếu 503: chép nội
      dung (không có khoá) vào #278. Trường `reason` cho biết: `database` → kiểm `DATABASE_URL`
      (E6); `schema` → migration chưa chạy xong hoặc API chưa ở đúng SHA (hỏi #278 trước khi chạy lại bước 3; bước 4 thì làm lại được).

## 6. Bật lại probe (chỉ khi `/ready` = 200 ở bước 5)

`levyrail-probe` và `levyrail-backup` đang _Suspended_ để khỏi gửi email lỗi.

- [ ] `levyrail-probe` (cũng là cron job) → _Resume_. Ngay sau đó đặt _Branch_ = `release-<8 ký tự đầu>`
      như bước 2 (_Save Changes_) → _Manual Deploy → Deploy latest commit_ (nếu không, nó chạy bản lúc tạo
      Blueprint, không phải bản của SHA này).
- [ ] `levyrail-backup`: giữ _Suspended_ nếu các ô `BACKUP_*` còn `unset` (nó sẽ báo lỗi mỗi
      đêm). Khi đã có giá trị thật: _Resume_ rồi đặt Branch = nhánh phát hành như bước 2 (_Save Changes_) và _Deploy latest commit_ ngay.

## 7. Báo xong

Comment ở #278, đúng khuôn này, không kèm khoá:

```
[Founder] T2 xong
- SHA đã deploy: …
- migrate log: dòng migrated: … · dòng seed … · dòng cuối roles-report: …
- /health: 200 · /ready: 200 / lỗi … (reason …)
- probe: Resumed + đã deploy / để Suspended · backup: Suspended
- Bước chưa làm được: …
```

Sau đó C2 hướng dẫn bước kế (bật đăng ký trên staging theo E7 và kiểm theo
`docs/runbook/staging-verification.md`).

## Nếu gặp trục trặc

| Thấy gì                                                              | Làm gì                                                                                         |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `/ready` trả 503 sau bước 4                                          | `levyrail-api` → Logs, chép 20 dòng cuối vào #278; xem `reason` (bước 5)                       |
| Log của `levyrail-api` (bước 4 hoặc 5): `database role check failed` | `DATABASE_URL` đang là URL của chủ database: làm lại E6                                        |
| Log migrate: `MigrateError: … another history`                       | dừng; không chạy lại; hỏi #278 (job từ chối trước khi đổi gì)                                  |
| Log migrate: `MigrateError: … does not record every migration`       | dừng; không chạy lại; hỏi #278 (có thể đã áp một phần)                                         |
| Trang web hiện nhưng đăng ký không có ô Captcha                      | `levyrail-web` thiếu `VITE_TURNSTILE_SITE_KEY` lúc build: kiểm biến rồi deploy lại             |
| Lỡ dán khoá vào chat, issue hay ảnh                                  | huỷ khoá ở nơi tạo (Resend, Turnstile, Render), tạo mới; mục "Nếu gặp trục trặc" của checklist |
