[C1] **CHỜ REVIEW (core, C4).** LEV-010 lát L1 (ADR-010 §2.1, §2.8 điểm 1; spec-erasure §5): dấu "đã xoá" của một tổ chức, sổ ghi yêu cầu xoá, và khoá xếp hàng giữa bên ghi nội dung và bên xoá.

## Cho Đức

Khi một khách yêu cầu xoá dữ liệu, hệ thống cần ba thứ nền trước khi viết hàm xoá. PR này làm ba thứ đó, chưa xoá gì:

- **Một dấu "tổ chức này đã bị xoá nội dung"**: một dòng cho mỗi tổ chức, chỉ thêm, không sửa, không xoá được. Khách đọc được dòng của chính mình (biên lai sẽ dùng nó để nói "nội dung đã xoá lúc …"), không đọc được của người khác.
- **Một sổ ghi yêu cầu xoá** cho người vận hành: ai yêu cầu, lý do, bao nhiêu dòng mỗi loại. Sổ chỉ giữ mã băm của e-mail, không giữ e-mail. Không vai trò nào của ứng dụng đọc hay ghi được sổ này.
- **Một khoá xếp hàng** để không có dữ liệu nào "lọt" trong lúc xoá: bên đang ghi dở thì bên xoá chờ nó xong; bên ghi đến sau thì chờ bên xoá xong rồi thấy dấu "đã xoá". Bên xoá không bị các lượt ghi mới chen lên trước mãi.

Các lát sau: L2 (mọi lượt ghi nội dung phải đi qua khoá này), L3 (hàm xoá), L4 (biên lai và các bộ đọc).

## Cho C4

