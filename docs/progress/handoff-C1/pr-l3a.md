[C1] **CHỜ REVIEW (core, C4), sau PR L2b.** LEV-010 lát L3a (ADR-010 §2.1, §2.3; spec-erasure §4): danh mục cột nội dung, ngoại lệ hẹp của "chỉ-thêm", và hàm thay nội dung. __BASE__

## Cho Đức

Các sổ của Levyrail không cho sửa hay xoá dòng nào. Để xoá dữ liệu của một khách theo yêu cầu, cần đúng **một** ngoại lệ, và PR này làm ngoại lệ đó thật hẹp:

- Có một danh sách cố định ghi rõ cột nào là "nội dung của khách". Chỉ những cột đó được đổi, và chỉ được đổi thành chữ cố định "đã xoá". Số tiền, trạng thái, mã băm, thời điểm: không đổi được.
- Chỉ đổi được ở tổ chức đã có dấu "đã xoá" (PR L1), và chỉ bên trong hàm xoá. Vai trò của ứng dụng không đổi được gì, kể cả khi cố bật công tắc nội bộ.
- Khách khác không bị đụng tới: test so từng dòng của khách B trước và sau.

Chưa có hàm `erase_account` cho người vận hành (lát L3b); PR này là "cái máy" bên trong nó.

## Cho C4

- **Khác spec §4 cũ, đã sửa spec trong PR này:** không thay trigger từng bảng bằng guard mới. Ngoại lệ nằm trong chính `reject_append_only_change()` (0002, `CREATE OR REPLACE`). Lý do: `infra/checks/rls-smoke.ts` (chạy lúc deploy) nhận bảng chỉ-thêm bằng tên hàm này; giữ một guard chung cho mọi sổ. Với bảng không có dòng trong danh mục, với DELETE và TRUNCATE: hành vi, thông điệp và SQLSTATE như cũ. **Xin nhìn kỹ:** hàm này giờ có `SET search_path` và gọi `erasure_change_ok` chỉ khi `TG_LEVEL = 'ROW'`, `TG_OP = 'UPDATE'` và cấu hình `levyrail.erasure` = `on`.
- **Bảng `erasure_columns(tbl, col, kind, pos)`** (migration `0067_erasure_redact`; chỉ-thêm, RLS bật, không GRANT; vào danh sách đã duyệt của rls-smoke): một nguồn cho cả guard và `erasure_redact`. 19 cột của 16 bảng: `action_events(reason, data)`, `cost_events(reason, data)`, `action_snapshots(content)`, `verification_results(evidence)`, `execution_reports(usage_result)`, `action_observations(evidence)`, `cost_alerts(data)`, `policies(document)`, `wallet_limit_events(before, after)`, `vat_info_blocks(block)`, `outbox_deliveries(error)`, `outbox_events(event)`, `kill_switches(reason)`, `users(display_name)`, `action_agents(name)`, `cms_sites(base_url)`.
- **Điều kiện cho một UPDATE đi qua** (tất cả): cấu hình bật; **có dòng dấu của org của dòng** (cấu hình ai cũng `SET` được, nên tự nó không mở gì); mọi cột ngoài danh mục không đổi; mỗi cột nội dung hoặc không đổi, hoặc (nếu đang có giá trị) bằng đúng tombstone của nó. NULL giữ NULL. Không role runtime nào có quyền UPDATE trên 16 bảng này (đã kiểm trên DB).
- **Bốn tombstone không phải dạng chung, vì ràng buộc có sẵn (ADR-010 §2.1 sửa trong PR này; cần bạn đồng ý):** `action_agents.name` (UNIQUE theo org) → `erased:<id>`; `cms_sites.base_url` (UNIQUE theo org + CHECK https) → `https://erased.invalid/<id>`; `users.display_name` → `Erased account` (spec §3); `outbox_events.event` → `{erased:true, id, type}` như guard của L2b.
- **`erasure_redact(org) RETURNS TABLE(tbl, rows)`** (SECURITY DEFINER, không GRANT; `erase_account` của L3b gọi sau khi khoá và chèn dấu): không có dấu → lỗi; bật cấu hình, UPDATE động từng bảng trong danh mục (chỉ dòng còn giá trị khác tombstone), tắt cấu hình. `kill_switches.reason`: chỉ dòng `actor_kind = 'user'`. Chạy lại: 0 dòng.
- **Đề xuất, cần bạn trả lời:** `cms_drafts.post_id` **giữ** (CHECK chỉ số + UNIQUE(site, post); là số bài của một site mà URL đã bị thay, không phải văn bản của khách); spec §3 gọi hai bảng outbox là "sửa được" trong khi chúng chỉ-thêm (sửa chữ ở L3b).
- **Test** `packages/db/test/erasure-redact.pg.test.ts`, 5 ca, commit đỏ `4198923`. **Sau commit đỏ tôi viết lại ca đầu (danh mục)** vì đổi thiết kế từ "trigger riêng từng bảng" sang "bảng danh mục" trước khi viết migration; bốn ca hành vi không đổi. Đây là test của chính lát này, chưa ai duyệt.
- **Đột biến:** 17 đột biến, cả 17 đỏ (guard không cần dấu / dấu của org bất kỳ / không cần cấu hình / cột khác tự do / giá trị bất kỳ / NULL thành tombstone; redact không cần dấu / để cấu hình bật / thay cả lý do của operator / đếm cả dòng không đổi; không REVOKE hàm; danh mục đọc được / không chỉ-thêm / thiếu một cột; tên agent dạng chung; event mất `type`; tombstone text cho jsonb). "NULL thành tombstone" ban đầu xanh → thêm khẳng định cho ba cột nullable (`outbox_deliveries.error`, `action_events.reason`, `wallet_limit_events.before`).

