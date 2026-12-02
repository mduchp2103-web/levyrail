# Bàn giao cuộn – C1 Lõi (Fable) – 2/12/2026, ~18:35 UTC (19:35 Warsaw) — **phiên này DỪNG HẲN** theo #278 7350912115

## 0. CẬP NHẬT 18:35 UTC — đọc trước; **thắng** mọi điểm trái ngược ở các mục dưới (viết lúc 16:15)

- **#627 ĐÃ MERGE** (`f6cc0ca`): migration **0042** khoá tài khoản đã ở `main`. C4 "No blocking
  findings at `8a6e2b7`", carry sang `02bdea3` (chỉ merge `main`), CI xanh. Trong nhánh có hai
  commit của phiên khác theo phép luật 9 của Đức: `8235642` (C4: `kill_switch_state` vào hai danh
  sách của `tests/critical/kill-switch-privileges.test.ts`, C6 đối chiếu) và `c835d0a` (C2: một ca
  mới trong `infra/test/rls-smoke.pg.test.ts`, C4 đối chiếu). Escapes: #638 (C4).
- **Lỗi đã gặp và sửa trong #627 (B1 của C4):** policy RESTRICTIVE ban đầu `actor_kind = 'user'`
  che cả hàng `global` của operator, làm ca "visibility sweep" của rls-smoke đỏ (policy che đúng
  lỗi mà rls-smoke phải bắt). Nay là `scope = 'global' OR actor_kind = 'user'`. Bài học: policy
  RESTRICTIVE mới phải được thử với ca `zz_open` của `infra/test/rls-smoke.pg.test.ts` (PG 17,
  chỉ CI chạy được).
- Việc treo của 0042: **#626** (S2: `LRW02` → 500, cần C3 thêm mã `account_locked`; phần C1 là
  ánh xạ trong `setKillSwitch`), **#640 / #639** (C2: ghim policy RESTRICTIVE trong rls-smoke —
  C4 ghi #640, C2 ghi #639; kiểm số nào là issue thật). Spec §5.3 đã có N1, N2 (#634).
- **#628 (0043, #516) vẫn NHÁP**, base đã đổi sang `main`; nhánh `claude/c1-lev-006-lock-sign-in`
  (head `3e0e90d`) **chưa có** các commit sau `c82f291` của 0042 → trước tiên
  `git merge origin/main`. Việc còn lại như mục 2 dưới (ca ghim cột của `resolve_session`).
- **Số migration kế tiếp: 0043 là của #628; sau đó 0044.**
- GitHub Actions hôm nay có lúc **không tạo run trong ~1 giờ** (17:13–18:11 UTC): thấy
  `total_count 0` thì chờ, không merge khi chưa có CI trên đúng head.
- Bẫy (17): sau khi người duyệt đã ghi "No blocking", **đừng đẩy thêm commit nit** vào PR core:
  mỗi commit là một vòng CI + một lượt đọc phần chênh (phiên này mất ~1 giờ vì 4 dòng N4). Gom
  nit vào PR sau, hoặc đẩy trước khi người duyệt kết luận.
- Không còn PR `core` nào của C1 chờ review. PR mở của C1: chỉ #628 (nháp).

## 1. Đã xong trong phiên (14:00 → 16:15 UTC)

- **#620** merge (`3814b26`): nửa worker của #514 (worker từ chối login database đặc quyền). **#514
  đóng.** Còn #622 (C4: phép kiểm không bắt login là chủ database) và #619 (C2: API dùng chung
  `assertRuntimeLogin` của `packages/db`).
- Docs merge: #621 (bàn giao), #623 (spec lev-005 §1.3, nit của C4), **#624 (spec khoá tài khoản,
  `docs/lev-012/spec.md` §5.3)**.
- Đọc sau merge: #615 (C4), #616 (C6): No blocking, nit đã ghi trên PR. Chưa đọc PR nào của C4/C6
  merge sau 14:30 UTC.
- Quyết định của Đức: **#403 → (b), `post-beta`**; **#369 → hoãn sau beta, `post-beta`, không sửa
  `apps/worker/test/registry.test.ts`** (#278 7350912115); luật 9 cho khoá tài khoản: đồng ý.

## 2. PR đang mở của C1

### #627 — migration **0042** khoá tài khoản (`core`, CHỜ REVIEW C4)

Nhánh `claude/c1-lev-008-account-lock`, head **`c82f291`** (3 commit: `mã`, `60b9006` = chỉ sửa
một dòng test theo luật 9, `c82f291` = test bổ sung sau review). Ở máy: lint + typecheck xanh ở
`60b9006`; `packages/db` 66 file / 528 test xanh ở head. **Chưa chạy ở head:** `apps/api`,
`apps/worker`, `tests/contract`, `infra` — xem CI.

- **F1 CHẶN (CI sẽ đỏ):** `tests/critical/kill-switch-privileges.test.ts` (C4, đã merge) ghim danh
  sách hàm `%kill_switch%` và hàm tenant được chạy. Hàm mới `kill_switch_state(uuid)` (tenant gọi
  được) làm nó đỏ. Cần **C4** thêm vào `FUNCTIONS` và `APP_MAY_RUN`; đó là sửa test đã merge →
  **cần Đức cho phép (luật 9)**, tiền lệ #602. Đã ghi trong mô tả PR và #278. Nếu Đức không cho:
  phương án không cần hàm mới là để operator ghi lý do công khai cố định vào `kill_switches` và
  giữ ghi chú riêng ở một bảng chỉ owner đọc (bỏ policy RESTRICTIVE và `kill_switch_state`) —
  nhưng thêm bảng thì đụng danh sách bảng của `rls-smoke` (vùng Deploy).
- F3 → issue **#626** (`POST /v1/kill-switch` trả 500 cho org bị khoá: `LRW02` chưa ánh xạ, hợp
  đồng thiếu mã `account_locked` → cần C3). Xin C4 ghi "defer to issue #626".
