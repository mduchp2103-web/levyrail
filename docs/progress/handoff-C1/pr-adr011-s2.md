[C1] **CHỜ REVIEW (core, C4).** ADR-011 lát 2: đăng nhập Google/GitHub ở tầng cơ sở dữ liệu (migration 0072). __BASE__

## Cho Đức

Đây là phần "kho dữ liệu" của nút "Đăng nhập bằng Google / GitHub" (chưa có nút, chưa có route: đó là lát 3 của C3).

- Hệ thống nhớ **ai là ai theo mã người dùng của Google/GitHub**, không theo e-mail (e-mail có thể đổi chủ).
- Người đã có tài khoản bằng magic link, đăng nhập Google cùng e-mail đã xác minh → vẫn là một tài khoản.
- Mỗi lượt đăng nhập chỉ dùng được **một lần** và chỉ hoàn tất được **trong đúng trình duyệt đã bắt đầu**: kẻ khác có lấy được đường dẫn cũng không vào được và không phá được lượt đó.
- Một e-mail đã gắn một tài khoản GitHub thì tài khoản GitHub thứ hai dùng cùng e-mail bị từ chối (chống chiếm tài khoản).
- Tài khoản bị khoá vẫn không vào được. Xoá tài khoản (LEV-010) xoá luôn các liên kết này.
- Không lưu token nào của Google/GitHub. Magic link cũ chạy y như trước.

## Cho C4

