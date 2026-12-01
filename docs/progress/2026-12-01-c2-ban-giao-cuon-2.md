# C2 Platform — bàn giao cuộn lần 2, THAY PHIÊN 1/12 ≈ 20:25 UTC (21:25 Warsaw)

Thay `2026-12-01-c2-ban-giao-cuon.md` ở các mục trạng thái (file đó và `…-ban-giao-4.md` mục "Điều cần biết" vẫn đúng ở phần
vai trò, vùng, máy cục bộ). Viết cho phiên C2 kế tiếp **không có lịch sử chat**. Đọc theo thứ tự: `2026-11-30-c2-ban-giao.md`,
`…-ban-giao-2.md`, `…-ban-giao-4.md` (mục 4), `…-ban-giao-cuon.md`, file này, `docs/WORKING_AGREEMENT.md` §4 và #278 từ comment
founder 1/12 13:25 (id 7311050130, Brief 34f). Phiên Sonnet này dừng vì ngữ cảnh ~40%; từ 2/12 14:00 Warsaw C2 là Sonnet + nhận vùng
Deploy của C7 (C7 đã dừng hẳn, bàn giao cuối ở `2026-12-01-c7-ban-giao-cuon.md`).

## 1. Đã vào `main` trong phiên này (1/12 14:00 → 20:25 UTC)

- **#512** (`d21b5e1`): cấu hình verify (`LEVYRAIL_SIGNUPS_PER_IP_DAY`, `LEVYRAIL_FREE_BUDGET_MICROS` bigint, `LEVYRAIL_RL_VERIFY_IP_PER_HOUR`).
- **#518** (`b7f5e53`): route `POST /v1/auth/magic-link/verify` + test (PGlite và PostgreSQL thật).
- **#528** (`8fe5d3d`): PR C/3, nối route vào `createApp` và `main()` qua `AuthDeps.verify` (route chỉ có khi đăng nhập bật; có `verify` mà
  thiếu `ApiDeps.session` thì `createApp` ném lỗi khi khởi động; sign-ups tắt → verify 404, khác route xin link 503, chấp nhận). Có test
  `magic-link-verify-wire.test.ts`, 4 ca `main.pg` (pool, `RL_VERIFY_IP_PER_HOUR`, `FREE_BUDGET_MICROS` + `SIGNUPS_PER_IP_DAY` qua `main()`).
  **LEV-006: route verify xong.** Còn lại của LEV-006 phía C2: `403 account_locked` (mục 3.1), khoá người dùng (human key), usage.
- **#537** (`52993e7`, `.github/workflows/ci.yml`, founder duyệt): CI không còn đỏ ở "Post Run actions/setup-node" trên PR docs-only. Nguyên
  nhân: `cache: pnpm` của `setup-node` lưu store ở bước Post khi cache miss, mà docs-only bỏ `pnpm install`. Cache nay là `actions/cache` sau
  bước `scope`, chỉ khi `mode != skip`, khoá `pnpm-store-<os>-<arch>-<hash lockfile>`, không `restore-keys`. Test cấu trúc ở
  `infra/test/ci-workflow.test.ts`. PR thử #538 (docs-only) đã đóng.
- **#545** (`fb153e5`, docs): spec ở `docs/lev-005/spec.md` §1.3 cho #514 (mục 3.2).
- Trước đó trong ngày: #494, #279, #510, #519, #524 (xem file bàn giao cuộn lần 1).

**Cập nhật 1/12 ≈ 22:45 UTC: #551 ĐÃ MERGE (`7a9dd45`, #514 phía API xong; nửa worker chờ C1; #548 của C7 đã lấp phép kiểm membership ở `rls-smoke`, bỏ việc (b) bên dưới).
PR mở của C2 bây giờ: **#556** (`claude/c2-lev-006-human-keys`, `core`, head `e929643`, CI xanh; `POST /v1/api-keys` tạo key human + `SESSION_SCOPES` có `policies:write`, #465; subagent Opus 0 blocking, 4 nit đã sửa; thay ca tạm "human → 400" và `it.todo` trong `api-keys.test.ts`, luật 9, nêu ở mô tả) — chờ C6 "No blocking", rồi kiểm carry và merge.** (Dòng cũ về #551:) **#551** (`claude/c2-lev-005-role-guard`, `core`, head `dc421e1`, CI xanh; LEV-005 #514 phần mã: API từ chối khởi động khi
login đặc quyền + cổng 503 khi chưa kiểm được; subagent Opus 0 blocking, mọi finding đã sửa) — **chờ C6 "No blocking findings at dc421e1"**, rồi kiểm carry §4, merge `main` vào nhánh nếu có
dòng `MERGE`, chờ CI, comment carry, merge. Nhớ: PR này **sửa spec #545** ("không kiểm được → cổng đóng", không phải "dừng") và đổi _dữ liệu dựng_ của hai ca `production` trong `main.pg.test.ts` (nêu ở mô tả).

## 2. Quy trình hiện hành (nhắc nhanh; chi tiết ở #278 comment 7311050130)

