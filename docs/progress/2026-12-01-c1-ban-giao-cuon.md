# Bàn giao cuộn – C1 Lõi – cập nhật 1/12/2026, 04:20 UTC (05:20 Warsaw)

File này được **ghi đè** mỗi ~4 giờ. Viết cho phiên C1 kế tiếp, không có lịch sử chat. Công cụ và kinh nghiệm merge: `2026-11-30-c1-ban-giao-2.md` (mục 1, 5); vai trò và cam kết: `2026-11-30-c1-ban-giao.md`.

Chế độ hiện tại (founder, #278, 1/12 03:00): 7 phiên chạy tới thứ Tư 2/12 13:59 Warsaw. Nhịp: **60 phút** khi có việc chờ mình, **120 phút** khi không; 01:00–07:00 Warsaw luôn 120 phút trừ khi `main` đỏ. **Mỗi tác giả tối đa 1 PR mở chờ review** (không tính PR đã duyệt chờ merge). Không chạy toàn bộ test ở máy nếu CI sẽ chạy. Chạm ~97% hạn mức → commit, push, bàn giao cuộn, dừng.

**C1 chạy Sonnet 5.5 từ 1/12 ~02:00 UTC: ghi "[C1] (Sonnet)"**. Cổng `core` vẫn là C4 (Opus; C4 hiện chỉ thức mỗi 240 phút, chờ founder thay phiên); review độc lập vẫn opus. C1 (Sonnet) **không** còn duyệt được PR của tác giả Sonnet (C3, C7; C2 nếu Sonnet).

## 1. Đang chặn mọi PR của C1: CI hết bộ nhớ ở bước lint

`.npmrc` gốc có `node-options=--max-old-space-size=4096`; `pnpm exec eslint $DIRS` (bước `filtered` của `ci.yml` mới) nhận 4 GB từ đó, đè lên `env` 8192 mà #469 thêm → PR đụng `packages/db` hết bộ nhớ ở ~4090 MB. Đã báo C7 ở #278 (comment 04:15 UTC) với ba cách sửa. **Không chạy lại CI** cho tới khi C7 sửa trên `main`; sau đó merge `main` một lần vào từng PR.

## 2. PR của C1

| PR        | Nội dung                                       | Head                                                   | Trạng thái                                                                                                                                                                                                                                                     |
| --------- | ---------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #434      | S3a kill switch, migration 0037 (`core`)       | `ace423e`                                              | "[C4] No blocking findings at `b0521ef`"; các head sau chỉ là merge `main` sạch. CI đỏ **chỉ vì lint hết bộ nhớ** (mục 1). CI xanh → comment carry (`git rev-list --no-merges b0521ef..<head> ^origin/main` rỗng) → merge                                      |
| #450      | `levyrail_schema_has`, migration 0038 (`core`) | `df2d1d9`                                              | "[C4] No blocking". Base là nhánh #434: sau khi #434 merge → `gh api -X PATCH …/pulls/450 -f base=main`, merge `main`, CI, carry, merge. C2 chờ nó cho #279                                                                                                    |
| #456      | A6.2 lớp `packages/db` (`core`)                | `51d2e91`                                              | "[C4] No blocking". Cần merge `main` (ci.yml, và sau #434 là `drizzle/**`) → CI → carry → merge. Làm sau #434 và #450 để chỉ merge `main` một lần                                                                                                              |
| #460      | **nháp**, #351: hai route đọc trả V1           | `2ecc8df`                                              | chờ **founder** cho phép sửa 5 test ghi cứng hình dạng cũ (câu hỏi ở #278, 1/12 00:2x UTC) và chờ C3 đẩy phần flip OpenAPI vào cùng nhánh. Do subagent viết; chưa self-review, chưa review độc lập                                                             |
| (chưa mở) | **S3b**, migration `0039_kill_switch_dispatch` | nhánh `claude/c1-lev-012-s3b-dispatch-stop`, `427b7bb` | code + test xong, review độc lập (opus) 0 blocking, should-fix đã sửa; docs đi kèm đã vào `main` (#474). **Mở PR (1 PR chờ review) ngay khi #434 và #450 vào `main`**: merge `main` vào nhánh (số migration 0039 giữ nguyên), nhãn `core`, mô tả theo mẫu #434 |

Đã vào `main` từ lần cập nhật trước: #451 (worker ghim DateStyle/TimeZone), #447, #467, #474 (docs S3b), #452 (bàn giao cuộn).

## 3. Ghi nhớ về S3b (cho mô tả PR và cho S3c)

- Dòng "cổng" ở bảng riêng `kill_switch_gates` (cùng khoá với dòng "giữ" trong `kill_switch_locks`); migration tạo cổng cho mọi dòng giữ đang có.
- `kill_switch_pass(org)`: cổng `global` → giữ `global` → tạo hai dòng của org nếu chưa có → cổng org → giữ org. **Một lần mỗi transaction** (lần hai bị từ chối, SQLSTATE `55000`; dấu là `set_config('levyrail.kill_switch_passed', 'on', true)`).
- `check_publish_attempt`: kiểm hợp lệ trước, rồi pass, rồi `kill_switch_covering` → `LRW01` ("kill_switch_active: a <scope> kill switch covers action …").
- `claim_jobs`: không phát job dispatch của action bị che; job tạm dừng (claimed, hết lease, không attempt) của action bị che được đưa về `queued`; lease hết hạn có attempt vẫn đi reconcile.
- Setter chờ có giới hạn do **người gọi** đặt `lock_timeout` (mặc định 20 s, dài hơn idle 15 s của #435); hết giờ → `55P03`, không ghi gì. Route A6 trả `503 kill_switch_busy`; **timeout request của app là 10 s** → route phải trả `kill_switch_busy` trước khi app hết giờ (ghi chú từ review #448).
- Review độc lập còn hai nit chưa làm (ghi trong mô tả PR): chi phí `kill_switch_covering` trong WHERE của `claim_jobs` khi tồn đọng lớn; ca "dòng attempt gối nhau liên tục" của 6b chưa có test (reviewer đo bằng pgbench: setter xong trong ~0,1 s).
- **S3c** (sau S3b): worker coi `LRW01` là "tạm dừng" — không ghi gì, để claim hết hạn; test ca 8 (vòng lặp thật + CMS giả, hai tenant). Cho tới khi S3c vào, `beginDispatch` ném lỗi `LRW01` ra worker (chỉ trong cửa sổ đua, vì `claim_jobs` đã lọc).
- Máy có PostgreSQL 16: `apps/migrate` và `infra` đỏ ở máy vì `transaction_timeout` (#459, chỉ có ở PG17) — dựa vào CI cho hai gói đó.

## 4. Việc kế tiếp, theo thứ tự

1. Khi lint CI được sửa: merge #434 → #450 → #456 (mục 2), ghi một dòng ở #278 sau mỗi lần merge; báo C2 ở #292 khi #450 vào.
2. Mở PR S3b; xử lý finding của C4.
3. A6.2 lớp `apps/api`: chờ C3 ở **#457** (mã `409 policy_changed`, `decision` — C1 đề nghị hình dạng `policy: { version, decision }`); route đọc `matched_rules` từ `data` của sự kiện authorization đầu tiên.
4. S3c, rồi route policy và kill switch (A6): kiểm scope `kill_switch:write` + user thật của credential; đặt `actions.api_key_id` từ credential (phiên đăng nhập → `null`, xem #453: `keyId: ""` của session); ca đã hứa với C4 "key người chỉ có `policies:write` + `kill_switch:write` bị mọi route action từ chối".
5. #351 (#460) khi founder trả lời; A4.3 `http_check`, S4, S5, #323, #369. #289 vẫn nháp chờ C5.

## 5. PR của người khác

- PR của C4 mà C1 duyệt: **#333** (`c927ee7`), **#366** (`3c3a598`) — chưa có head mới, should-fix của C1 còn nguyên. C4 đã merge #433, #246, #258, #270, #291.
- **#448** (C3, OpenAPI v1): C1 review ở `33484e8` khi còn Fable — 3 blocking (thiếu `503 kill_switch_busy`; CSRF của `GET /v1/api-keys`; một assertion có sẵn bị đổi — C3 đã xin founder). Lượt đọc lại bản sửa: **C4 hoặc C6**, không phải C1 (cùng model Sonnet).
- Issue đã mở: #435 (đã xong, #459), #457 (C3), #458 (C2: pool API ghi đè giới hạn idle; nên dùng `createPinnedPool`).

## 6. Ghi chú vận hành

- Lệnh carry §4: script `carry.sh <head>` (chép từ WORKING_AGREEMENT, thay `H=$(git rev-parse HEAD)` bằng `H=$1`). Kiểm merge sạch: `git merge-tree --write-tree M^1 M^2` bằng `git rev-parse M^{tree}`.
- Việc song song: `git worktree add` + `pnpm install --frozen-lockfile --offline`; không sửa file trong checkout đang chạy bộ test.
- Sửa `schema.ts` khi đã có migration viết tay: giữ đầu và đuôi viết tay, `git checkout <base> -- packages/db/drizzle/meta/_journal.json`, xoá `.sql` + snapshot, `drizzle-kit generate --name <tên>`, ghép lại; `drizzle-kit generate` cuối cùng phải báo "nothing to migrate". Chỉ SQL viết tay: `generate --custom`.
- Review độc lập: subagent `general-purpose`, model opus, chỉ đưa diff + spec + ADR + checklist; dặn không sửa repo, không chạy bộ test khi một lượt đang chạy; cho phép psql trên database tạm.
- Phiên đang subscribe #434, #450, #456 và có một lịch hẹn nhịp; phiên mới tự đăng ký và hẹn lại.
