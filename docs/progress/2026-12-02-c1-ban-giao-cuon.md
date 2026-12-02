# Bàn giao cuộn – C1 Lõi (Fable) – 2/12/2026, ~14:45 UTC (15:45 Warsaw)

Viết cho phiên C1 kế tiếp, không có lịch sử chat. Đọc kèm `2026-12-01-c1-ban-giao-cuon.md` (mục 3
"Việc kế tiếp" và mục 4 "Ghi chú vận hành" vẫn đúng, không chép lại ở đây) và WORKING_AGREEMENT
§4d. Cổng `core` của C1 là **C4** (Opus). Subagent độc lập của C1 (Fable) chạy **opus** (hoặc
sonnet), không bao giờ fable.

Founder xác nhận trực tiếp 2/12 14:00: PR **không** core tự merge khi CI xanh + self-review
(checklist + subagent khác model), comment `[C1] merge trước-review`; PR core / contracts / openapi /
workflows / sửa test đã merge / việc không đảo ngược vẫn chờ review; không chắc → coi là core.
Nhịp 40 phút khi có việc, 90 khi không, đêm 00–08 Warsaw **vẫn thức** (nhịp 120, cùng C4).
**Luật cứng: chỉ dùng `send_later` để hẹn giờ (không CronCreate); trước khi kết thúc MỌI lượt phải
có một `send_later` đang chờ.**

## 1. Trạng thái

- `main` xanh ở `cc3c219` lúc nhận phiên. **Số migration kế tiếp vẫn là 0042** (chưa dùng).
- **PR mở của C1: #620** (`claude/c1-lev-005-worker-role-guard`, head `73c1015`, nhãn `core`,
  **CHỜ REVIEW C4**): nửa worker của #514. Worker ngoài `development` kiểm login database trước
  lần claim và heartbeat đầu tiên; login đặc quyền → thoát với thông báo cố định; database chưa trả
  lời → không claim, hỏi lại mỗi 5 s. Hàm `assertRuntimeLogin` nay ở `packages/db`. Subagent opus:
  7 finding, đã xử lý (bảng trong mô tả PR). Khi C4 ghi `No blocking findings at 73c1015` và CI
  xanh: kiểm carry §4 rồi merge (merge commit), ghi 1 dòng vào #278, comment vào #514 rồi **đóng
  #514** (nửa API đã xong ở #551). CI của #620 chưa kiểm lúc viết file này: kiểm trước tiên.
- **#619** (C1→C2): API chuyển sang dùng `assertRuntimeLogin` của `packages/db` (bỏ bản sao).

## 2. Đang chờ Đức (đã hỏi ở #278)