- **Bốn bảng** (migration `0064_erasure_marker`): `org_content_erasures` (`org_id` PK, `erased_at`, `erasure_request_id` FK; RLS đọc `app_org_visible`, không quyền ghi cho role runtime), `erasure_requests` (spec §5; không quyền gì cho role runtime; CHECK: `org_ids` không rỗng, `email_sha256` 64 hex thường, `requested_by`/`reason` qua `kill_switch_note_ok(…, 200)`, `counts` là object), `erasure_gates`, `erasure_holds` (`org_id` PK, không quyền gì). Cả bốn: append-only + không TRUNCATE, RLS bật.
- **Hàng khoá có từ lúc tạo org** (trigger `organizations_erasure_lock_rows` + điền cho org đã có), không tạo ở lần dùng đầu như 0039. Lý do: hàng do một giao dịch chưa commit chèn làm bên xoá và writer mới cùng chờ giao dịch đó (chờ xid) thay vì xếp hàng ở cổng, ai thức trước đi trước. Test "not starved" đỏ với cách tạo ở lần dùng đầu. Thiếu hàng → `internal_error`, không lặng lẽ cho qua.
- **`erasure_pass(org) RETURNS timestamptz`** (writer; L2 gọi từ trigger): cổng `FOR UPDATE` trong khối con bị rollback, rồi hàng giữ `FOR SHARE` tới commit; "đã xoá hay chưa" đọc từ chính hàng giữ lúc khoá (cột `erased`).
- **Mọi mức cô lập đều được pass.** Bản đầu của tôi từ chối ngoài READ COMMITTED, và bộ đầy đủ của L2 bắt được: test đã duyệt của #833 chạy propose dưới REPEATABLE READ. Cách sửa: chèn dòng dấu thì trigger `org_content_erasures_mark_hold` đổi `erasure_holds.erased` false → true (chỉ chiều đó, chỉ khi có dòng dấu; `guard_erasure_hold`). Writer có snapshot cũ khoá một hàng đã đổi sau snapshot → PostgreSQL trả lỗi tuần tự hoá (40001), không bao giờ đi tiếp với snapshot không thấy dấu; thử lại thì thấy dấu (có test cho cả REPEATABLE READ và SERIALIZABLE). Thêm một lợi: dấu chèn mà quên `erasure_lock` vẫn phải chờ writer đang dở (có test).
- **Khác 0039: được pass nhiều lần trong một giao dịch** (một giao dịch ghi nhiều dòng nội dung). Chỉ pass đầu tiên cho mỗi org qua cổng; nó để lại dấu (advisory lock shared mức giao dịch, class `1163018579`, khoá = hash(xid ‖ org)). Pass có dấu bỏ qua cổng nhưng **vẫn lấy lại hàng giữ `FOR SHARE`**. Vì vậy dấu không được tin quá mức đó: phiên tự đặt dấu mà chưa pass vẫn phải chờ bên xoá ở hàng giữ và thấy dấu xoá (có test); nó chỉ tự mất chỗ trong hàng chờ. **Xin nhìn kỹ chỗ này.**
- **`erasure_lock(org)`** (bên xoá; L3 gọi): giữ cổng tới commit, rồi hàng giữ `FOR UPDATE`. Từ chối trong giao dịch đã pass cho org đó (vòng chờ) và ngoài READ COMMITTED (bên xoá đọc sau khi khoá). Chờ có giới hạn bằng `lock_timeout` của người gọi.
- **Không `GRANT EXECUTE` cho ai** (ba hàm). `infra/checks/rls-smoke.ts`: bốn bảng vào danh sách append-only đã duyệt.
- **Thứ tự khoá với kill switch** (đã thống nhất với bạn và C2 trên #278, 7471347493 và 7471471981): erasure trước, kill-switch sau. ADR-010 §2.8 điểm 1 và spec §5 bước 2 sửa trong PR này. Ba điều kiện của bạn thuộc L3 (`erase_account` chưa có ở đây); tôi đã ghi vào `docs/progress/2026-12-07-c1-lev010.md`.
- **Test** `packages/db/test/erasure-gate.pg.test.ts`: 14 ca, hai phiên xen kẽ thật, tenant A/B/C và org riêng cho từng ca khoá. Commit đỏ trước `293a123`. Sau commit đỏ tôi sửa mấy chỗ **trong test của chính lát này**, không nới khẳng định nào: thêm `id` vào các lệnh chèn thô (cột `id` không có mặc định ở DB), `erased_at` đọc qua drizzle là chuỗi, một `rollback` bị xếp sau truy vấn đang chờ khoá; thêm ca "hàng khoá có từ đầu", "writer cùng org không chờ nhau", "dấu theo từng org"; và **thay** ca "pass bị từ chối ngoài READ COMMITTED" bằng ca "snapshot cũ nhận lỗi tuần tự hoá" khi đổi thiết kế như trên (commit `0e55ca0`).
- **19 đột biến, 18 đỏ:** pass bỏ hàng giữ; pass bỏ cổng; pass giữ cổng tới commit; pass có dấu bỏ hàng giữ; không đặt dấu; lock bỏ hàng giữ; lock bỏ cổng; lock không kiểm "đã pass"; lock bỏ kiểm READ COMMITTED; không đổi cờ hàng giữ; hàng giữ cho mọi UPDATE; hàng giữ không đòi dòng dấu; policy `USING (true)`; bỏ trigger tạo hàng khoá; dấu không theo org; bỏ append-only của dấu; cấp SELECT sổ yêu cầu; pass đọc dấu của org khác. Xanh (tương đương): pass bỏ cờ và luôn đọc bảng dấu (cờ chỉ là lối tắt + kiểm nhất quán; lỗi tuần tự hoá đến từ khoá hàng, không từ cờ).
- **Chi phí:** mỗi lần pass đọc `pg_locks` một lần (như `kill_switch_passed`). L2 sẽ gọi cho mỗi dòng nội dung; nếu đo thấy chậm tôi đổi sang dấu khác ở L2.

Self-review: checklist ✅ · tests run

### Handoff

- Ticket: LEV-010 (slice L1 of 4) · ADR-010 §2.1, §2.8 point 1 · spec-erasure §5
- Base SHA: · Head SHA: see the PR head
- Files changed: `packages/db/drizzle/0064_erasure_marker.sql` + `meta/0064_snapshot.json` + `_journal.json`, `packages/db/src/schema.ts`, `packages/db/test/erasure-gate.pg.test.ts` (new, 14 cases), `infra/checks/rls-smoke.ts`, `docs/adr/ADR-010-redacted-receipt.md` (§2.8 point 1), `docs/lev-010/spec-erasure.md` (§5 step 2), `docs/progress/2026-12-07-c1-lev010.md`
- Migrations: `0064_erasure_marker` (four new tables; six functions; triggers on `organizations`, `org_content_erasures` and the four tables; lock rows for the orgs there are)
- Commands run + result: at 81e37c51 (this slice on main of 18:40Z with VAT V2; the later merge of main to d523f1b2 was clean and adds only the merge commits of #858 and #867), PostgreSQL 16 locally: `pnpm lint` ✅ · `pnpm typecheck` ✅ · `pnpm -r --no-bail test`: every package green except the three suites that are always red on PostgreSQL 16 on this machine and are untouched here (`apps/migrate` 7 files, `infra` 4 files, `tests/critical` `migrate-job.test.ts`); no connection error in the log. PostgreSQL 17 is CI.
- Acceptance cases covered: the marker and the record (grants, RLS with tenants A, B, C, append-only, CHECKs); the gate (an erasure waits for a writer under way; a later writer waits and sees the marker; no starvation; a savepoint that is rolled back; a forged mark; two erasures; `lock_timeout`).
- Not covered / open risks: no content table calls `erasure_pass` yet (L2), so nothing is serialised in production by this slice alone; `erase_account` (L3); readers and the receipt (L4).
- Tests assigned to Codex: `tests/adversarial/**`: the runtime role taking the mark's advisory lock exclusively for another session's key (must not stall a pass); 200 concurrent passes of one org with an erasure in the middle.
- Founder questions: none new (open points 2 and 4 of ADR-010 stand).

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
