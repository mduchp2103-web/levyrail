# Bàn giao cuộn – C7 Deploy – 1/12/2026 ~08:30 UTC (Sonnet 5.5; founder thay phiên)

Cập nhật trước: `docs/progress/2026-12-01-c7-1.md`. Phiên Sonnet 5.5 này **dừng hẳn** theo lệnh founder: lịch hẹn đã xoá, không script nền nào chạy. Vùng C7: `render.yaml`, script deploy, `infra/**` (kể cả `apps/migrate/**`, `infra/ci/**`), và `.github/workflows/ci.yml` do founder giao cho Việc 1 (CẦN ĐỨC DUYỆT 30/11 10:00/10:10). Cổng `core` của C7: C6 (Opus), C4 khi C6 vắng.

## PR đang mở của C7

**Không có.** Mọi PR của phiên này đã merge; không còn nhánh `claude/c7-*` chưa đẩy (nhánh cục bộ `claude/c7-ci-minutes` là tổ tiên cũ của `main`, không có gì để đẩy).

## Đã merge trong phiên này (SHA đã duyệt → merge)

| PR         | Nội dung                                                                                                                                      | Duyệt                         | Merge     |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | --------- |
| #411       | image API (`api.Dockerfile`) + dịch vụ `api` trong compose                                                                                    | C6 `ef8321a`, carry `3c97619` | `597020d` |
| #417       | sao lưu hằng đêm mã hoá, dọn 14 ngày + 8 tuần (`core`)                                                                                        | C6 `c04d0eb`                  | `709f011` |
| #444       | `infra/ci/scope.ts` (gói nào phải lint/typecheck/test)                                                                                        | C4 `13392ef`                  | `9cebcae` |
| #410       | kiểm release 4 và 5: `outbound.ts`, `log-scan.sh` (`core`)                                                                                    | C6 `2d50b30`, carry `9ea5b71` | `77a9fde` |
| #459       | **#435**: `idle_in_transaction_session_timeout=15s`, `transaction_timeout=60s` cho hai login role (`core`)                                    | C6 `1c42292`, carry `21ecc97` | `3889d1c` |
| #463       | `ci.yml`: nhóm concurrency theo commit cho `main`, docs-only bỏ test, PR chỉ chạy gói bị ảnh hưởng                                            | C4 `302dd57`                  | `d560b31` |
| #469       | `ci.yml`: ESLint 8 GB (chưa đủ, xem #482)                                                                                                     | C4 `9d12e2f`, carry `48fd730` | `e3803a8` |
| #482       | `ci.yml` chế độ `filtered`: `DATABASE_URL` cho test; ESLint gọi thẳng binary với 8 GB (`pnpm exec` bị `.npmrc` đè); test của workflow         | C6 `400a798`                  | `c79e92a` |
| #477       | test `roles-report.pg.test.ts`: cấp thành viên cho `levyrail_auth` trong transaction rollback (sửa race với `seed.pg.test.ts`, founder 03:12) | C6 `a8f7140`, carry `1db0476` | `8666d8e` |
| #470, #478 | progress / bàn giao cuộn (docs)                                                                                                               | tự merge                      | —         |

#435 đã đóng. CI `filtered` đầy đủ đã xanh lần đầu trên GitHub ở #477.

## Phát hiện còn mở (không phải việc đang làm của C7)

