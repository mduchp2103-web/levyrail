[C1] **CHỜ REVIEW (core, C4).** LEV-010 lát L4b (ADR-010 §2.5): biên nhận của một tổ chức đã bị xoá nội dung. Base = `main` (L4a #886 đã merge, `a516afce`).

## Cho Đức

Sau khi dữ liệu của một khách bị xoá, biên nhận của từng việc **vẫn mở được** và vẫn chứng minh được chuyện gì đã xảy ra, nhưng không còn chữ nào của khách:

- Còn nguyên: việc gì, lúc nào, ai duyệt (mã người, không phải tên), đã chạy và kết thúc thế nào, đã kiểm những gì và kết quả, chi phí, và mã băm của nội dung.
- Mất: nội dung bài, lý do người dùng gõ, bằng chứng chi tiết của lần kiểm, tên người duyệt. Chỗ đó là "trống", kèm thời điểm xoá; biên nhận không bao giờ hiện chữ "erased" như thể đó là nội dung thật.
- Dấu "đã xoá" là một dòng riêng trong cơ sở dữ liệu, không suy ra từ giá trị: một khách tình cờ gõ đúng chữ "erased" không bị coi là đã xoá.
- Khách khác: biên nhận không đổi gì.

Đây là lát cuối của chuỗi xoá dữ liệu (L1 → L4b). Việc đổi địa chỉ ví thành mã băm khi xoá (quyết định 7485017170) là lát L5 riêng, làm sau.

## Cho C4

- **`apps/api/src/receipt-json.ts` `buildReceipt`**: đọc `contentErasedAt(tx, orgId)` (dấu là dòng). Khi có dấu: `snapshot.content: null`, `snapshot.erased_at`; mỗi kết quả kiểm chứng chỉ còn `result_id`, `check`, `result`, `checked_at`, `evidence: null` (không dựng evidence có kiểu từ tombstone); `approver.display_name: null`; `reason` của một event là `null` khi `recorded_at <= erased_at` **hoặc** giá trị là tombstone text `erased`; lý do do hệ thống ghi sau khi xoá (`content_erased`) vẫn hiện.
- **Ba thứ builder từng đọc từ `data` của event, nay mất cùng nó** (ADR-010 §2.5 "As built", thêm trong PR này):
  1. Event kiểm chứng trích những dòng kết quả nào → lấy các dòng của **lần chạy mới nhất** (`recorded_at` lớn nhất của action; một lần chạy ghi các dòng trong một transaction). **Xin nhìn kỹ lập luận "cùng một tập".**
  2. `outcome` của attempt → đọc từ chuyển trạng thái còn giữ: event `source = dispatch` rời `DISPATCHING` sang `SUCCEEDED`/`FAILED`/`UNKNOWN`; chỉ khi không còn outcome nào đọc được và có dấu xoá. Đây cũng là điều hợp đồng của C3 (#850) phát lại; thiếu nó thì biên nhận của tổ chức đã xoá trả 500.
  3. Lý do `policy_unreadable` của một DENY: không hiện.
- **`packages/db/src/actions/receipt.ts` `readReceipt`** (đường đọc nội bộ): cùng quy tắc cho `snapshot` và `reason`.
- **Chỗ duy nhất so sánh giá trị** là `e.reason === "erased"` cho event **sau** dấu, theo hướng hiện ít đi; dấu xoá không bao giờ suy từ giá trị (ca 1: tổ chức B ghi đúng những chữ của tombstone và biên nhận B vẫn hiện chúng).
- **Test** `apps/api/test/receipt-erased.test.ts`, 3 ca, hai tổ chức, hai site: (1) biên nhận VERIFIED của A trước và sau khi xoá: khối `execution` **giữ nguyên từng byte**, nội dung/evidence/lý do/tên thành null, B không đổi và giá trị "trông như tombstone" của B vẫn hiện; (2) event đến sau dấu: lý do hệ thống hiện, tombstone ẩn; (3) **chỉ có dấu, chưa redact** (`erase(org, false)`): biên nhận đã ẩn hết, tức builder không dựa vào việc dữ liệu đã bị ghi đè.
- **Nói thẳng về test:** hai kỳ vọng trong ca 1 và 2 của **chính nhánh này (chưa merge)** đã được tôi sửa sau khi gộp #850: bản đầu chờ `outcome: null` sau khi xoá và một thứ tự lý do sai; hợp đồng của C3 từ chối `outcome: null` cho attempt có event dispatch, nên đúng là outcome phải giữ. Không test nào đã merge bị đổi.
- **11 đột biến trên `receipt-json.ts`, cả 11 đỏ**: bỏ qua dấu; content trả giá trị lưu; `erased_at` luôn null; giữ `display_name`; hiện lý do có trước khi xoá; ẩn cả lý do hệ thống; so `occurred_at` thay `recorded_at`; suy outcome từ event sai; không suy outcome; không lọc theo lần chạy mới nhất; dựng evidence từ giá trị lưu. `readReceipt` (đường nội bộ) **chưa** có đột biến riêng.
- **Chưa phủ, biết rõ:** biên nhận đã xoá của action `generic` và `delegated` (chỉ có ca WordPress managed); khối `x402` và `vat` của biên nhận đã xoá (builder chưa có nhánh riêng cho chúng: chúng đọc cột có kiểu và `vat_info_blocks.block`, bảng sau đã có gác ghi ở L2a nhưng chưa có ca đọc); `receipt.html`. Tôi đề nghị thành issue gắn LEV-010, làm cùng L5.

Self-review: checklist ✅ · tests run

### Handoff

- Ticket: LEV-010 (slice L4b) · ADR-010 §2.5 (+ "As built" paragraph in this PR) · spec-erasure §5
- Base SHA: a516afce (main) · Head SHA: see the PR head
- Files changed: `apps/api/src/receipt-json.ts`, `packages/db/src/actions/receipt.ts`, `apps/api/test/receipt-erased.test.ts` (new, 3 cases), `docs/adr/ADR-010-redacted-receipt.md`, `docs/progress/2026-12-07-c1-lev010.md`
- Migrations: none
- Commands run + result: at a312abfd (before the merge of today's main), PostgreSQL 16 locally: `pnpm lint` ✅ · `pnpm typecheck` ✅ · `pnpm -r --no-bail test`: every package green except the three suites that are always red on PostgreSQL 16 on this machine and are untouched here (`apps/migrate` 7 files, `infra` 4 files, `tests/critical` `migrate-job.test.ts`). At the PR head 4cd9ae43 (= a312abfd + main, no conflicts) only re-run: `tsc` of `apps/api`, eslint of the changed files, `apps/api/test/receipt*.test.ts` (3 files, 9 tests) ✅; the full suite at this head is CI's (PostgreSQL 17).
- Acceptance cases covered: ADR-010 §2.5 for a managed WordPress action: before/after erasure, late events, marker without redaction; two tenants, two sites.
- Not covered / open risks: erased receipts of generic and delegated actions; the `x402` and `vat` blocks of an erased receipt; `receipt.html`; wallet addresses at erasure (slice L5, founder decision 7485017170).
- Tests assigned to Codex: `tests/adversarial/**`: the receipt of an erased org fetched with every credential kind of another org (404, no timing difference worth a test); a property test that no string of the pre-erasure receipt other than ids, hashes, statuses and timestamps survives in the post-erasure one.
- Founder questions: none new.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw36d7skx4u9UXkZs6b