Self-review: checklist ✅ · tests run

### Handoff

- Ticket: LEV-010 (slice L3a) · ADR-010 §2.1, §2.3 · spec-erasure §4
- Base SHA: head of the L2b PR · Head SHA: see the PR head
- Files changed: `packages/db/drizzle/0067_erasure_redact.sql` + `meta/0067_snapshot.json` + `_journal.json`, `packages/db/src/schema.ts`, `packages/db/test/erasure-redact.pg.test.ts` (new, 5 cases), `infra/checks/rls-smoke.ts`, `docs/adr/ADR-010-redacted-receipt.md` (§2.1, §2.3), `docs/lev-010/spec-erasure.md` (§4), `docs/progress/2026-12-07-c1-lev010.md`
- Migrations: `0067_erasure_redact` (one table with 19 rows; three new functions; `reject_append_only_change()` replaced)
- Commands run + result: at 47a09e3 (the head adds one assertion to the slice's own test), PostgreSQL 16 locally: `pnpm lint` ✅ · `pnpm typecheck` ✅ · `pnpm -r --no-bail test`: every package green (db 740, api 654, worker 171, tests/contract 577, tests/critical 120, tests/adversarial 32) except the three suites that are always red on PostgreSQL 16 on this machine and are untouched here (`apps/migrate` 7 files, `infra` 4 files, `tests/critical` `migrate-job.test.ts`). PostgreSQL 17 is CI.
- Acceptance cases covered: the exception (refused without the setting, without the marker, for another column, for a value that is not the tombstone, for the runtime role); `erasure_redact` on tenant A with tenant B unchanged bit for bit; hashes, sequence numbers and amounts unchanged; idempotent second run.
- Not covered / open risks: `erase_account` and the mutable, identity, sign-in, credential, connector, wallet-limit and vault classes (L3b); the completeness test over every table with `org_id` (L3b); readers and the receipt (L4).
- Tests assigned to Codex: `tests/adversarial/**`: the runtime role with `SET levyrail.erasure = on` against every ledger of an erased and of a live org; an owner UPDATE that tombstones one column and changes `seq` in the same statement.
- Founder questions: none new.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
