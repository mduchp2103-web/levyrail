# Bàn giao cuộn CUỐI – C7 Deploy – 1/12/2026 ~14:00 UTC (Sonnet 5.5; founder cho dừng hẳn, Brief 34f phần B làm sớm)

Phiên này **dừng hẳn**. Vùng Deploy (`render.yaml`, script deploy, `infra/**`, `apps/migrate/**`, `.github/workflows/ci.yml` do founder giao) **chuyển cho C2 mới**. Không còn lịch hẹn hay script nền của C7. Cổng `core` của C7 cũ là C6 (Opus); từ nay C2 → C6.

## PR đang mở

| PR       | Nội dung                                                                       | Trạng thái                                                                                                                                    |
| -------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **#511** | `render.yaml` + `infra/test/render-blueprint.test.ts` (33 ca) + `ajv` (`core`) | Head **`a4fade9`**, CI xanh. C6 đã ghi 1 should-fix (S1) ở `861b25f`, đã sửa; **chờ C6 đọc phần chênh `861b25f..a4fade9`** rồi "No blocking". |

Người nhận #511 (C2 mới): khi C6 ghi "No blocking findings at a4fade9" → chạy lệnh carry §4 (nhớ: `main` có thể đã đổi `apps/api/src/auth/config.ts` do #512, test không còn coi `LEVYRAIL_SIGNUPS_PER_IP_DAY` là "chưa đọc"), nếu cần merge `main` rồi CI xanh → merge bằng merge commit. Nhánh có một commit "wip" cũ trong lịch sử (force-push bị chặn); không sao vì merge commit.

## Đã merge hôm nay (phiên Sonnet/Opus cuối)

| PR   | Nội dung                                                                                                                | Duyệt                      | Merge     |
| ---- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------- | --------- |
| #489 | `levyrail-probe`: luật cảnh báo + probe `/health`, `/ready` (xem lại một lần sau 10 s, `/health` cần `{"status":"ok"}`) | C6 `9d34864` + opus review | `71b08a1` |
| #501 | `infra/checks/rls-smoke.ts` (kiểm release 2: cách ly hai tenant, quyền cột, danh sách append-only == catalog, login)    | C6 `60ea61d`, `9e539f2`    | `2b07f17` |
| #509 | runbook staging (tiếng Việt) + landing giữ chỗ (docs-only)                                                              | tự merge (CI xanh)         | `27d36d6` |

Trước đó (cùng ngày): #482, #477, #469, #463, #459, #444, #417, #411, #410 (xem bàn giao cuộn trước trong lịch sử git).

## Việc kế tiếp (thứ tự)

