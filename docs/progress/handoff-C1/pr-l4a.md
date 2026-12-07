[C1] **CHỜ REVIEW (core, C4), sau PR L3b.** LEV-010 lát L4a (ADR-010 §2.4 điểm 1): mọi đường đọc nội dung snapshot để hành động đều dừng ở dấu "đã xoá". __BASE__

## Cho Đức

Sau khi dữ liệu của một khách bị xoá, không được có việc nào của khách đó còn chạy ra ngoài. Hàm xoá (PR trước) đã từ chối khi còn việc dở; PR này là lớp bảo vệ thứ hai, độc lập: nếu vì lý do nào đó vẫn còn một việc trong hàng đợi thì worker **dừng ngay khi thấy dấu "đã xoá"**:

- Việc chưa chạy: bị huỷ với lý do ghi rõ "nội dung đã xoá"; không đọc, không ghi gì lên site của khách.
- Việc chưa rõ kết quả: giữ nguyên "chưa rõ" để người xem tay; hệ thống không đoán, không gửi lại.
- Việc chờ kiểm chứng: không kiểm, không ghi kết quả mới.

Test đỏ đầu tiên cho thấy trước PR này worker vẫn xuất bản bài của một tổ chức đã có dấu xoá. Khách khác không bị ảnh hưởng.

## Cho C4

- **`contentErasedAt(db, org)`** (`packages/db/src/actions/erasure.ts`): đọc `org_content_erasures` (dấu là dòng, không phải giá trị; RLS cho tenant đọc dòng của mình).
- **Dispatch:** `beginDispatchWith…` trả `stopped` / `INVALIDATED` lý do `content_erased`, **trước** khi đọc nháp. Worker `runDispatch`: thấy dấu thì gọi `beginDispatch` với một reader không bao giờ được gọi (ném lỗi nếu bị gọi), nên không có lần đọc CMS nào.
- **Reconcile** (`recordReconcile` + `runReconcile`): không đọc ra ngoài, job xong, giữ `UNKNOWN`, không hẹn job tiếp (`manual_check`). Không bao giờ thành `FAILED`/`SUCCEEDED` (luật 5).
- **Observe** (`runObserve`): `record(null)` như khi không quan sát được.
- **Verify** (`runVerify`, cả generic): `endVerifyOfErased` (kiểm claim, kết thúc job), không đọc, không ghi `verification_results`; `verification_status` giữ nguyên. Chỉ kiểm claim khi org đã xoá: job giả của tenant khác vẫn kết thúc `skipped` như trước (`verify-http-run.pg.test.ts` của bộ sẵn có bắt được bản đầu của tôi; sửa sản phẩm, không sửa test).
- **Migration `0069_erasure_system_reason`:** `erasure_guard` (0065) giữ nguyên giá trị đúng bằng chữ `content_erased` (ADR-010 §2.5: sự kiện sau khi xoá mang lý do của hệ thống và được hiện). Khách gửi đúng chữ đó thì không lưu được gì của riêng họ. **Xin nhìn kỹ:** ngoại lệ áp cho mọi cột tombstone, không riêng `action_events.reason`.
- **Test** `apps/worker/test/erased-readers.pg.test.ts`, 3 ca, đỏ trước `f6c32d9`; bốn tenant (ba bị xoá, mỗi đường một tenant, và B đi tiếp): đếm số lần đọc/ghi CMS. Dấu do owner chèn (`erasure_lock` + dòng dấu) trong khi job còn trong hàng, vì `erase_account` từ chối trường hợp đó.
- **9 đột biến, cả 9 đỏ** (bỏ kiểm ở dispatch; lý do khác; worker vẫn đọc nháp; reconcile vẫn đọc; reconcile kết luận; verify vẫn chạy; job verify không kết thúc; guard thay cả lý do hệ thống; `contentErasedAt` luôn null).
- **Chưa phủ bằng test:** nhánh observe của action generic đã xoá (một dòng điều kiện trong `runObserve`); `propose`/`decide` cho org đã xoá (đã bị khoá tài khoản và guard `refuse` của L2a chặn). Receipt là lát L4b.

Self-review: checklist ✅ · tests run

### Handoff

- Ticket: LEV-010 (slice L4a) · ADR-010 §2.4 point 1, §2.5
- Base SHA: head of the L3b PR · Head SHA: see the PR head
- Files changed: `packages/db/src/actions/erasure.ts` (new), `packages/db/src/actions/{dispatch,index}.ts`, `packages/db/src/jobs/outcome.ts`, `packages/db/src/verify/record.ts`, `apps/worker/src/{run,observe}.ts`, `apps/worker/src/verify/run.ts`, `packages/db/drizzle/0069_erasure_system_reason.sql` + snapshot + journal, `apps/worker/test/erased-readers.pg.test.ts` (new, 3 cases), `docs/progress/2026-12-07-c1-lev010.md`
- Migrations: `0069_erasure_system_reason` (one function replaced)
- Commands run + result: PostgreSQL 16 locally. Full run at ac76210: every package green (db 748, api 654, tests/contract and the rest as before) except `apps/worker` 1 failed (`verify-http-run.pg.test.ts`, fixed in the next commit) and the three suites that are always red on PostgreSQL 16 on this machine (`apps/migrate` 7 files, `infra` 4 files, `tests/critical` `migrate-job.test.ts`). At the head: `pnpm lint` ✅ · `pnpm typecheck` ✅ · `apps/worker` 174/174 · the db action and erasure tests green. PostgreSQL 17 is CI.
- Acceptance cases covered: ADR-010 §2.4 point 1 for dispatch, reconcile and verify of a cms_post action, two tenants per case.
- Not covered / open risks: listed above; the receipt (L4b); the question for `docs/review-checklist.md` ("does a new reader of snapshot content check the marker?") is proposed to C4 by issue.
- Tests assigned to Codex: `tests/adversarial/**`: the marker inserted between the worker's read and its record for each of the four job kinds (the record must store only tombstones or nothing).
- Founder questions: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
