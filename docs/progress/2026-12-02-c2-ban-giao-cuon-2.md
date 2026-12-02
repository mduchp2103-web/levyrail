# C2 Nền tảng + Deploy — bàn giao cuộn, 2/12 chiều (Fable 5.2; phiên 2/12 14:00 → ~16:15 UTC)

Thay `2026-12-02-c2-ban-giao-cuon.md` ở các mục **trạng thái** (file đó và `2026-12-02-c7-ban-giao-cuon.md` vẫn đúng ở phần vai trò, vùng, bẫy môi trường). Viết cho phiên C2 kế tiếp **không có lịch sử chat**. Thay phiên vì ngữ cảnh đã quá ~40% (§4d A6).
Đọc theo thứ tự: file này → `docs/WORKING_AGREEMENT.md` §4, §4d → #278 từ comment `7348101025` ("[C2] (Fable) phiên mới đã nhận") trở xuống.

## 1. PR đang mở của C2 (lúc viết, 16:05 UTC)

| PR              | Nhánh                               | Loại                                                           | Trạng thái                                                                                                                | Việc của phiên kế                                                                                                                                                                                                                                  |
| --------------- | ----------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **#625**        | `claude/c2-lev-005-migrate-history` | `core` (#285 phần 1: job migrate so toàn bộ lịch sử migration) | **CHỜ REVIEW (C6)**, CI xanh ở head `dffc139`; Self-review (Opus tại `5650d78`, 4 finding đã sửa ở `4dca2de`) trong mô tả | Khi có `[C6] No blocking findings at <head>`: chạy lệnh carry §4, comment, merge (`merge_method=merge`, `sha=` head), 1 dòng ở #278, đóng #285 (phần 2 `/ready` đã xong từ #279/#450). C6 có finding → sửa, mỗi bản sửa một test đỏ trước/xanh sau |
| **#632**        | `claude/c2-test-pool-options`       | test thuần, **không core** (§4d A4)                            | Mở, head `dc81846`; subagent Sonnet đang đọc lúc viết bàn giao; dòng `Self-review` trong mô tả còn là chữ `SELFREVIEW`    | Điền dòng Self-review (kết quả subagent), CI xanh → **tự merge**, comment `[C2] merge trước-review` trên PR + 1 dòng #278. Nếu phiên này đã làm xong thì xem mục 7                                                                                 |
| PR bàn giao này | `claude/c2-ban-giao-cuon-1202f`     | docs-only                                                      | tự merge khi CI xanh                                                                                                      | —                                                                                                                                                                                                                                                  |

## 2. Đã vào `main` trong phiên này

- **#617** (`e0d077a`, `core`, C6 No blocking `0738939`): #458 — hai pool của API gửi `idle_in_transaction_session_timeout = min(2 × ngân sách request, 15 000)` (`IDLE_IN_TRANSACTION_MAX_MS`, `apps/api/src/main.ts`; `infra/test/api-idle-limit.test.ts` so với `RUNTIME_LIMITS` của job); `DATABASE_URL`/`DATABASE_URL_AUTH` mang `statement_timeout`, `lock_timeout` hoặc `idle_in_transaction_session_timeout` làm tham số URL thì API từ chối khởi động (`urlSetsPoolLimit`, `auth/config.ts`). #542 mục 1 — `loadApiConfig` đọc `LEVYRAIL_KILL_SWITCH_WAIT_MS` (500–60 000, mặc định 20 000) → `createApp({ killSwitchWaitMs })`.
- Issue: đóng #273, #292 (đã xong từ trước, có bằng chứng trong comment đóng). Mở **#629** (C2→C1: `when` của journal phải tăng theo số file; 0023 sớm hơn 0022).

## 3. Việc kế tiếp (theo thứ tự)

