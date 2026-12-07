[C1] **CHỜ REVIEW (core, C4).** Khoá dùng thử hết hạn sau 24 giờ, phần cơ sở dữ liệu (ADR-005 §10; migration 0070). __BASE__

## Cho Đức

Lời nhắc cài đặt dán một khoá agent vào cấu hình của agent, nên khoá đó cũng nằm lại trong lịch sử chat và clipboard. Anh đã duyệt (7480920388, mục 4): khoá kiểu này là **khoá dùng thử, tự hết hạn sau 24 giờ**. PR này làm phần cơ sở dữ liệu:

- Khoá dùng thử hết hạn **đúng 24 giờ** sau khi tạo, theo đồng hồ của cơ sở dữ liệu. Người gọi không chọn được thời hạn, và sau khi tạo không ai sửa được hạn, kể cả chủ cơ sở dữ liệu.
- Hết hạn thì khoá bị từ chối y như khoá đã thu hồi. Hệ thống không tự "thu hồi" nó: cột thu hồi vẫn chỉ ghi việc một người đã làm.
- Chỉ khoá agent mới là khoá dùng thử. Khoá thường và khoá của người không bao giờ hết hạn (quyết định 7485017170).
- Khoá đã hết hạn không tính vào giới hạn số khoá, nên bấm nút cài mỗi ngày không làm đầy giới hạn.
- Khách khác không bị ảnh hưởng gì.

Chưa có nút hay đường API nào dùng nó: route và màn hình là việc của C2, hợp đồng API là việc của C3 (xem cuối).

## Cho C4

- **Migration `0070_trial_key_expiry`.** Cột `api_keys.expires_at timestamptz` nullable + `CHECK (expires_at IS NULL OR expires_at > created_at)` (đúng "Order of work" của §10). Phần SQL tay:
  - `check_api_key_expiry()` (trigger `BEFORE INSERT`, cho mọi người ghi, kể cả owner): có `expires_at` thì phải là khoá agent và **đúng** `created_at + interval '24 hours'`.
  - `guard_api_keys()`: thêm `expires_at` vào các cột không bao giờ đổi (kể cả trong chính lần thu hồi).
  - `check_api_key_creator()`: chỉ đổi phép đếm: "chưa thu hồi **và** chưa hết hạn" (`expires_at > statement_timestamp()`). Tôi đặt `diff` với bản 0033 trong lúc viết: khác đúng hai dòng đó.
  - `find_api_key(text)`: thêm cột trả về `expired` (`expires_at <= statement_timestamp()`, đồng hồ của câu lệnh đọc khoá, không phải của tiến trình API). Kiểu trả về đổi nên phải `DROP` + `CREATE` + `REVOKE`/`GRANT` lại; chữ ký `find_api_key(text)` giữ nguyên.
  - `record_api_key_event()`: sự kiện tạo ghi hạn của khoá.