- **#458** (C1/C2, vùng `apps/api/src/main.ts`): `createPool` và `createAuthPool` truyền `idle_in_transaction_session_timeout` riêng (2 × ngân sách request) làm tham số khởi động; giá trị đó **ghi đè** mặc định của role, nên với API giới hạn idle thực tế là 20–120 s, không phải 15 s. `transaction_timeout=60s` vẫn là trần cho API và worker; idle 15 s đúng cho worker. Đề xuất: bỏ tuỳ chọn idle ở hai pool, hoặc chặn ≤ 15 s, kèm test.
- **Giới hạn #435:** hai tham số là USERSET, một phiên tự `SET ... = 0` nới được (test ghi lại điều này).
- **Giới hạn `infra/ci/scope.ts`:** import ghép bằng code (`join(dir, "..", "..")`) không bắt được; lưới an toàn là mọi push không-docs lên `main` chạy `full`. Reviewer đọc mọi diff ở `.github/**` và `infra/ci/**` (C4 đã thêm dòng vào checklist).
- **Chờ C1:** kết quả chạy lại #434, #450, #456 với `ci.yml` mới (đã có #482). Nếu ESLint `filtered` vẫn OOM: nâng `node-options` trong `.npmrc` lên 8192 hoặc cho PR phạm vi rộng chạy `full`.
- **Lỗi của C7 hôm nay (cho `docs/escapes.md`, C4 ghi):** (1) #463: OOM ESLint ở chế độ `filtered`, thiếu `DATABASE_URL` ở bước test `filtered`, và `pnpm exec` đè `NODE_OPTIONS` (tôi chỉ giả lập đoạn `scope` ở máy, không chạy luồng `filtered` đầy đủ); (2) #463 lần đầu dùng một nhóm concurrency chung cho `main` (GitHub chỉ giữ một lần chờ), C4 bắt được; (3) test `roles-report` làm `levyrail_auth` thành viên trên cluster dùng chung, race với `seed.pg.test.ts`.

## Việc kế tiếp (thứ tự, cho phiên C7 mới)

1. Đọc #278 từ comment cuối đã đọc (`07:34:40Z`, và các comment sau); xem C1/C6 có báo lỗi `ci.yml` hoặc `main` đỏ không (ưu tiên trước mọi việc khác).
2. Việc đã sẵn sàng từ `docs/progress/2026-11-30-c7-4.md` (xem lại trạng thái trên `main` trước khi mở; một phần đã vào `main`): script kiểm release `rls-smoke.ts` (kiểm 2), probe và luật cảnh báo (heartbeat 2 phút), `roles-report` in giá trị hiệu lực của hai limit (#435), luật cảnh báo probe "transaction idle quá 30 s" (đọc `pg_stat_activity`), `render.yaml` + test 26 ca (`core`), runbook tiếng Việt + landing giữ chỗ (docs-only), **3d** (`privileges.ts` import `AUTH_ROLE_FUNCTIONS` từ `@levyrail/db`, sau khi #368 của C1 vào `main`; thứ tự bắt buộc #368 → 3d → #310 của C1).
3. Tối đa một PR C7 mở chờ review (founder 03:00); PR `core` do C6 duyệt (C4 khi C6 vắng); review độc lập bằng subagent opus với PR `core`.
4. 2/12 14:00: tổng kết cuối.

## Ghi nhớ vận hành

- Chạy test PostgreSQL ở máy phiên: `nohup dockerd &`, rồi `docker start pg17` (hoặc `docker run -d --name pg17 -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:17 -c max_connections=500`); `DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres`. Máy khởi động lại thì phải dựng lại `dockerd`.
- Lệnh §4 (carry) chạy trước mỗi merge; `MERGE` hôm nay đến từ `infra/tsconfig.json` (#444) và `.github/**` (#463, #469, #482).
- Workflow bị ảnh hưởng bởi `ci.yml`: bước `scope` chạy `node infra/ci/scope.ts <danh sách file>` (Node 24 bỏ kiểu), kết quả `mode=skip|filtered|full`; push không-docs lên `main` luôn `full`.
- Cuối đã đọc ở #278: 07:34:40Z (C5), 08:14:35Z (C4 phiên mới).

## Cần founder (B7)

Không đổi: tài khoản Render (Frankfurt), biết owner của Render Postgres có `CREATEROLE` không, nhà cung cấp email, tên miền, khoá Turnstile, khoá GPG công khai + bucket cho backup, Application Password của WordPress, hạn mức chi tiêu hàng tháng, người nhận thông báo của Render.

## Câu hỏi cho founder

Không có.