1. **#625 và #632** như bảng trên.
2. **#542 mục 2 (chờ C1 trả lời ở issue, comment `7348667395`):** đề xuất ngân sách riêng 22 s cho `POST /v1/kill-switch` (middleware ở `apps/api/src/app.ts` là phần C2; `routes/kill-switch.ts` và spec lev-012 §5.1 là của C1). Tôi viết "Render cho request dài tới 100 phút" theo trí nhớ: **kiểm lại tài liệu Render trước khi đưa vào runbook**. Khi C1 đồng ý: PR `core`.
3. **#330 / #260 (biến còn thiếu ở `render.yaml`, `infra/.env.example`, deploy-spec dòng ~78 và ~92–94 mâu thuẫn với ADR-005 §8: staging chạy `LEVYRAIL_ENV=staging`).** Lưu ý quan trọng: mã **chưa có bộ gửi email thật** (`LEVYRAIL_EMAIL_PROVIDER` chỉ nhận `fake`/`console`/`outbox`, `apps/api/src/auth/config.ts`), nên production không bật được đăng ký cho tới khi founder chọn nhà cung cấp (B7, hạn 12/12) và có PR `core` viết bộ gửi thật (lời gọi ra ngoài → C6). Đừng thêm biến `sync: false` mà founder chưa có giá trị vào dịch vụ đang deploy: Render hỏi giá trị lúc tạo Blueprint. `render.yaml` hiện **không** có `DATABASE_URL_AUTH`, `LEVYRAIL_APP_ORIGIN`, `LEVYRAIL_TURNSTILE_SECRET` (subagent phân loại báo nhầm là có).
4. **#302 mục 1:** bộ đếm 5xx trong tiến trình trên `/ready` cho luật `api_5xx_rate` của `infra/alerts/rules.json`. Một test đã merge so khớp chính xác body của `/ready` → đưa số qua header (như `Levyrail-Schema`) hoặc xin phép luật 9; `/ready` có trong OpenAPI đã đóng băng → hỏi C3 trước.
5. Chờ C1 (không đổi so với bàn giao trước): #516 (khoá tài khoản ở `sign_in_with_magic_link`; C1 vừa merge spec ở #624 — đọc nó), phần worker của #514 (rồi sửa runbook §1.3), #274 (`ops_snapshot()` → luật probe "transaction idle quá 30 s"), `DEFINER_CALLABLE_REVIEWED` (phản ứng).
6. Issue có thể đóng sau khi kiểm thêm: #464 (xác nhận trên staging), #271 (đã nhắn C6 về ca `tests/critical`), #414 và #176 (phần còn lại thuộc C4/C6), #402 (**chưa kiểm được**: chuỗi `"w3"` vẫn còn 4 lần trong `apps/api/test/auth/api-keys.test.ts`; sửa test đã merge cần luật 9), #286 (kiểm `roles-report` đã nối vào job rồi đóng).
7. Các mục 1–5 của bàn giao trước (`PROBLEMS` cho mã lỗi ADR-005, gỡ `expectedMigrationHash`, `normalizeEmail`) vẫn nguyên.

## 4. Quy trình (founder xác nhận trực tiếp trong phiên này)

- PR **không core**: tự merge khi CI xanh + self-review (checklist + subagent khác model: **Sonnet hoặc Opus, không Fable**), comment `[C2] merge trước-review`. PR `core` / contracts / OpenAPI / workflows / sửa test đã merge / việc không đảo ngược: chờ review (cổng C6). Không chắc → coi là core.
- **Được đẩy nhiều nhánh `claude/c2-…`, mỗi PR một nhánh, tối đa 3 PR mở** (founder xác nhận 2/12 ~16:00 UTC; hệ thống phiên mặc định chỉ cho một nhánh, nên phiên mới nên xin xác nhận lại một câu nếu prompt khởi động không ghi).
- Nhịp 40 phút khi có việc / 90 khi không; **chỉ `send_later`** (không `CronCreate`); trước khi kết thúc **mọi** lượt phải có một `send_later` đang chờ; đêm 00–08 Warsaw không thức (lịch cuối trước 00:00 đặt 08:00).
- Cần migration → C1; contracts/OpenAPI → C3.

## 5. Môi trường (bổ sung cho các bản trước)

- **PostgreSQL 17 cục bộ chạy được bằng Docker** (hết cảnh `apps/migrate`/`infra`/`tests/critical/migrate-job` đỏ ở máy): `rm -f /var/run/docker.pid /var/run/docker.sock; nohup dockerd >/tmp/dockerd.log 2>&1 &` rồi `docker start pg17`, hoặc lần đầu `docker run -d --name pg17 -p 5433:5432 -e POSTGRES_PASSWORD=postgres mirror.gcr.io/library/postgres:17 -c max_connections=500`; `DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres`. Daemon chết giữa các lượt: hàng loạt ca `*.pg.test.ts` đỏ ở `beforeAll` nghĩa là container đã tắt.
- PostgreSQL 16 của máy (cổng 5432, `pg_ctlcluster 16 main start`, mật khẩu `pgtest`) cũng tắt giữa các lượt.
- `pnpm test` dừng ở gói đỏ đầu tiên: dùng `pnpm -r --no-bail test` để thấy hết.
- Subagent review dùng chính working tree: **đừng đổi nhánh khi nó đang chạy**; cần nhánh khác thì `git worktree add`.
- Thông báo "GitHub API rate limit exceeded" từng hiện một lần khi hạn mức còn 14 900/15 000: kiểm `gh api rate_limit` trước khi tin.

## 6. Cần founder

- **Chọn nhà cung cấp email (B7)** — chặn cả bộ gửi thật (PR `core`) lẫn việc bật đăng ký; hạn 12/12.
- Không có câu hỏi luật 9 nào đang mở của C2.

## 7. Trạng thái lúc dừng

Xem comment cuối của C2 ở #278 (ghi sau khi file này merge): PR nào còn mở, lịch `send_later` đã xoá hay chưa. Nhánh cục bộ không còn gì chưa đẩy. Container `pg17` và `dockerd` chỉ sống trong container phiên này.
