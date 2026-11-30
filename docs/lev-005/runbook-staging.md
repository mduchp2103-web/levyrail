# Runbook deploy — staging và production trên Render (LEV-005, C7)

Dành cho người vận hành (founder). Cấu hình nằm ở `render.yaml`; lý do mọi lựa chọn ở
`docs/lev-005/deploy-spec.md` (ADR-003, ADR-005a). Staging và production là **cùng một cấu hình**
(`LEVYRAIL_ENV=production`): staging chỉ là một workspace/Blueprint thứ hai trỏ tới cùng repo.
Việc nào cần tài khoản hay khoá của anh được đánh dấu **FOUNDER**; mọi thứ khác làm được ngay.

## 0. Anh cần chuẩn bị (FOUNDER, không cần hết một lúc)

| Việc                                                                                                                                                                                                                   | Cần cho                            | Nếu chưa có                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------- |
| Tài khoản Render, workspace Hobby, vùng **Frankfurt**                                                                                                                                                                  | mọi thứ                            | không deploy được                                                                |
| Email nhận cảnh báo của Render (Dashboard → Integrations → Notifications → Email)                                                                                                                                      | cảnh báo (§6)                      | không có cảnh báo nào tới anh                                                    |
| Mật khẩu role runtime: chuỗi 48 ký tự hex (`openssl rand -hex 24`), **cất vào trình quản lý mật khẩu**                                                                                                                 | §2                                 | không                                                                            |
| Tên miền (dashboard, API, blog demo) và blog WordPress demo + Application Password của `levyrail-bot`                                                                                                                  | §2, demo                           | dùng địa chỉ `*.onrender.com`; demo WordPress chờ                                |
| Khoá GPG cho backup: `gpg --quick-generate-key "levyrail backup" default default never`, ghi lại **vân tay 40 ký tự** (khoá chính), xuất khoá công khai `gpg --armor --export <vân tay>`; **khoá riêng ở lại máy anh** | backup (§7)                        | job backup báo lỗi rõ ràng mỗi đêm cho tới khi có                                |
| Bucket tương thích S3 cho bản sao ngoài máy chủ (một đường dẫn **riêng** cho staging và production)                                                                                                                    | backup (§7)                        | như trên                                                                         |
| Khoá Cloudflare Turnstile, nhà cung cấp email                                                                                                                                                                          | đăng ký qua magic link (mã của C2) | API production từ chối chạy với bản giả (ADR-005 §2.13): chờ khi mã đó phát hành |
| Hạn mức chi tiêu hàng tháng đặt trong console của Anthropic                                                                                                                                                            | chặn cuối cùng về chi phí          | nên đặt trước khi bật bất cứ gì gọi mô hình                                      |

## 1. Tạo Blueprint lần đầu

1. Render Dashboard → **New → Blueprint** → chọn repo → Render đọc `render.yaml`.
2. Render hỏi giá trị **một lần duy nhất** cho các biến `sync: false`. Điền:

   | Biến (dịch vụ)                                                                                                | Điền gì                                                                                                                  |
   | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
   | `LEVYRAIL_RUNTIME_ROLE_PASSWORD` (levyrail-migrate)                                                           | chuỗi hex ở §0                                                                                                           |
   | `DATABASE_URL` (levyrail-api, levyrail-worker)                                                                | tạm `postgres://levyrail_runtime:<hex>@HOST:5432/levyrail`; **sửa HOST ở bước 3** (chưa biết trước)                      |
   | `LEVYRAIL_CRED_WP_EUROVN_BLOG` (levyrail-worker)                                                              | `levyrail-bot:<Application Password>` hoặc `unset` nếu chưa có blog (job chỉ báo "skipped" cho blog)                     |
   | `LEVYRAIL_DEMO_BLOG_URL`, `LEVYRAIL_DEMO_BLOG_DRAFTS` (migrate)                                               | `https://…` của blog demo và id bài nháp phân cách bằng dấu phẩy; hoặc `unset` nếu chưa có (seed bỏ qua blog, không lỗi) |
   | `LEVYRAIL_PROBE_API_URL` (levyrail-probe)                                                                     | `https://levyrail-api.onrender.com` (đúng tên dịch vụ; sửa ở §4 nếu Render đặt tên khác)                                 |
   | `BACKUP_GPG_PUBLIC_KEY`, `BACKUP_GPG_RECIPIENT`, `BACKUP_REMOTE`, `RCLONE_CONFIG_OFFSITE_*` (levyrail-backup) | khoá công khai, vân tay, `offsite:<bucket>/<staging hoặc production>`, cấu hình S3; hoặc `unset`                         |

   Giá trị `unset` làm job tương ứng **thất bại có thông báo rõ** (không có gì chạy sai lặng lẽ) cho tới khi anh thay bằng giá trị thật.

