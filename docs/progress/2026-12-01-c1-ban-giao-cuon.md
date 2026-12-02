# Bàn giao cuộn – C1 Lõi – 1/12/2026, ~23:15 UTC (00:15 Warsaw 2/12) — **phiên C1 (Sonnet) này dừng, founder thay phiên**

Viết cho phiên C1 kế tiếp, không có lịch sử chat; file này **ghi đè** bản 15:30. Công cụ và kinh nghiệm: `2026-11-30-c1-ban-giao-2.md` (mục 1, 5); quy trình: **WORKING_AGREEMENT §4d (Brief 34f)**. Cổng `core` của C1 là **C4** (Opus). Từ 2/12 14:00 Warsaw founder đổi C1 sang Fable.

Mọi nhánh của C1 **đã đẩy**; không còn script nền. Lịch hẹn: kiểm `list_triggers` rồi đặt `send_later` mới (xoá cái cũ nếu trùng).

## 1. Đã merge trong phiên này (1/12, 15:30 → 23:15 UTC)

#530 (A6 đề xuất ghi lại key), #460 (LEV-014 hai route đọc V1), #521 (`setKillSwitch`/`readKillSwitchStatus`), #536 (ADR-008 §2.2 sửa), #539 (migration **0040** `actions.policy_matched_rules`), #540 (propose ghi cột, receipt đọc, fallback dòng cũ), **#527** (`GET`/`POST /v1/kill-switch`), **#550** (#441 phần C1: `display_name` của người duyệt nullable), **#531** (`GET /v1/policy`, `POST /v1/policy/versions`), #543 (bàn giao). **#526 đóng.** **Số migration kế tiếp: 0041.** Cả hai route A6 đã vào `main`.

## 2. Việc ĐẦU TIÊN