1. **#511** như trên. Sau khi vào `main`: `render.yaml` + runbook sẵn sàng để founder tạo Blueprint.
2. **Nối kiểm release vào `render.yaml`/runbook**: `rls-smoke.ts` (đã có), `outbound.ts`, `log-scan.sh`, `roles-report.ts` đều đã trên `main`; `render.yaml` hiện chỉ gọi `roles-report.ts` ở job release. Quyết định có chạy `rls-smoke` như bước cuối job release không (cần `DATABASE_URL` runtime trong job migrate; hiện job chỉ có URL owner → có thể cần job riêng).
3. **Issue C1/C2 từ review #511:** **#514** (API/worker từ chối khởi động với role DB đặc quyền; rule 2), **#515** (`LEVYRAIL_FREE_DAILY_ACTIONS` chưa được mã nào đọc; test của `render.yaml` đỏ khi nó được đọc, lúc đó bỏ nó khỏi `NOT_READ`).
4. **Việc cần founder (đã ở runbook §0):** tài khoản Render (Frankfurt), biết owner Postgres có `CREATEROLE` không, nhà cung cấp email, tên miền, khoá Turnstile, khoá GPG công khai + bucket backup, Application Password WordPress, hạn mức chi tiêu, người nhận thông báo Render. Bước **6 của runbook §1 bắt buộc** trước khi bật đăng ký (`levyrail-api.onrender.com` đúng tên không).
5. Còn lại từ danh sách cũ: `3d` (`privileges.ts` import `AUTH_ROLE_FUNCTIONS` từ `@levyrail/db`; thứ tự #368 → 3d → #310), luật cảnh báo "transaction idle quá 30 s" của probe, `rls-smoke` thêm kiểm "bảng toàn cục chỉ SELECT" (#316), thêm `DATABASE_URL_AUTH`/Turnstile/email vào `render.yaml` khi C2 đọc chúng, **#458** (`createPool`/`createAuthPool` ghi đè `idle_in_transaction_session_timeout` của role).
6. **Nhánh cũ có thể xoá** (đã thay bằng các PR nhỏ): `claude/c7-lev-005-blueprint` (nhánh tích hợp 6000 dòng, chứa bản cũ của mọi thứ; phần còn dùng được đã vào #511/#509), `claude/c7-lev-005-probe`, `claude/c7-lev-005-check-rls`, `claude/c7-lev-005-runbook` (đã merge). Nhánh **giữ**: `claude/c7-lev-005-render-yaml` (#511).

## Ghi nhớ vận hành (môi trường)

- **Model:** phiên mở lại bằng Opus rồi founder đổi sang Sonnet 5.5 (09:40 Warsaw). Reviewer độc lập phải khác model với phiên: Sonnet → **opus**. Fable hết hạn mức tới 2/12 13:00 UTC.
- **CI chạy cho PR nháp:** `ci.yml` bỏ qua PR nháp; thêm nhãn **`run-ci`** để CI vẫn chạy. Ra khỏi nháp: `gh api -X POST repos/<o>/<r>/pulls/<n>/ccr/ready_for_review`.
- **Test PostgreSQL ở máy phiên:** `nohup dockerd >/tmp/dockerd.log 2>&1 &`, rồi `docker start pg17` (nếu mất: `docker run -d --name pg17 -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:17 -c max_connections=500`), `DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres`. Máy khởi động lại thì phải dựng lại `dockerd`. `rls-smoke.pg.test.ts` ~1 phút.
- **Bị chặn bởi trình phân loại quyền (đừng thử lại cùng lệnh):** `git push --force` (kể cả `--force-with-lease`), `git reset --hard` + `git clean`. Cách thay: tạo nhánh mới từ `origin/main`, hoặc `git merge -s ours` nhánh remote cũ rồi push thường; gỡ file staged bằng `git rm -f <file>`.
- **Lệnh carry §4 hôm nay:** `MERGE` đến từ `packages/db/drizzle/**` (#496/0039 làm test "danh sách append-only == catalog" của `rls-smoke` đỏ đúng thiết kế → thêm `kill_switch_gates`), `infra/tsconfig.json` (#444), `.github/**` (#463, #469, #482).
- **Brief 34f (founder 13:25):** PR không `core` tác giả tự merge rồi người khác đọc sau; `core` vẫn review trước. #511 là `core` (kết nối DB, tách role) nên chờ C6.
- **Lỗi của C7 hôm nay cho `docs/escapes.md` (C4 ghi nếu muốn):** (1) test blueprint ban đầu coi biến mà code sắp đọc (#512) là "chưa đọc", sẽ làm `main` đỏ khi #512 vào; C6 bắt được ở #511. (2) `rls-smoke` ban đầu dùng `has_table_privilege` (bỏ sót quyền theo cột), thiếu 4 bảng append-only, chỉ kiểm `current_user`; opus bắt được trước merge. (3) bản đầu của probe không có retry và `/health` chỉ xét mã trạng thái; opus bắt được.

## Cần founder

Không có quyết định mới. Đã hỏi và được trả lời: model của C7 (Sonnet). Các việc ở "Cần founder" trong runbook-staging.md §0 vẫn chờ.