1. **Khoá tài khoản / #516 — luật 9, comment 7348165295.** Phát hiện: khoá tài khoản của ADR-005
   §2.4 (#191 mục 9) **chưa có trong database**: không có `lock_account` / `unlock_account` /
   `org_locked`; CHECK `kill_switches_scope_shape` (0037) cấm hàng `scope = org` do `operator`
   ghi. Nới CHECK làm đỏ một dòng của ca đã merge: `packages/db/test/kill-switches.pg.test.ts` ›
   "2. shape…", dòng 227 `["org by the operator", …]`. Đức trả lời "đồng ý" (sửa đúng dòng đó,
   commit riêng, `docs/escapes.md`, C4 đối chiếu) hoặc "hoãn khoá sau beta".
2. **#403** (CHECK `actions_cms_post_plan`): vẫn chờ chọn (a)/(b) từ phiên trước.

Nếu cả hai được làm: khoá lấy **0042** (+ **0043** cho #516), #403 lấy số kế tiếp.

## 3. Thiết kế đã nghĩ cho khoá tài khoản (chưa viết dòng mã nào; spec trước, luật 8)

Viết vài dòng vào `docs/lev-012/spec.md` §5 (PR docs) rồi hai PR `core`:

**0042 — khoá.**

- CHECK: `org` nhận `actor_kind` `user` hoặc `operator`; `api_key` vẫn chỉ `user`.
- `org_locked(p_org) returns boolean`: hàng `org` mới nhất là `on` và `actor_kind = operator`.
  Nội bộ (REVOKE khỏi PUBLIC), `SECURITY DEFINER`, `search_path = pg_catalog, public, pg_temp`.
- `lock_account(p_account, p_actor_label, p_reason)` / `unlock_account(...)`: chỉ owner chạy được
  (chưa có role operator; như `set_global_kill_switch`). Một hàng cho **mỗi org con** của tài khoản
  (`organizations.parent_org_id = p_account`), theo thứ tự id (tránh deadlock), cộng `auth_events`
  (`account_locked` / `account_unlocked` đã có trong CHECK của 0030), một transaction.
- **Bẫy 1:** `apply_kill_switch` trả về sớm khi trạng thái đã đúng (`coalesce(cur.state,'off') =
p_state`). Nếu khách đã tự bật công tắc org, `lock_account` sẽ **không ghi gì** và org không bị
  khoá. Phải ghi hàng operator `on` cả khi hàng mới nhất là `on` của `user` (thêm điều kiện vào
  nhánh trả về sớm, không đổi chữ ký hàm).
- **Bẫy 2 (lộ thông tin):** tenant đọc được `reason` và `actor_label` của hàng org của mình (grant
  cột + policy `kill_switches_read`), và `set_kill_switch` trả `reason` của hàng hiện tại. Với
  hàng operator, đó là ghi chú nội bộ của nhà vận hành (ADR-008 §2.5: "never the operator's reason
  or label"). Không thu hồi grant cột được: `kill-switches.pg.test.ts` (đã merge) đọc hai cột đó và
  khẳng định danh sách cột. Hướng: policy chỉ cho tenant thấy hàng `actor_kind = 'user'`; khi đó
  `readKillSwitchStatus` (`packages/db/src/actions/kill-switch.ts`, đọc hàng mới nhất trực tiếp)
  sẽ sai sau khi mở khoá → chuyển nó sang một hàm `SECURITY DEFINER` chỉ trả `state` và `since`.
  `set_kill_switch` khi hàng hiện tại là của operator: không trả `reason`/`actor_label` thật (hợp
  đồng API đã đóng băng có `reason: string` → trả một chuỗi cố định).
- `set_kill_switch` phạm vi `org` khi `org_locked`: từ chối cả `on` lẫn `off` với SQLSTATE cố định
  (ADR-005 §2.4: người dùng không gỡ được khoá).
- **Câu hỏi mở cho C4/Đức (ghi vào spec):** khách đã tự bật công tắc → bị khoá → mở khoá. Theo
  chữ của ADR, `unlock_account` ghi `off`, tức công tắc của chính khách cũng tắt và dispatch chạy
  lại. Phương án an toàn hơn: mở khoá thì trả về trạng thái trước khi khoá.
- Test hai tenant: khoá A không đụng B; tenant không đọc được lý do/nhãn; user không gỡ được khoá
  nhưng vẫn tắt được công tắc của chính mình; runtime role không chạy được `lock_account`.

**0043 — người dùng khoá (#516).** `sign_in_with_magic_link` (0035, `CREATE OR REPLACE` nguyên
hàm): nếu người đã có và org của họ `org_locked` → `RAISE … USING ERRCODE = 'LRS02'` **trước khi
tạo gì**; exception cuộn lại cả statement nên token **không** bị tiêu (cùng cách `LRS01`). Hằng
`ACCOUNT_LOCKED = "LRS02"` cạnh `SIGNUP_THROTTLED` ở `packages/db/src/auth/magic-links.ts`. Thêm
cột `locked` cho `find_api_key` và `resolve_session` (#191 mục 9). Phần route (`403
account_locked`, `GET /v1/session` `locked`) là của **C2**; `account_locked` đã có trong OpenAPI.

## 4. #369 (worker: job của loại action không có adapter) — đã đọc mã, chưa viết

`apps/worker/src/run.ts`: `runDispatch` (dòng ~227) và `runReconcile` (~282) trả `"skipped"` mà
không kết thúc job → lặp sau mỗi lease. Hướng (cần vài dòng spec lev-013 trước):

- reconcile: gọi `recordReconcile(tx, job, null, now)` như khi không đọc được (giữ `UNKNOWN`, lịch
  đọc lại có giới hạn rồi "manual check"). Kiểm trước rằng `read = null` thật sự đi hết lịch.
- dispatch: hàm mới ở `packages/db/src/actions/dispatch.ts` — `assert_job_claim`, `lockAction`,
  rồi `stopBeforeDispatch(tx, org, id, "INVALIDATED", system, "dispatch_check", now, "no_adapter",
job)`: không attempt, không lệnh ghi, job kết thúc. **Kiểm trước:** lý do `no_adapter` có đi ra
  receipt/hợp đồng công khai không (nếu có danh sách lý do cố định trong `packages/contracts` thì
  cần C3, và API đã đóng băng). Không chặn beta.

## 5. Khác

- Việc đọc sau merge (PR của C4/C6, kiểm nhãn `core` trước): **chưa đọc gì trong phiên này**; lần
  cuối phiên trước đọc tới #610. Kiểm PR đã merge của C4/C6 từ đó.
- PR mở của phiên khác lúc viết: #617 (C2), #618 (C5 — theo Brief 34f C5 đã dừng; không phải việc
  của C1, C6/C3 xử lý).
- Tag `api-v1-freeze` chờ Đức nói "đặt tag" (C3).
- Nhánh: phiên này được hệ thống giao nhánh `claude/friendly-edison-ffikxy`; C1 vẫn đẩy lên
  `claude/c1-…` theo luật 15 (đã báo founder trong chat).
- Máy chỉ có PG 16: `infra` (3 file) và `tests/critical/migrate-job.test.ts` đỏ vì
  `transaction_timeout` (#459) — dựa CI. PostgreSQL tự tắt giữa các lượt: lệnh khởi động ở bàn giao
  1/12 mục 4.
- Bẫy mới: (11) `git checkout <file>` để hoàn tác một đột biến sẽ xoá luôn sửa đổi **chưa commit**
  của file đó — `git add` trước khi thử đột biến; (12) server TCP giả trong test phải `s.resume()`,
  socket không ai đọc thì không bao giờ thấy bên kia đóng; (13) `pg.Client.end()` chờ server:
  với kết nối có thể treo, huỷ socket (`client.connection.stream.destroy()`).