3. Khi database `levyrail-db` đã tạo xong: trang database → **Internal Database URL** → lấy `HOST` (dạng `dpg-xxxx-a`) → sửa `DATABASE_URL` của **cả hai** dịch vụ `levyrail-api` và `levyrail-worker`. Mật khẩu trong URL chỉ gồm chữ và số nên không cần mã hoá.
4. **Cất `LEVYRAIL_API_KEY_PEPPER` vào trình quản lý mật khẩu** (Environment của `levyrail-api`, Render tự sinh): mất hoặc đổi nó là mọi API key hiện có hết hiệu lực. Cũng nhớ `LEVYRAIL_SESSION_SECRET` và `LEVYRAIL_IP_HASH_KEY` (đổi chúng là mọi phiên đăng nhập bị thu hồi / mọi bộ đếm giới hạn reset).
5. Database **không mở ra Internet** (`ipAllowList: []`). Muốn nối từ máy anh (drill ở §7, kiểm tra ở §5) thì thêm IP của anh tạm thời ở trang database → Access Control, **xong phải xoá**.

Render bỏ qua các biến `sync: false` khi cập nhật Blueprint sau này: biến mới thêm vào `render.yaml` của một service đã tồn tại phải nhập tay trong Dashboard. Mỗi khi PR thêm biến secret mới, mô tả PR ghi rõ tên.

## 2. Mỗi lần release (thứ tự bắt buộc)

Một release là **một SHA của `main` có CI xanh**. Không dịch vụ nào tự deploy (`autoDeployTrigger: "off"`).

1. Chọn SHA: commit `main` mới nhất có CI xanh (xem tab Actions). Ghi lại SHA.
2. Dịch vụ **`levyrail-migrate`** → _Manual Deploy → Deploy a specific commit_ → dán SHA. Chờ build xong.
3. Cũng ở `levyrail-migrate` → _Runs → Trigger Run_. Đọc dòng cuối của log:
   `migrated: last migration <hash>; runtime role levyrail_runtime ok; auth login role not configured (not checked)` (sau này thêm `auth role … ok`) và, nếu `LEVYRAIL_SEED_DEMO=true`, `seed ok: created …`. **Lỗi ở bước này dừng release.** Thông báo lỗi nêu tên role hoặc biến, không bao giờ nêu giá trị.
4. **`levyrail-api`**, **`levyrail-worker`**, **`levyrail-web`** → _Deploy a specific commit_ → cùng SHA, theo thứ tự đó. Bước này **khởi động lại** api và worker: bắt buộc sau bước 3, vì kết nối mở trước khi job thu hồi `TEMPORARY` vẫn giữ quyền tạo bảng tạm cho tới khi đóng (job migration lần đầu có thay đổi quyền).
5. Kiểm: `https://<api>/health` → 200, `https://<api>/ready` → 200 (`status: ready`, `worker.heartbeat_age_ms` nhỏ hơn vài giây). `levyrail-probe` sẽ báo trong 5 phút nếu sai.
6. Ghi vào bằng chứng release: SHA, ngày, kết quả các kiểm tra ở §5.

## 3. Rollback theo SHA

Đưa **cả bốn dịch vụ** về SHA tốt trước đó bằng cùng các bước §2 (bước 2–3 cho migrate là tuỳ chọn nếu bản cũ không cần migration khác). Render cũng có nút _Rollback_ ở trang _Deploys_ (dùng lại build cũ, nhanh hơn).

