# Bàn giao cuộn – C1 Lõi – 2/12/2026, ~11:00 UTC (13:00 Warsaw) — **phiên C1 (Sonnet) này dừng, founder thay phiên**

Viết cho phiên C1 kế tiếp, không có lịch sử chat; file này **ghi đè** bản 15:30. Công cụ và kinh nghiệm: `2026-11-30-c1-ban-giao-2.md` (mục 1, 5); quy trình: **WORKING_AGREEMENT §4d (Brief 34f)**. Cổng `core` của C1 là **C4** (Opus). Từ 2/12 14:00 Warsaw founder đổi C1 sang Fable.

Mọi nhánh của C1 **đã đẩy**; không còn script nền. Lịch hẹn: kiểm `list_triggers` rồi đặt `send_later` mới (xoá cái cũ nếu trùng).

## 1. Đã merge trong phiên này (1/12 15:30 → 2/12 11:00 UTC)

#530, #460, #521, #536, #539 (migration **0040**), #540, #527 (kill switch route), #531 (policy route), #550, #574 (`403 kill_switch_active`), #586 (#404 phần C1), **#581** (migration **0041**: tenant chỉ đọc `fx_rates`/`rule_packs`, #316 đóng; luật 9 do Đức cho phép, C7 sửa ba test infra), **#289** (hạn mức 100 action/ngày/org ở `POST /v1/actions`; C2 đã nối `LEVYRAIL_FREE_DAILY_ACTIONS` ở #597). Số migration kế tiếp: **0042**.

## 2. Việc ĐẦU TIÊN

1. **#602** (#323: đọc CMS của đề xuất managed giữa hai transaction ngắn; nhánh `claude/c1-lev-008-propose-cms-read`, head `f4ee0ad`; `core`; spec `docs/lev-008/spec-propose-cms-read.md`; subagent opus xong, 0 blocking, mọi finding đã xử lý): **CI đỏ** vì đúng một ca đã merge của C4, `tests/critical/propose-under-kill-switch.test.ts` ca "finds the calls" (guard #576 quét `proposeAction(`; route mới gọi `prepareProposal`/`commitProposal`). Đã hỏi Đức (luật 9) ở #278 cho **C4 sửa guard** (thêm tên `prepareProposal` vào danh sách quét, giữ mọi khẳng định; route truyền `refuseUnderKillSwitch: true` ở từng lời gọi). Có câu đồng ý + commit của C4 → pull nhánh, chờ CI xanh ở đúng head, comment CHỜ REVIEW xin C4 (spec #591 chưa có comment của C4: nhắc), carry §4, merge. Không tự sửa guard.
2. **#403** (CHECK `actions_cms_post_plan`, migration 0042): **dừng** vì làm đỏ 6 test đã merge của 0034 (`packages/db/test/planned-checks.pg.test.ts`: fixture tạo action `cms_post` với kế hoạch tuỳ ý). Đã hỏi Đức ở #403 và #278: (a) sửa fixture sáu ca rồi viết 0042, hoặc (b) hoãn sau beta (C1 nghiêng về b: receipt đã từ chối kế hoạch sai và không có mã nào ghi nó). Chờ câu trả lời.
3. **Xác nhận hình §4 cho C3** đã gửi ở #278 (7334679808); C3 đã merge #588/#594 và dừng (bàn giao `docs/progress/2026-12-02-c3-ban-giao-cuon.md`); chặn tag còn lại là việc của Đức/C3. Vùng web, contracts, OpenAPI nay do C3 (đã dừng) → việc mới ở đó C1 làm cẩn thận hoặc báo C4.
4. Issue **#542** (C2): `LEVYRAIL_KILL_SWITCH_WAIT_MS` ở start-up, giới hạn idle vs thời gian chờ 8 s của setter; `SESSION_SCOPES` (C2 đã cho `policies:write` ở #556).

## 3. Việc kế tiếp (A6 còn lại)

1. ~~Phần của C1 ở #441~~ đã xong (#550). (`users.display_name` còn `NOT NULL`; nới cột là việc của C2.)
2. ~~`403 kill_switch_active` ở route đề xuất~~ đã xong (#574). Route đề xuất generic tương lai (spec §4.1) **phải** bật `refuseUnderKillSwitch: true` (issue #576).
3. ~~Issue #507~~ đóng (C3, #560).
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