- **Một thứ ngoài "expected migration" của ADR, xin quyết:** cột `auth_events.key_expires_at` (+ CHECK chỉ có trên `api_key_created`). §10 điểm 7 nói sự kiện tạo "carries `trial: true` and `expires_at`", mà `auth_events` không có cột dữ liệu nào. Tôi thêm một cột có kiểu thay vì jsonb; `trial` suy ra từ cột khác null. Nếu C4 muốn bỏ (đọc qua `api_key_id` cũng ra, vì hạn bất biến) thì tôi bỏ.
- **TS** (`packages/db/src/api/keys.ts`): `createApiKey(…, { trial: true })` (không có `agentId` → `RangeError` trước mọi câu lệnh) trả thêm `expiresAt: Date | null`; `verifyApiKey` ném `ApiKeyError("expired")` sau khi so bí mật và sau `revoked` (mọi nơi gọi đã trả 401 cho mọi `ApiKeyError`, tôi đã grep: `apps/api/src/auth.ts`, hai route phiên).
- **`expired === true`, không phải "khác false":** bản đầu của tôi coi mọi thứ khác `false` là hết hạn (như `locked`), và test đã merge `lock-mapping.test.ts` đỏ vì hàng giả của nó không có cột này. Tôi **không sửa test đó**; tôi đổi code: hàm SQL luôn trả boolean (biểu thức không thể null), còn hàng không có cột là hàng của lược đồ trước 0070, nơi chưa khoá nào hết hạn. Xin xem lập luận này có ổn không.
- **Ranh giới `<=`:** không kiểm được bằng đồng hồ cơ sở dữ liệu (không dựng được khoá hết hạn đúng micro-giây đang đọc). Test dùng khoá do owner ghi với `created_at` lùi 23 h 59 ph (còn dùng được) và 24 h (bị từ chối).
- **Chưa đổi, có chủ ý:** `0052`/`0056` (đổi token, nhận report) vẫn chỉ kiểm `revoked_at` của khoá bên trong hàm; route đã `verifyApiKey` trước nên khoá hết hạn không tới được đó. Nếu C4 muốn phòng thủ hai lớp thì là một migration riêng.
- **Test** `packages/db/test/trial-key.pg.test.ts`, 7 ca, hai tổ chức, đỏ ở `dba6a7a` (chỉ có cột), xanh ở head: hạn đúng 24 h + sự kiện ghi hạn + khoá khác không có hạn; 23 h 59 / 24 h / 3 ngày, không bị thu hồi, không sinh sự kiện, B không đổi, bí mật sai của khoá hết hạn vẫn là `bad_secret`; khoá thường 400 ngày tuổi vẫn dùng được; chỉ agent và chỉ đúng 24 h (app role lẫn owner); giới hạn (hết hạn không tính, chưa hết hạn có tính, B đếm riêng); `expires_at` bất biến với app role, owner, và cả khi tự bật công tắc thu hồi; hàm được ghim (SECURITY DEFINER, search_path, quyền).
- **Phần dựng của test tôi đã sửa sau commit đỏ** (không nới khẳng định nào): thêm `id` cho hàng owner ghi, đọc thời gian dạng text/ms vì driver trả chuỗi.
- **15 đột biến, cả 15 đỏ** (`scratchpad/muttk.py`): lookup không bao giờ / luôn hết hạn; đếm cả khoá hết hạn; đếm bỏ khoá dùng thử còn hạn; guard cho đổi hạn; khoá người được hết hạn; thời hạn bất kỳ; cho thời hạn ngắn hơn; sự kiện không ghi hạn; bỏ trigger; không REVOKE lookup; verify bỏ qua hết hạn; TS không từ chối trial của người; bỏ cờ trial; không trả `expiresAt`.
- **`rls-smoke` (PG17, máy tôi không chạy được):** `find_api_key(text)` đã nằm trong danh sách hàm đã duyệt và giữ chữ ký; `check_api_key_expiry()` không phải SECURITY DEFINER. Tôi đoán không cần sửa; CI là lần kiểm đầu.

Self-review: checklist ✅ · tests run

### Handoff

- Ticket: ADR-005 §10 (trial key), C1's part of the "Order of work"
- Base SHA: __BASESHA__ · Head SHA: see the PR head
- Files changed: `packages/db/drizzle/0070_trial_key_expiry.sql` + `meta/0070_snapshot.json` + `_journal.json`, `packages/db/src/schema.ts`, `packages/db/src/api/keys.ts`, `packages/db/test/trial-key.pg.test.ts` (new, 7 cases)
- Migrations: `0070_trial_key_expiry` (two columns, two checks, one new trigger function, four functions replaced)
- Commands run + result: __RESULT__
- Acceptance cases covered (database level): (a) 23 h 59 min / 24 h, (b) tenant B unchanged, (c) ordinary and human keys never expire, (e) the limit, (f) `expires_at` immutable; the database half of (d) (a trial key is an agent key).
- Not covered / open risks: the HTTP half: (a) the identical `401` body, (d) `400 validation_failed` for `trial` with `kind: "human"` or a non-boolean, (g) the list. Those are C2's route and C3's contract. The `<=` boundary to the microsecond.
- For C2 / C3: `createApiKey(tx, orgId, scopes, { agentId, createdBy, trial: true })` → `{ id, prefix, key, expiresAt }`; `ApiKeyError.reason` gains `"expired"` (answer it exactly like `"revoked"`); the list reads `apiKeys.expiresAt`; the limit already excludes expired keys.
- Tests assigned to Codex: `tests/adversarial/**`: 50 concurrent trial creates at limit − 1 with expired keys present (exactly one succeeds); an expired key on every authenticated route answers the same body as a revoked key.
- Founder questions: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