- Migration chỉ đi **tiến**; mỗi migration phải tương thích với bản release ngay trước (thêm trước, bỏ sau ở release sau nữa).
- **Hiện còn một chặn (issue #273, PR #279 của C2):** `/ready` đòi hash migration của database bằng đúng bản build, nên bản cũ không bao giờ khoẻ sau khi database đã tiến và Render **huỷ** deploy quay lui sau 15 phút. Tới khi #279 merge, rollback chỉ làm được trước khi chạy migration mới; sau đó phương án là sửa tiến (bản mới hơn) chứ không lùi.

## 4. Địa chỉ API và web

`levyrail-web` rewrite `/v1/*` và `/public/*` tới `https://levyrail-api.onrender.com`. Nếu Render đặt cho API một địa chỉ khác (tên trùng) hoặc anh gắn tên miền riêng: sửa hai dòng `destination` trong `render.yaml` (và `LEVYRAIL_PROBE_API_URL`), rồi cập nhật Blueprint. Kiểm tra W sau lần deploy đầu (§5): POST và cookie đi xuyên qua rewrite; đo số proxy chèn vào `X-Forwarded-For` để đặt `LEVYRAIL_TRUSTED_PROXY_HOPS` (hiện `0`: dùng địa chỉ socket, an toàn).

## 5. Kiểm tra trước khách đầu tiên (ADR-003) — chạy trên staging 18–21/12

Mỗi kiểm tra ghi (SHA, ngày, kết quả) vào bằng chứng release; một kiểm tra đỏ **chặn** onboarding.

| #   | Kiểm tra                                                                               | Cách chạy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Role: owner tách khỏi runtime; không `BYPASSRLS`; không `CONNECT`/`TEMPORARY` theo tên | **Chính job `levyrail-migrate` kiểm mỗi lần chạy** (role, `TEMPORARY`, quyền của cả bốn role: hàm đăng nhập, bảng, cột, sequence, grant option, `CREATE`) và thất bại nếu sai; dòng log ở §2 bước 3 là bằng chứng. Thêm: `DATABASE_URL=<runtime> LEVYRAIL_OWNER_ROLE=levyrail_owner tsx infra/checks/roles-report.ts` liệt kê **mọi** thành viên của `levyrail_app` và `levyrail_auth` (job chỉ biết hai login đã cấu hình). Nếu job báo "owner thiếu `CREATEROLE`/`ADMIN OPTION`": Render Postgres không cho tách role như thiết kế → **dừng, báo cho C7/founder mở lại ADR-003** (đừng cấp quyền tay để cho qua). Đừng bỏ `checkNoTemporary` hay kiểm role vì nghĩ cái kia đã bao phủ: mỗi cái bắt một việc khác |
| 2   | RLS với hai tenant; bảng append-only từ chối UPDATE/DELETE                             | `DATABASE_URL=<runtime> tsx infra/checks/rls-smoke.ts` (chạy sau seed, một lần trên service API; chỉ đọc, mọi câu lệnh rollback): hai tenant seed không thấy nhau trong mọi bảng có `org_id`, không có tenant context thì không thấy gì, ghi chéo tenant bị từ chối, trigger append-only còn bật và role runtime không có UPDATE/DELETE/TRUNCATE. Hành vi trên từng dòng của mọi bảng append-only do `tests/critical` kiểm trên cùng migration; kèm theo chạy `tests/critical` và `tests/adversarial` trên database staging **sao chép** (không trên database có khách)                                                                                                                                            |
| 3   | Khôi phục PITR + `verify-restore.sh`, đo thời gian                                     | trang Recovery/Backups của database → khôi phục về database **mới** tại thời điểm chọn; thêm IP của anh vào database mới; `PGDATABASE=<db gốc> … infra/backup/drill.sh` (hoặc `verify-restore.sh <file>`); ghi thời gian đo. Lần chạy local: `docs/lev-005/restore-drill-2026-11-30.md`                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 4   | HTTPS ra ngoài từ worker (blog demo, API mô hình), xác minh chứng chỉ mặc định         | `tsx infra/checks/outbound.ts https://<blog>/wp-json/ https://api.anthropic.com` chạy như Job một lần trên `levyrail-worker` (hoặc `LEVYRAIL_CHECK_OUTBOUND_URLS`): HEAD tới từng địa chỉ, đạt khi bắt tay TLS xác minh được bằng kho tin cậy mặc định (HTTP 401/404 vẫn đạt); từ chối chạy nếu có `NODE_EXTRA_CA_CERTS` hoặc `NODE_TLS_REJECT_UNAUTHORIZED=0`. Khởi động của API/worker từ chối `NODE_EXTRA_CA_CERTS` ngoài development, nhưng **chưa** từ chối `NODE_TLS_REJECT_UNAUTHORIZED=0` (issue #307): đừng đặt biến đó                                                                                                                                                                                   |
| 5   | Log không chứa nội dung khách                                                          | chạy một demo với chuỗi canary dài (≥ 8 ký tự, ngẫu nhiên) trong tiêu đề và nội dung bài, xuất log của api, worker và job (Dashboard → Logs, hoặc log stream) ra một file, rồi `infra/checks/log-scan.sh <file> <canary>`: phải thoát 0. Nó cũng tìm chuỗi giống secret (URL database có mật khẩu, khoá riêng, khoá Anthropic, bearer token, verifier SCRAM, application password) và chỉ in **số dòng**, không in dòng                                                                                                                                                                                                                                                                                            |
| W   | Rewrite của web và số proxy                                                            | POST `/v1/…` qua `levyrail-web` và trực tiếp: cùng trạng thái, `Set-Cookie` xuyên qua; đếm số phần tử `X-Forwarded-For` API nhận; đặt `LEVYRAIL_TRUSTED_PROXY_HOPS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## 6. Cảnh báo

Render gửi email khi: deploy hỏng, **một lần chạy cron thất bại**, dịch vụ không khoẻ. `levyrail-probe` (5 phút một lần) gọi `GET /health` và `/ready` của API từ ngoài và thất bại (→ email) khi: API không trả 200, `/ready` chậm hơn 2 s, worker không có heartbeat trong 60 s. Dòng email/log nêu **mã quy tắc** (`api_ready`, `worker_heartbeat_stale`, …), không có dữ liệu khách.

Chưa có (đã có issue, quy tắc nằm sẵn trong `infra/alerts/rules.json` ở trạng thái tắt): tỉ lệ 5xx (#302, C2), hàng đợi verifier, kết quả `UNKNOWN` quá một giờ, ngân sách vượt 80% (#274, C1). Cho tới lúc đó chi phí được chặn bởi hạn mức chi tiêu đặt ở console Anthropic (§0).

Mỗi lần chạy hỏng gửi một email; trong một sự cố dài sẽ có nhiều email (mỗi 5 phút).

## 7. Backup và khôi phục

- Hằng đêm 02:17 UTC job `levyrail-backup` đẩy một bản **đã mã hoá** ra bucket, kiểm tên và kích thước, rồi giữ 14 bản ngày + 8 bản tuần (chỉ tên do job tạo). Render cũng tự sao lưu hằng ngày và PITR 3 ngày (lớp đầu).
- **Khoá riêng GPG chỉ ở máy anh/môi trường khôi phục**, không bao giờ vào Render hay repo. Mất khoá riêng = mất khả năng đọc bản sao ngoài.
- Khôi phục: tải `*.dump.gpg` và `*.sha256` về cùng thư mục; `infra/backup/restore.sh <file> <tên database mới>` (cần PostgreSQL 17 client, GPG và khoá riêng) rồi `verify-restore.sh`. Chi tiết `infra/RUNBOOK.md`.
- Lần chạy đầu của job trên staging là lần **thử rclone thật** (test dùng bản giả lập): xem log phải có `backup ok:` và bucket có hai tệp mới.

## 8. Cờ tính năng và hạn mức tuần đầu

Mọi cờ là biến môi trường đọc lúc khởi động: **sửa trong Dashboard → Environment, lưu → dịch vụ khởi động lại**; không cần deploy mã.

| Biến                                                        | Giá trị tuần đầu | Mặc định ADR-005 | Ý nghĩa                                         |
| ----------------------------------------------------------- | ---------------- | ---------------- | ----------------------------------------------- |
| `LEVYRAIL_FREE_DAILY_ACTIONS` (api)                         | 20               | 100              | số action tối đa mỗi org Free mỗi ngày UTC      |
| `LEVYRAIL_FREE_MAX_KEYS` (api)                              | 3                | 10               | số API key còn hiệu lực tối đa mỗi org          |
| `LEVYRAIL_SIGNUPS_PER_IP_DAY` (api)                         | 3                | 5                | số tài khoản mới tối đa mỗi IP mỗi ngày         |
| `LEVYRAIL_DB_POOL_MAX`, `LEVYRAIL_REQUEST_TIMEOUT_MS` (api) | 10, 10000        | 10, 10000        | giới hạn pool kết nối và thời gian một request  |
| `LEVYRAIL_SEED_DEMO` (migrate)                              | true             | —                | có seed EuroVN + workspace demo hay không       |
| `LEVYRAIL_SIGNUPS_ENABLED` (api)                            | (chưa có)        | —                | đề xuất ở #302: tắt đăng ký mới mà không deploy |

Tăng hạn mức sau tuần đầu là sửa một dòng ở đây và ở `render.yaml` cho khớp.

### Chạy load test trên staging (C4, `tests/load`, 18–21/12)

Mục tiêu của C4 là 50 request/giây trong 10 phút, vượt hạn mức Free và giới hạn tốc độ (ADR-005 §2.5, §2.10). Cách làm (phương án (a) của C4: nâng giới hạn **chỉ ở staging**, trong lúc chạy, rồi đặt lại):

1. Chỉ làm trên môi trường staging, **trước khi có khách thật**. Ghi vào bằng chứng release giá trị cũ của từng biến dưới đây (lấy từ `render.yaml` hoặc từ Dashboard).
2. Dashboard → `levyrail-api` → Environment: đặt `LEVYRAIL_FREE_DAILY_ACTIONS` đủ lớn cho cả lượt chạy (ví dụ 100000), và nếu cần `LEVYRAIL_RL_IP_PER_MIN`, `LEVYRAIL_RL_KEY_PER_MIN` (mặc định 120 và 60 mỗi phút; 50 request/giây từ một IP và một key là 3000 mỗi phút). Lưu → API khởi động lại.
3. Chạy load test. Sau đó **đặt lại đúng giá trị cũ** (hoặc xoá biến đã thêm; với biến đã có trong `render.yaml`, Dashboard → Blueprint → Manual Sync đưa nó về giá trị của file), lưu, chờ API khởi động lại.
4. Chạy kịch bản ngắn của C4 kiểm `429 quota_exceeded` và `429` của giới hạn tốc độ ở **giá trị thật** (bước này chứng minh đã đặt lại).
5. Không bao giờ để giá trị nâng lên lúc mở onboarding; hạn mức tuần đầu (bảng trên) là giá trị của beta.

## 9. Việc chưa làm hoặc chưa kiểm được ở phiên viết (để người sau khỏi hiểu nhầm)

- Image chưa được **build thật** (phiên viết không có Docker daemon); C6 build trong stack e2e (#176). Lần build đầu trên Render là lần kiểm thật: nếu hỏng, log build nói rõ bước nào.
- Lệnh build của `levyrail-web` (`corepack enable && pnpm install … && pnpm --filter @levyrail/web build`) chưa chạy trên Render: kiểm ở lần build đầu.
- Phiên bản Node của build tĩnh: nếu Render dùng Node khác 24, đặt biến `NODE_VERSION=24` cho `levyrail-web`.
- Tag ảnh `node:24-bookworm-slim` chưa ghim digest: ghim khi deploy staging (đọc digest ở Docker Hub, sửa `ARG NODE_IMAGE`).
- `levyrail-landing` chỉ là trang giữ chỗ; nội dung và tên miền đến sau.
