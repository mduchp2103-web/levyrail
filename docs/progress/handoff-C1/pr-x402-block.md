[C1] **CHỜ REVIEW (core, C4).** #845 mục 1: report `succeeded` của một `x402.payment` phải kèm khối x402 (ADR-009 §2.6 sửa đổi; migration 0071). __BASE__

## Cho Đức

Khi agent báo "đã trả tiền xong" cho một khoản x402, trước đây nó được phép không nói đã trả bao nhiêu, cho ai, giao dịch nào; hệ thống khi đó tính luôn số tiền đã duyệt là đã tiêu. Từ PR này, báo "thành công" mà thiếu những thông tin đó bị **từ chối**, khoản tiền vẫn ở trạng thái "đang giữ", và agent báo lại được với đủ thông tin. Báo "thất bại" hay "không rõ" thì không cần. Khách khác không bị ảnh hưởng.

## Cho C4

- **Migration `0071_x402_report_block`**: `CREATE OR REPLACE store_x402_report()` = bản 0062 thêm đúng một nhánh: không có khối + `outcome = 'succeeded'` + action có dòng `wallet_spend` → `report_invalid` (`22023`). Không cột, không bảng mới.
- **ADR-009 §2.6** có gạch đầu dòng mới và ghi chú sửa đổi 7/12/2026 (luật 8: ADR trước code; cùng PR vì là một dòng luật).
- **Ba test đã merge bị đổi, xin duyệt từng cái (luật 9):**
  1. `x402-report.pg.test.ts` ca `sb`: trước chờ report im lặng tiêu số đã duyệt; nay chờ `/report_invalid/` và spend `["HELD"]`.
  2. `x402-receipt.pg.test.ts` ca `silent`: nay agent báo `unknown`, một người xử lý `confirmed_executed`.
  3. `wallet-limits.pg.test.ts` (0060) "releases on reject…; spends on succeeded": **khẳng định không đổi**; chỉ hai report `succeeded` của nó nay kèm khối (helper `run` nhận thêm tham số). Tôi chỉ thấy ca này khi chạy bộ đầy đủ.
- **Hai ca mới**: bị từ chối cho cả hai tổ chức, cả khi report đến muộn qua kill switch, agent báo lại được với khối; `failed`/`unknown` không cần khối và quyết định của người tiêu số đã duyệt.
- **4 đột biến, cả 4 đỏ** (`scratchpad/mutxb.py`): không bao giờ từ chối; từ chối cả failed/unknown; từ chối mọi loại action; lỗi không phải `report_invalid`.
- **Việc của người khác**: route/SDK của C3 và C2 trả `report_invalid` như sẵn có; không test nào trong `tests/contract`, `apps/api`, `tests/adversarial`, `tests/critical` đỏ vì thay đổi này.

Self-review: checklist ✅ · tests run

### Handoff

- Ticket: #845 item 1 · ADR-009 §2.6 (amended in this PR)
- Base SHA: __BASESHA__ · Head SHA: see the PR head
- Files changed: `packages/db/drizzle/0071_x402_report_block.sql` + meta, `docs/adr/ADR-009…`, `packages/db/test/x402-report.pg.test.ts`, `x402-receipt.pg.test.ts`, `wallet-limits.pg.test.ts`
- Migrations: `0071_x402_report_block` (one function replaced)
- Commands run + result: __RESULT__
- Acceptance cases covered: succeeded without block refused (two tenants, live and late), hold stays HELD, re-report with block accepted; failed/unknown unaffected.
- Not covered / open risks: `rls-smoke` on PG17 (function signature unchanged). ADR-009 §2.5 docs text is C3's (#845 item 2).
- Tests assigned to Codex: `tests/adversarial/**`: concurrent succeeded reports with and without the block on one action (exactly one stored, never SPENT without a block).
- Founder questions: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