Giao diện đúng như đã đăng (#278 7495867956) và ba điều bạn nêu ở 7496136942.

- **Bảng** (drizzle sinh): `user_identities` (unique `(provider, subject)` và `(person_id, provider)`), `oauth_flows` (CHECK theo `purpose`; cột connect để dành cho lát 6, lát này chỉ ghi dòng `login`), ba cột `identity_provider` / `identity_subject` / `binding_hash` trên `magic_link_tokens` (CHECK: cả ba hoặc không cái nào; token mang identity sống ≤ 60 s). Hai bảng mới: RLS bật, không policy, không grant cho vai trò chạy nào (như `sessions`).
- **`oauth_begin_login` / `oauth_complete_login`**: chỉ `levyrail_auth`. `complete` tiêu flow bằng đúng một `UPDATE … WHERE consumed_at IS NULL AND expires_at > now AND purpose = 'login' AND provider = $2` (flow `github` không khớp khi gọi là `google` và **không bị tiêu**), rồi kiểm subject thứ hai (§2.3) → `identity_conflict` (flow đã tiêu, không token), rồi ghi token 60 s. Không tạo người, không tạo phiên. E-mail sai dạng bị CHECK của bảng token từ chối → cả câu lệnh lùi, flow còn nguyên.
- **`sign_in_with_magic_link`**: thêm tham số thứ 8 `p_binding_hash text DEFAULT NULL` → phải `DROP` bản 7 tham số, `CREATE`, `REVOKE`/`GRANT` lại. Thân = bản 0043 + ba khối có ghi chú `0072`: (1) so binding **ngay trong câu `UPDATE` tiêu token**, trước mọi ghi `people` / `user_identities`; thiếu/sai → không dòng nào, token không bị tiêu; (2) identity đã biết → người đó, e-mail của provider bị bỏ qua; (3) identity mới → gắn vào người của e-mail đã xác minh (cũ hoặc vừa tạo). Không gắn được (subject thứ hai của cùng provider, hoặc subject vừa thành của người khác trong lúc chạy) → SQLSTATE `LRS03`, cả câu lệnh lùi (không phiên, không tài khoản, token còn nguyên), wrapper TS trả `null`.
- **`consume_magic_link`** không bao giờ trả token mang identity; **`create_magic_link`** chỉ đếm link gửi qua e-mail (không thì 3 lần đăng nhập Google/giờ khoá magic link của chính người đó).
- **`erasure_apply`** (thân 0068 + một khối): xoá `oauth_flows` của các org, xoá `user_identities` của người, và xoá cả token một-lần mang identity của người đó dù e-mail khác (§2.3 quy tắc 1). Hai khoá đếm mới: `oauth_flows_deleted`, `user_identities_deleted`.
- **TS**: `packages/db/src/auth/oauth.ts` (mới), `bindingHash?` trong `SignInInput`, `AUTH_ROLE_FUNCTIONS` +2 và chữ ký mới của sign-in.

**Test đã merge bị đổi (luật 9, xin bạn xem kỹ):**
1. `packages/db/test/magic-links.pg.test.ts`: danh sách hàm `levyrail_auth` gọi được, từ 3 thành 5 và chữ ký 8 tham số. ADR-011 §2.4 đổi luật này ("two more functions"); không nới khẳng định nào khác.
2. `packages/db/test/erase-account.pg.test.ts`: `HANDLED` thêm `oauth_flows` (ADR-011 §2.9 yêu cầu); fixture mỗi tài khoản thêm một identity, một token mang identity dưới e-mail khác và một flow connect trỏ vào phiên; kỳ vọng đếm `magic_links_deleted` 1 → 2 (vì fixture thêm một token) và hai khoá mới; thêm khẳng định test 11 (của A không còn gì, của B còn đủ).

**Test mới** `packages/db/test/oauth-login.pg.test.ts`, 14 ca, đỏ trước (hàm chưa có): test 2 (state lạ / hết hạn / đã dùng / khác provider; 6 callback song song × 5 vòng → đúng một `minted`), test 7 (quyền), nửa DB của test 4, 5, 6; đua "subject thành của người khác khi đang đăng nhập lần đầu" bằng giao dịch giữ khoá.

**Đột biến: 20, đỏ 19.** Cái còn xanh là tương đương: bỏ `RAISE` trong nhánh `unique_violation` thì câu kiểm `v_linked IS DISTINCT FROM v_person` ngay sau vẫn ném `LRS03`.

**Chưa làm, xin ý kiến:**
- Dọn `oauth_flows` 24 giờ sau hết hạn (ADR §2.1) chưa có: phải đổi `auth_housekeeping`; tôi để lát sau. Dòng `login` chỉ có hash và HMAC của IP.
- **`oauth_flows.session_id` không có khoá ngoại** (khác bản nháp đầu): bộ đầy đủ ở `284c6d7` đỏ `sessions.pg.test.ts` (test đã merge: `truncate sessions` phải trả lỗi chỉ-thêm, khoá ngoại làm nó trả lỗi khác) và khoá ngoại còn chặn việc dọn phiên cũ. Sửa bằng code ở `f153cb2`, không sửa test; lát 6 kiểm phiên còn sống ngay trong câu lệnh hoàn tất flow (ADR §2.5).
- Notion connect không có `host` (CHECK đã viết vậy); lát 6 xác nhận.

Self-review: checklist ✅ · tests run

### Handoff

- Ticket: ADR-011 slice 2 (issue #812)
- Base SHA: __BASESHA__ · Head SHA: see the PR head
- Files changed: `packages/db/drizzle/0072_oauth_identities.sql` + `meta/0072_snapshot.json` + `_journal.json`, `packages/db/src/schema.ts`, `packages/db/src/auth/{oauth,magic-links,auth-role-functions,index}.ts`, `packages/db/test/oauth-login.pg.test.ts` (new, 14 cases), `packages/db/test/{erase-account,magic-links}.pg.test.ts`, `docs/lev-010/spec-erasure.md` §3
- Migrations: `0072_oauth_identities` (two tables, three columns, two new functions, four replaced)
- Commands run + result: at f153cb21, PostgreSQL 16 locally: `pnpm lint` ✅ · `pnpm typecheck` ✅ · `pnpm -r --no-bail test`: every package green (db 772, api 685, worker 174) except the three suites that are always red on PostgreSQL 16 on this machine and are untouched here (`apps/migrate` 7 files, `infra` 4 files, `tests/critical` `migrate-job.test.ts`); ECONNREFUSED 0. PostgreSQL 17 is CI.
- Acceptance cases covered: ADR-011 §5 tests 2, 7, 11 at the database; the database half of 4, 5, 6; two tenants throughout.
- Not covered / open risks: routes, cookies, provider calls (slice 3, C3); retention of `oauth_flows`; connect (slice 6).
- Tests assigned to Codex: `tests/adversarial/**`: a one-time token replayed from another browser never yields a session; a callback replay never mints twice.
- Founder questions: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw36d7skx4u9UXkZs6b