Không còn PR C1 mở (trừ nháp #289). Kiểm: `main` xanh; issue **#542** (C2: `LEVYRAIL_KILL_SWITCH_WAIT_MS` ở start-up, giới hạn idle vs thời gian chờ 8 s của setter, `policies:write` và xác nhận `kill_switch:write` trong `SESSION_SCOPES`) và **#544** (C3: ba câu spec §4.5/§4.6/§1.6/§1.8 từ review của #527/#531) còn mở không; C3/C2 hỏi gì ở #278 thì trả lời. Rồi mục 3.

## 3. Việc kế tiếp (A6 còn lại)

1. ~~Phần của C1 ở #441~~ đã xong (#550). (`users.display_name` còn `NOT NULL`; nới cột là việc của C2.)
2. **`403 kill_switch_active`** ở route đề xuất (api-spec §4.6; `scope` là thành viên của problem, không bao giờ lý do): hàm bọc `killSwitchCovers(tx, orgId, apiKeyId)` (gọi `kill_switch_covers`) trong `packages/db/src/actions/kill-switch.ts`; mã lỗi `kill_switch_active` (403) chưa có trong `packages/contracts/src/problem.ts` (đụng contracts → review trước merge, báo C3). Token (S5) kiểm sau.
3. **Issue #507** (C3): "nothing is held for an action that did not run" áp cả dòng chi phí workflow → 500 với action bị từ chối còn khoản giữ sinh; chưa xảy ra (chưa có generation). Đóng trước LEV-004c.
4. Rủi ro đã ghi: chi phí hàng `global` của cổng trên mọi guarded insert (#496 F3) và `kill_switch_covering` trong WHERE của `claim_jobs`; job dispatch hết lease chưa được `claim_jobs` nào chạm sau đó vẫn `claimed`; lỗi database không ánh xạ mang `params` (lý do của chính tenant) trong message — không in log nguyên message (mẫu chung của app, chưa sửa).
5. Khác: A4.3 `http_check`, S4 (hold của action), S5 (token), #323, #369, #289 (nháp chờ C5), #458 (pool API ghi đè giới hạn idle), #453 (kiểu của principal phiên: `keyId: ""`).
6. Review cho người khác (§4d A4, **C1 đọc sau merge PR của C4/C6, kiểm nhãn `core` trước**): đã đọc #333, #366, #471, #525 (ổn), #534 (docs escapes, ổn).

## 4. Ghi chú vận hành

- **PostgreSQL ở máy hay tự tắt giữa các lượt**: đầu mỗi lượt `pg_isready`; nếu không trả lời: `service postgresql start; sleep 4; su postgres -c "psql -c \"alter user postgres password 'postgres'\""`; `export DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres`. Không đặt `DATABASE_URL` thì test `*.pg.test.ts` **bỏ qua im lặng**. Máy chỉ có PG 16: `apps/migrate`, `infra`, `tests/critical/migrate-job.test.ts` đỏ chỉ vì `transaction_timeout` (#459, PG17) — dựa CI.
- Worktree: `git worktree add /tmp/claude-0/wt-<tên> origin/<nhánh> --detach` rồi `git checkout -B <nhánh> origin/<nhánh>` và `pnpm install --frozen-lockfile` (cần online). Container có thể bị thu hồi: mọi nhánh đã đẩy.
- Kiểm nhanh một gói: `cd <gói> && pnpm exec tsc --noEmit && pnpm exec vitest run --coverage.enabled=false`; eslint: `NODE_OPTIONS=--max-old-space-size=8192 ./node_modules/.bin/eslint <file>` + `./node_modules/.bin/prettier --check <file>` (từ gốc repo).
- Migration mới: sửa `packages/db/src/schema.ts`, rồi `cd packages/db && DATABASE_URL=… pnpm exec drizzle-kit generate --name <tên>`; thêm tiêu đề comment và hàm/trigger bằng tay vào file SQL sinh ra (mẫu 0040); `pnpm exec drizzle-kit check`. Cột mới trên `actions` tự bất biến (guard_actions chỉ liệt kê cột được đổi).
- **CI của PR chỉ-docs có thể đỏ** ở bước post `setup-node` ("Path Validation Error", cache pnpm nguội vì docs-only bỏ `pnpm install`): chạy lại `gh api -X POST repos/mduchp2103-web/levyrail/actions/runs/<run_id>/rerun-failed-jobs`. C2 có #537/#538 về chuyện này (`.github/**` cần founder).
- CI trên PR **nháp** chạy ra "skipped"; bỏ nháp (`gh api -X POST …/pulls/<n>/ccr/ready_for_review`) mới chạy CI thật. PR có base là nhánh khác: CI vẫn chạy; sau khi PR đáy merge, `gh api -X PATCH …/pulls/<n> -f base=main`.
- **Review độc lập (rule 14):** subagent `general-purpose` model **opus** (Sonnet → opus), đưa diff + spec + ADR + checklist, dặn không sửa repo, thử 2 đột biến và khôi phục; tự kiểm lại từng finding; mỗi fix test đỏ→xanh; bảng finding trong mô tả PR. Cho mỗi PR một worktree riêng khi chạy song song.
- Bẫy đã gặp: (1) `await hold(...)` trong test trả về chính transaction giữ khoá; (2) `lock_timeout` tính từng lần chờ khoá; (3) hàm `SECURITY DEFINER` mới: `search_path = pg_catalog, public, pg_temp`; (4) `levyrail_app` không SELECT cột `seq` của `kill_switches`; (5) PGlite (`apps/api/test`) chỉ một kết nối: test khoá/đua phải ở `packages/db`; test cần tắt trigger dùng `client.exec("alter table … disable trigger user; …")`; (6) id khoá API có thể chứa `_`; (7) zod 4: thông báo `unrecognized_keys` **trích nguyên khoá** — không đưa `issue.message` vào lỗi trả client; (8) khoá `exactOptionalPropertyTypes`: không gán `userId: undefined`, dựng lại object bằng `Object.fromEntries`; (9) quyết định với `actions.policy_version = null` chỉ hợp lệ cho org **không có policy nào** (trigger `actions_policy_current`).