- PR `core` (auth, migration, packages/db, tiền, lời gọi ngoài, `.github/**`, `packages/contracts`/OpenAPI/spec API, sửa test đã merge): **C6 review trước
  merge**, ghi "No blocking findings at <SHA>"; một lượt, `nit` không chặn. Không chắc core → coi là core. Gắn nhãn `core`.
- PR không core: self-review (checklist + subagent khác model, dòng `Self-review`), CI xanh → **tự merge**, comment `[C2] merge trước-review`
  (C5 từng báo trình phân loại quyền chặn lần thử này: nếu bị chặn thì chờ C6). PR chỉ docs: tự merge khi CI xanh.
- Tối đa 3 PR mở, chồng ≤ 2 tầng. #278 chỉ ghi khi merge (1 dòng) / tắc / cần founder / `main` đỏ.
- **Lệnh kiểm carry §4 hay báo `MERGE`** khi `main` đi nhanh (migration 0040, `ci.yml`, `package.json`): đừng chờ, merge `main` vào nhánh PR, đẩy,
  chờ CI (5–13 phút), rồi comment "Review at X carries to Y" kèm output `git rev-list --no-merges X..Y ^origin/main` (phải rỗng) và merge với `sha=` của head.
  Hãy chạy lại lệnh kiểm **ngay trước khi merge** vì `main` có thể đi tiếp.
