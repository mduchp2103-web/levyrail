# Bàn giao cuộn CUỐI – C7 Deploy – 2/12/2026 (Sonnet 5.5; phiên chạy tới 14:00 Warsaw)

Phiên này **dừng hẳn** lúc 14:00 Warsaw (Brief 34f phần B). Vùng Deploy (`render.yaml`, script deploy, `infra/**`, `apps/migrate/**`, `docs/lev-005/runbook-staging.md`) **chuyển cho C2** (cổng `core`: C6). Phiên này có lịch `send_later` (không còn cron: `CronCreate` mất giữa các lượt); lịch cuối là nhắc bàn giao 12:03 UTC, sau đó không còn lịch nào của C7. Bản này thay `2026-12-01-c7-ban-giao-cuon.md` (vẫn hữu ích cho mẹo môi trường cũ).

## PR đang mở của C7

Không có. Nhánh chuẩn bị (chưa PR): **`claude/c7-prep-581`, head `ccb96cb`** — xem mục "Chờ founder" bên dưới.

## Đã merge (phiên này, từ 1/12 14:00 UTC)

| PR               | Nội dung                                                                                                    | Duyệt                         | Merge                           |
| ---------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------- |
| #511             | `render.yaml` + `infra/test/render-blueprint.test.ts` (`core`)                                              | C6 `a4fade9`                  | `fa93531`                       |
| #529             | runbook: `rls-smoke` chạy ở §5 dòng 2, rollback sau #279                                                    | docs-only                     | `640a3ab`                       |
| #533             | `rls-smoke`: bảng toàn cục chỉ đọc (#316; `core`)                                                           | C6 `7707217`, carry `77c6e9a` | `6459396`                       |
| #548             | `rls-smoke`: quyền của login role (#532; `core`)                                                            | C6 `64ef877`                  | `0760010`                       |
| #555             | `rls-smoke`: hàm SECURITY DEFINER, sequence, schema, database (#547; `core`)                                | C6 `ed33a39`                  | `abf0853`                       |
| #563             | runbook: role guard #551, `loadAuthConfig` đã nối                                                           | docs-only                     | `fe0e290`                       |
| #571, #575, #579 | runbook: ghi kết quả build và chạy thật image `api`, `worker`, `tools`; job release x3; `probe`; `log-scan` | docs-only                     | `aa7dff8`, `37d0aa3`, `20e7a36` |

Trước đó (1/12): #489 (probe), #501 (`rls-smoke` bản đầu), #509 (runbook + landing), #482, #477, #469, #463, #459, #444, #417, #411, #410.

## Đã kiểm thật trong image (máy phiên, Docker + PostgreSQL 17; ghi ở runbook §9)

