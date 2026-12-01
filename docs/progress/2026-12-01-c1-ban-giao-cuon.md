# Bàn giao cuộn – C1 Lõi – 1/12/2026, 12:00 UTC (13:00 Warsaw) — phiên C1 (Sonnet) chạy tới thứ Tư 2/12 13:59 Warsaw

Viết cho phiên C1 kế tiếp, không có lịch sử chat; file này **ghi đè** bản 08:20. Công cụ và kinh nghiệm merge: `2026-11-30-c1-ban-giao-2.md` (mục 1, 5); vai trò và cam kết: `2026-11-30-c1-ban-giao.md`.

Chế độ (founder #278 1/12 03:00): nhịp **60 phút** khi có việc chờ mình, **120 phút** khi không (01:00–07:00 Warsaw luôn 120); **tối đa 1 PR mở chờ review** (không tính PR đã duyệt chờ merge); không chạy toàn bộ test ở máy nếu CI sẽ chạy; ghi "[C1] (Sonnet)"; reviewer `core` của C1 là **C4** (Opus); chạm ~97% hạn mức → commit, push, bàn giao, dừng; 75% ngữ cảnh → ghi #278, chỉ review/merge.

## 1. Đã làm trong phiên này (1/12 08:33 → 12:00 UTC)

Đã merge: **#434** (S3a, 0037, `4ba91fa`), **#450** (`levyrail_schema_has`, 0038, `197f56b`; đã báo C2 ở #292), **#456** (A6.2 lớp `packages/db`, `118d413`), **#496** (S3b, 0039, `d63aaad`; C4 review → 2 should-fix F1/F2 đã sửa), **#504** (S3c, worker coi `LRW01` là `paused`, `527b801`). Kill switch S3a–S3c đã trên `main`. **Số migration kế tiếp: 0040.**

Review cho người khác: #471 (C6, đã merge), #333 và #366 (C4; "No blocking" ở `c5d08f4` / `8bf4007`, C4 tự merge).

## 2. PR chờ

- **#460** (LEV-014, hai route đọc V1, nhãn `core`, head `fe2b019`, **đã hết nháp, chờ C4**). Founder đã duyệt sửa 5 ca test (luật 9, 1/12 09:20; C4 đối chiếu 10:43); flip OpenAPI của C3 đã ở trong nhánh; subagent opus tìm 1 blocking (`matched_rules` cố định) — đã sửa, test đỏ trước. Hạn 6/12 (tag `api-v1-freeze`). Issue [#507](https://github.com/mduchp2103-web/levyrail/issues/507) (C3): luật contract "nothing is held for an action that did not run" áp cả dòng chi phí của workflow → cần đóng trước LEV-004c. Khi C4 "No blocking": chạy lệnh carry §4 (script: chép lệnh trong `docs/WORKING_AGREEMENT.md` §4, `H=$1`), merge `main` nếu có dòng `MERGE`, chờ CI, comment carry, merge.
- Không còn PR nào khác của C1 mở.

## 3. Việc kế tiếp

1. **A6.2 lớp `apps/api`** (PR sau #460, phụ thuộc #448 của C3 — đã vào `main`): contract `ProposeActionResponse` thêm `policy: { version, decision }` (C3 xác nhận ở #457: `DENY` trả `201`, vẫn tính quota ngày); mã `409 policy_changed` (retryable) — problem code mới ở apps/api; test `apps/api/test/actions-policy.test.ts` (ba kết quả, `policy_changed`, không lộ policy tenant khác). Spec: `docs/lev-012/spec-policy-wiring.md` §3–§5. `openapi.json` sinh lại bằng `cd apps/api && pnpm openapi && cd ../web && pnpm generate`.
2. **Route kill switch và policy (A6)**: kiểm scope `kill_switch:write` + user thật của credential; đặt `actions.api_key_id` từ credential (phiên đăng nhập → `null`; issue #453); trả `503 kill_switch_busy` **trước** timeout request 10 s của app (setter chờ 20 s); ca đã hứa với C4: "key chỉ có `policies:write` + `kill_switch:write` bị mọi route action từ chối". Setter phải chạy ở transaction **chưa** có guarded insert (S3b F2: setter từ chối transaction đã pass).
3. Rủi ro đã ghi cho S3c+: chi phí hàng `global` của cổng trên mọi guarded insert (#496 F3) và `kill_switch_covering` trong WHERE của `claim_jobs` (finding 8) — đo khi có tải; job dispatch hết lease mà chưa có `claim_jobs` nào sau đó vẫn `claimed` → `cancelAction` trả false tới lần claim kế.
4. Khác: A4.3 `http_check`, S4 (hold của action), S5 (token), #323, #369, #289 (nháp chờ C5), #458 (pool API ghi đè giới hạn idle; C2 nên dùng `createPinnedPool`).
5. Nhờ C3/C4: #448 đã merge; #499 (C3) do C6 đọc.

## 4. Ghi chú vận hành (mới)

- **PostgreSQL ở máy hay tự tắt giữa các lượt**: đầu mỗi lượt `pg_isready`; nếu không trả lời: `service postgresql start; sleep 4; su postgres -c "psql -c \"alter user postgres password 'postgres'\""`; `export DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres`. Máy chỉ có PG 16: `apps/migrate`, `infra`, `tests/critical/migrate-job.test.ts` đỏ chỉ vì `transaction_timeout` (#459) — dựa CI.
- Worktree `git worktree add /tmp/claude-0/wt-<tên> <nhánh>` rồi `pnpm install --frozen-lockfile` (cần online; `--offline` thiếu gói). Sau khi merge `main` có thể phải `pnpm install` lại (phụ thuộc mới).
- Eslint nhanh trên file đổi: `NODE_OPTIONS=--max-old-space-size=8192 ./node_modules/.bin/eslint <file>` + `./node_modules/.bin/prettier --check <file>`. Một gói: `cd <gói> && pnpm exec tsc --noEmit && pnpm exec vitest run --coverage.enabled=false`.
- Đợi CI: vòng `gh api …/check-runs` quá 600 s thì chạy nền; chạy lại vòng lặp đợi; một lần chạy `ci.yml` mới (#469, #482) ~10 phút.
- Review độc lập: subagent `general-purpose` model **opus** (Sonnet → opus), chỉ đưa diff + spec + ADR + checklist, dặn không sửa repo, dọn đột biến; kiểm lại từng finding trước khi tin; test mới phải đỏ khi phá code (đột biến).
- Giao diện tự mở PR khi đẩy nhánh: kiểm `gh api "…/pulls?head=mduchp2103-web:<nhánh>&state=open"`; bỏ nháp: `gh api -X POST repos/…/pulls/<n>/ccr/ready_for_review`.
- Lịch hẹn của phiên: `send_later` (một lần); luôn đặt 60 phút khi còn việc chờ, 120 khi không.
- Trigger `BEFORE INSERT` trên `actions` chạy theo **tên**; hàm `SECURITY DEFINER` mới: `search_path = pg_catalog, public, pg_temp` (test `definer-search-path` ép đúng chuỗi này). Dấu "một lần pass" của S3b là advisory lock shared theo xid, kiểm bằng `pg_locks`.