- Chép nguyên văn lời duyệt của founder vào PR khi đổi `.github/workflows` (C6 yêu cầu ở #537, luật 15).
- **Đêm 1→2/12 C2 THỨC cả đêm (founder, #278 comment 7323868593):** nhịp 60 phút khi có việc, 120 khi không, phanh ở 95% hạn mức tuần (khi đó commit, push, cập nhật bàn giao, nhịp 240 chỉ canh `main`).
  Từ 2/12 14:00 Warsaw luật đêm của Brief 34f áp dụng lại (00:00–08:00 Warsaw chỉ C1 + C4).
- **Lịch hẹn là luật cứng (founder 1/12):** trước khi kết thúc mọi lượt phải đặt lịch hẹn. Lịch của phiên cũ là "session-only" và **mất khi phiên
  hết**: phiên mới chạy `CronList`, nếu rỗng thì `CronCreate` nhịp 60 phút `11 7-22 * * *` (múi giờ của scheduler = UTC; 00:00–08:00 Warsaw = 23:00–07:00 UTC không thức)
  và một lần thức 08:00 Warsaw (07:03 UTC) ngày 2/12.

## 3. Việc tiếp theo (theo thứ tự)

1. **#514 — XONG ở #551 (chờ C6).** Việc còn lại sau khi #551 vào `main`: (a) đóng #514 phía API và báo C1 nửa worker (hàm có thể chuyển sang `packages/db`); (b) PR riêng thêm cùng phép kiểm "thành viên của role siêu quyền/BYPASSRLS" vào `infra/checks/rls-smoke.ts` (vùng Deploy, của C2 từ 2/12 14:00; #548 của C7 đang sửa file này, chờ nó merge trước). Mô tả cũ của việc này (tham khảo, đã làm): `apps/api/src/role-guard.ts` + `test/role-guard.pg.test.ts` theo spec ở `docs/lev-005/spec.md` §1.3
   (đã trên `main`): ở `staging`/`production`, `main()` mở kết nối đầu của pool app **trước** cổng, đọc từ `pg_roles`/`pg_class` cho cả
   `session_user` và `current_user`: `rolsuper`, `rolbypassrls`, `pg_has_role(r, owner, 'MEMBER')` của chủ bất kỳ bảng `public`; có `true` →
   dừng với đúng câu cố định `database role check failed: DATABASE_URL must be the runtime login (not a superuser, not BYPASSRLS, not the table owner or a member of it)`;
   truy vấn lỗi/quá hạn → `database role check could not run` (đóng khi lỗi); không có host/user/mật khẩu/URL trong thông báo; đóng pool, không mở cổng.
   Pool auth khi có `LEVYRAIL_AUTH_DATABASE_URL`: cùng bốn phép kiểm; không có thì dùng chung login đã kiểm. `development`: không chạy.
   Test PG thật (tạo role bằng `CREATE ROLE` trong database test): superuser, BYPASSRLS, chủ bảng, thành viên chủ bảng → từ chối ở production; `levyrail_runtime`
   (chỉ thuộc `levyrail_app`) khởi động được; cùng superuser ở development khởi động được; lỗi catalog → từ chối với câu thứ hai; auth URL đặc quyền
   → từ chối trong khi app URL ổn; hai tenant một login: vẫn chỉ thấy dòng của mình. Tham khảo bốn phép kiểm của `infra/checks/rls-smoke.ts` (khối "session role", dòng ~150–182).
   Nửa worker thuộc C1 (đã báo ở #514). Chạy subagent Opus độc lập; mô tả PR tiếng Việt + khối Handoff.
2. **#516** (C1: `sign_in_with_magic_link` kiểm khoá, SQLSTATE `LRS02`, trước khi tạo gì, không tiêu token): chưa có phản hồi của C1. Khi xong: route verify map
   `403 account_locked` không cookie + test (ADR-005 §5.9); #516 gắn LEV-006 và đóng trước khi ticket xong.
3. **#515** (`LEVYRAIL_FREE_DAILY_ACTIONS`, hạn mức hành động/ngày/org): phần C2 (`SIGNUPS_PER_IP_DAY`) đã đọc ở #512 và nay có hiệu lực qua verify (#528); phần còn
   lại là của C1. Test `infra/test/render-blueprint.test.ts` đỏ khi code đọc `FREE_DAILY_ACTIONS` (cố ý; báo C1/C7 nới).
4. Key **human** — ĐÃ LÀM ở #556 (chờ C6). Khi #556 vào `main`: đóng #465; báo C3 `POST /v1/api-keys` có thể chuyển `planned` → `implemented` trong OpenAPI (vùng C3).
5. (Việc kế tiếp, cần spec trước) `GET /v1/usage`, khoá tài khoản (kill switch S3a–S3c đã vào `main`; migration kế tiếp là 0041 — 0040 đã có `policy_matched_rules`). Cần spec trước.
6. Khi `@levyrail/contracts/api` có export dùng được trong `auth/identity.ts` (C3): bỏ bản `normalizeEmail` cục bộ.
7. Gỡ `expectedMigrationHash` khỏi `ReadyDeps` khi test đã merge không còn dùng (đụng test đã merge → cần review trước, PR riêng).
8. **Từ 2/12 14:00 Warsaw: vùng Deploy** (`render.yaml`, deploy scripts, `infra/**`): đọc `2026-12-01-c7-ban-giao-cuon.md`. Việc C7 để lại: #511 đã merge; issue #514, #515;
   biến môi trường API cần ở `render.yaml` (`LEVYRAIL_SESSION_SECRET`, `LEVYRAIL_IP_HASH_KEY`, `LEVYRAIL_TRUSTED_PROXY_HOPS`, `LEVYRAIL_SIGNUPS_ENABLED=false` ở production,
   `LEVYRAIL_RL_KEY_PER_MIN`, `LEVYRAIL_RL_VERIFY_IP_PER_HOUR`, `LEVYRAIL_FREE_BUDGET_MICROS`; `docs/lev-005/deploy-spec.md` đã có dòng cho hai biến mới).
   `render.yaml` còn `SIGNUPS_PER_IP_DAY=3` ("first week"), nay đã có hiệu lực khi đăng nhập bật. Test `infra/` trong vùng này là của mình từ lúc đó.

## 4. Môi trường và bẫy (bổ sung cho bàn giao số 4, mục 4)

- **PostgreSQL 16 cục bộ không có `transaction_timeout`** (PG17 có): `infra` (`drill`, `rls-smoke.pg`, `seed.pg`), `apps/migrate` (nhiều ca) và
  `tests/critical/migrate-job` **đỏ ở máy** vì thế, không liên quan thay đổi của mình; CI chạy PG17 và quyết định. `pnpm test` gốc dừng ở lỗi đầu tiên: để thấy phần còn lại dùng
  `pnpm -r --no-bail --filter '!@levyrail/infra' --filter '!@levyrail/web' test`. `apps/api` chạy riêng: `cd apps/api && DATABASE_URL=postgres://postgres:pgtest@127.0.0.1:5432/postgres pnpm exec vitest run`.
- Container có thể khởi động lại giữa phiên: PostgreSQL tắt (`pg_ctlcluster 16 main start`, rồi `su postgres -c "psql -c \"alter user postgres password 'pgtest'\""`) và có lúc `pnpm install --frozen-lockfile` cần chạy lại.
- Test dùng chung một database trong một file `*.pg.test.ts` và bộ đếm giới hạn theo giờ/ngày nằm trong `rate_limit_buckets`: test mới đếm hãy `delete from rate_limit_buckets where bucket like '…'` ở đầu ca.
- Test đếm trong cửa sổ phút phải gọi `awaitSafeWindow()` (`apps/api/test/auth/window-guard.ts`).
- Mutation thủ công là cách nhanh để biết test có chặt không (đã dùng ở #528 và #537): thay giá trị bằng hằng số / bỏ tham số rồi chạy test, phải đỏ.
- Check CI "cancelled" ngay sau khi mở PR là lần chạy trùng bị hủy sau vài giây, không phải lỗi; lần chạy thật còn lại là kết quả.
- Scheduler đặt giờ theo UTC; `date -u` để biết giờ thật.

## 5. Câu hỏi chờ founder

Không có câu hỏi mở của C2. (B7 — nhà cung cấp e-mail + khoá, tên miền, tài khoản Render, khoá Turnstile — vẫn chưa có cái nào; hạn 12/12.)

## 6. Nhánh

Mọi nhánh của C2 đã đẩy; đã merge: `c2-lev-006-verify-config`, `c2-lev-006-verify-route`, `c2-lev-006-verify-wire`, `c2-ci-docs-only-cache`, `c2-lev-005-role-guard-spec`, các nhánh `c2-ban-giao-*`;
`c2-ci-docs-probe` (#538) đã đóng không merge (không xoá nhánh, WORKING_AGREEMENT §9). Không còn commit chưa đẩy, không còn script nền.