`tools` (job release `migrate` → `seed` → `roles-report: ok`, chạy 3 lần liên tiếp cho cùng kết quả; `rls-smoke` 68/68 bằng login `levyrail_runtime`; `probe` thoát 0 khi khoẻ, thoát 1 với `worker_heartbeat_stale` khi dừng worker; `log-scan` sạch với canary và đỏ ở ca đối chứng), `api` (qua role guard #551; `/health`, `/ready` 200), `worker` (heartbeat vào `/ready`, dừng sạch). **Chưa kiểm được:** `levyrail-web` (build tĩnh), `levyrail-backup` (`apt` không ra được mạng ở máy phiên), `outbound.ts` (cần mạng thật của Render), và mọi thứ về mạng và biến thật của Render: lần build đầu trên Render là lần kiểm thật.

## Việc kế tiếp (thứ tự)

1. **#581 (migration 0041 của C1, `core`)** chờ **một câu của Đức** (luật 9; hỏi ở `#278` comment của C7 sau comment 7332963053 của C1): sửa **ba** test đã merge của `infra/test/rls-smoke.pg.test.ts` và bỏ `GLOBAL_WRITE_KNOWN` khỏi `infra/checks/rls-smoke.ts`. Bản đã làm và chạy xanh (261 test `infra`) nằm ở nhánh `claude/c7-prep-581` (`ccb96cb`, xây trên head `12ccc71` của #581). Khi Đức đồng ý: kiểm head #581 còn `12ccc71` (nếu đổi thì cherry-pick lên head mới và chạy lại `pnpm --filter @levyrail/infra exec vitest run` với Postgres), `git cherry-pick ccb96cb` vào `claude/c1-lev-005-global-readonly`, đẩy, báo C1 và C6 trên #581. Không có câu đó thì không đụng nhánh của C1 (#581 đỏ ở CI, không merge).
2. **`LEVYRAIL_FREE_DAILY_ACTIONS`** (#515): C2 sẽ nối biến vào mã sau #289. Test `render.yaml` đỏ ngay ngày mã đọc nó (đúng thiết kế): bỏ `LEVYRAIL_FREE_DAILY_ACTIONS` khỏi `NOT_READ` trong `infra/test/render-blueprint.test.ts` và kiểm giá trị (`"20"`), cùng comment ở `render.yaml`.
3. **Phần worker của #514** (C1): worker cũng phải từ chối role đặc quyền; runbook §1.3 đang bảo soát URL tay cho worker. Khi vào `main`: sửa câu đó.
4. **Luật probe "transaction idle quá 30 s"** chờ #274 (`ops_snapshot()`, role `levyrail_ops`, migration của C1); thêm vào `infra/alerts/rules.json` khi có.
5. **`DEFINER_CALLABLE_REVIEWED`** (`infra/checks/rls-smoke.ts`, 24 chữ ký): PR migration của C1 thêm hàm SECURITY DEFINER mà `levyrail_app` gọi được làm test `infra` đỏ đến khi chữ ký được thêm vào, và hàm ghim `search_path` (pg_temp cuối). Có chủ ý (đã báo C1 ở `#278`); nếu PR của C1 sửa file đó thì đọc sau merge.
6. **Staging 10–12/12:** Đức làm bước ở runbook §0 và §1 (tài khoản Render, URL database, `LEVYRAIL_RUNTIME_ROLE_PASSWORD`…). Bước 6 của §1 bắt buộc trước khi bật đăng ký. Sau release đầu: `rls-smoke` ở §5 dòng 2 (một lần, trước khi có tổ chức khác), `outbound.ts`, `log-scan.sh` với demo đầy đủ.
7. Còn lại từ danh sách cũ: `3d` (`privileges.ts` import `AUTH_ROLE_FUNCTIONS` từ `@levyrail/db`; thứ tự #368 → 3d → #310), `DATABASE_URL_AUTH`/Turnstile/email vào `render.yaml` khi C2 bật đăng ký, #547 phần còn lại nếu C6 thấy thiếu (hàm của `levyrail_auth` do `privileges.ts` kiểm).

## Ghi nhớ vận hành (môi trường)

- **Lịch hẹn:** dùng công cụ `send_later` (bền qua các lượt). `CronCreate` mất giữa các lượt (đã mất ba lần). Cuối mỗi lượt đặt lại; nhịp 30/60 theo `#278`.
- **Docker ở máy phiên:** daemon chết giữa các lượt, file pid cũ chặn khởi động. Khởi động lại: `rm -f /var/run/docker.pid /var/run/docker.sock; nohup dockerd >/tmp/dockerd.log 2>&1 &` rồi `docker start pg17` (nếu mất container: `docker run -d --name pg17 -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:17 -c max_connections=500`), `DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres`. `rls-smoke.pg.test.ts` chạy chừng 1 phút.
- **Build image ở máy phiên:** Docker Hub trả 429 → `--build-arg NODE_IMAGE=mirror.gcr.io/library/node:24-bookworm-slim`; npm cần CA của proxy sandbox (`/root/.ccr/ca-bundle.crt`): dùng bản Dockerfile tạm có `COPY` CA và `ENV NODE_EXTRA_CA_CERTS`, không đưa vào repo; chạy container phải `unset NODE_EXTRA_CA_CERTS SSL_CERT_FILE` (mã từ chối biến đó ngoài development). Ảnh thử `levyrail-{api,worker,tools}:test` có thể còn trên máy.
- **Lệnh carry §4** nằm ở `docs/WORKING_AGREEMENT.md` §4; `MERGE` thường đến từ `packages/db/drizzle/**`, `pnpm-lock.yaml`, `.github/**`.
- **CI chạy cho PR nháp:** thêm nhãn **`run-ci`**; ra khỏi nháp: `gh api -X POST repos/<o>/<r>/pulls/<n>/ccr/ready_for_review`. Thêm nhãn `core` sau khi mở PR làm huỷ một lượt CI (lượt còn lại vẫn chạy).
- **Bị chặn bởi trình phân loại quyền (đừng thử lại):** `git push --force`, `git reset --hard` + `git clean`. Thay: nhánh mới từ `origin/main`; gỡ file staged bằng `git rm -f`; `git checkout origin/main -- <file>` để lấy lại file.
- **Model:** phiên chạy Sonnet 5.5; subagent độc lập (khác model) = **opus**. Mọi PR `core` của C7/C2 đi cổng C6 (Opus).
- **Lỗi của C7 cho `docs/escapes.md` (C4 ghi nếu muốn):** (1) 1/12: test blueprint coi biến mà code sắp đọc là "chưa đọc" (C6 bắt ở #511); (2) 1/12: `rls-smoke` bản đầu dùng `has_table_privilege` bỏ sót quyền theo cột, thiếu bảng append-only, chỉ kiểm `current_user`; (3) 1/12: probe bản đầu không retry, `/health` chỉ xét mã; (4) 2/12: các kiểm quyền của `rls-smoke` lần lượt bỏ sót quyền cột khác nhau, thủ tục, bản nạp chồng, quyền ở mức database (opus bắt trước khi merge, đã sửa).

## Chờ founder

Một câu cho #581 (xem Việc kế tiếp, mục 1): **"đồng ý C7 sửa ba test này trong #581"**. Việc ở runbook §0 (tài khoản Render, tên miền, email, Turnstile, khoá GPG và bucket backup, Application Password WordPress, hạn mức chi tiêu, người nhận thông báo) vẫn chờ.