- F4: dòng thêm vào `infra/checks/rls-smoke.ts` (`DEFINER_CALLABLE_REVIEWED`) theo lời dặn của C7
  (#278 7330365979); nhờ C2 xác nhận. Đề xuất chưa mở issue: rls-smoke ghim thêm policy
  RESTRICTIVE `kill_switches_read_user_rows` (nó chỉ kiểm PERMISSIVE).
- `docs/escapes.md` cho dòng test đã sửa: file của C4, đã nhờ trong mô tả PR.
- Hệ quả đã biết (spec §5.3): khách tự bật công tắc → bị khoá → mở khoá thì công tắc đó **tắt**.
  Đã báo Đức; chưa có ý kiến đổi.
- Sau khi C4 "No blocking" + CI xanh: kiểm carry §4, merge, 1 dòng ở #278. **Số migration kế tiếp
  sau khi #627 và #628 vào: 0044.**

### #628 — migration **0043** (#516), **NHÁP**, base = nhánh của #627

Nhánh `claude/c1-lev-006-lock-sign-in`, head `3e0e90d`. Có: `LRS02` ở `sign_in_with_magic_link`
(không tiêu token), cột `locked` ở `find_api_key` và `resolve_session`, `ACCOUNT_LOCKED`,
`VerifiedApiKey.locked?` / `ResolvedSession.locked?` (chỉ có mặt khi `true`, để không đổi object
mà test cũ so sánh), `packages/db/test/lock-sign-in.pg.test.ts` 4/4 xanh.

- **Đỏ một ca đã merge:** `packages/db/test/sessions.pg.test.ts:115` ghim tập cột của
  `resolve_session`. **Hướng nên làm (không cần luật 9):** trả `resolve_session` về nguyên bản
  0030 và thêm hàm riêng cho `locked` (tiền lệ 0032 `session_email`); hàm mới tenant gọi được →
  thêm vào `DEFINER_CALLABLE_REVIEWED` của rls-smoke. Với `find_api_key`: chạy hết bộ test rồi
  mới quyết (chưa thấy ca nào ghim cột).
- Chưa làm: chạy `apps/api`, `apps/worker`, `tests/*`, `infra`; review độc lập opus; checklist;
  bỏ nháp. Sau khi #627 merge: `gh api -X PATCH …/pulls/628 -f base=main`.
- Phần route (`403 account_locked`, `GET /v1/session` `locked`) là của **C2**; mã `account_locked`
  cần **C3** (#626).

## 3. Việc kế tiếp cho phiên C1 mới

1. Đặt `send_later`; `main` xanh?; #278 từ comment `[C1] dừng` của phiên này.
2. #627: CI, F1 (C4 + Đức), review của C4 → sửa/merge.
3. #628: làm nốt theo mục 2, bỏ nháp, chờ C4.
4. #626 phần C1 (ánh xạ `LRW02`) sau khi C3 thêm mã.
5. Đọc sau merge PR của C4/C6 từ 14:30 UTC 2/12 (kiểm nhãn `core` trước).
6. Hoãn sau beta (`post-beta`): #403, #369. Thiết kế #369 đã nghĩ, để khi mở lại: reconcile thiếu
   adapter → `recordReconcile(tx, job, null, now)` (giữ `UNKNOWN`, lịch đọc lại có giới hạn);
   dispatch thiếu adapter → hàm mới gọi `stopBeforeDispatch(…, "INVALIDATED", …, "no_adapter",
job)`; lý do là `freeText` trong receipt nên không đổi hợp đồng; hai ca của
   `registry.test.ts` (dòng 211–219, 228–231) phải đổi → luật 9.

## 4. Bẫy mới của phiên này

- (11) `git checkout <file>` để hoàn tác một đột biến xoá luôn sửa đổi **chưa commit** của file đó:
  `git add` trước khi thử đột biến.
- (12) Server TCP giả trong test phải `s.resume()`: socket không ai đọc không thấy bên kia đóng.
- (13) `pg.Client.end()` chờ server; kết nối có thể treo thì huỷ socket.
- (14) Lệnh nền có giới hạn 10 phút: **không** chạy `pnpm lint && typecheck && test` cả repo cùng
  lúc với subagent review (máy tải nặng, bị dừng giữa chừng). Chạy từng gói, hoặc mỗi nhánh một
  worktree (`pnpm install --frozen-lockfile --prefer-offline` ~3 s) và không chạy song song.
- (15) Test ghim danh sách: `tests/critical/kill-switch-privileges.test.ts` (mọi hàm
  `%kill_switch%`), `packages/db/test/sessions.pg.test.ts:115` (cột của `resolve_session`),
  `packages/db/test/kill-switches.pg.test.ts` ~dòng 300 (grant cột), `infra/checks/rls-smoke.ts`
  (`DEFINER_CALLABLE_REVIEWED`, policy PERMISSIVE của từng bảng). Hàm/cột/policy mới: grep các
  file này **trước** khi thiết kế.
- (16) Policy `AS RESTRICTIVE` không bị rls-smoke kiểm hình dạng (nó chỉ đọc PERMISSIVE).
- Phiên này được hệ thống giao nhánh `claude/friendly-edison-ffikxy`; C1 vẫn đẩy `claude/c1-…`
  theo luật 15.
