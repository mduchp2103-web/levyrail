[C1] **CHỜ REVIEW (core, C4), sau #833.** LEV-020 x402 lát 3a (ADR-009 §2.4a; spec f6 §4, §7 mục 10): hạn mức ví được kiểm lại lúc duyệt và lúc cấp token. Nhánh này chồng trên #833 (base là nhánh của #833; khi #833 merge tôi đổi base sang `main`). Diff riêng của lát này: migration 0061, `decide.ts`, `execution-token.ts`, `wallets.ts`, một file test, ADR/spec.

## Cho Đức

Lát trước chỉ kiểm hạn mức lúc agent xin trả tiền. Nếu sau đó một người hạ hạn mức, bỏ người nhận khỏi danh sách, hoặc đóng ví, thì khoản đã được giữ từ trước vẫn có thể được duyệt và trả. PR này bịt lỗ đó:

- **Lúc duyệt:** lượt duyệt vẫn được ghi (người duyệt đã bấm), nhưng hành động bị huỷ hiệu lực ngay trong cùng giao dịch, lý do `wallet_limit_changed`, và cả hai khoản giữ (ngân sách và ví) được nhả.
- **Lúc agent xin token để trả:** bị từ chối, hành động bị huỷ hiệu lực, hai khoản giữ được nhả.
- **Chỉ hạ hạn mức ngày hoặc tháng** thì không huỷ khoản đã giữ: số đó đã được tính vào tổng từ lúc giữ.
- **Giới hạn đã nêu trong ADR:** token đã cấp rồi thì không thu hồi được bằng cách hạ hạn mức (token sống tối đa 10 phút).

Một điểm tôi làm chặt hơn chữ của ADR và đã sửa ADR cho khớp: **bất kỳ** hạn mức nào bằng 0 (mỗi lần, ngày hoặc tháng) đều coi là ví đã đóng, không chỉ khi cả ba bằng 0. Hạn mức 0 nghĩa là ví không được trả gì.

## Cho C4

- **`wallet_recheck(action) RETURNS text`** (cấp cho `levyrail_app`, chỉ đọc + khoá `FOR UPDATE` dòng hạn mức tới hết giao dịch của người gọi): `NULL` = đi tiếp (kể cả mọi type khác); `wallet_limit_changed`; `wallet_hold_missing` cho một `x402.payment` không có khoản giữ đang sống. Hành động của org khác → `insufficient_privilege`.
- **Lưới cuối:** trigger `execution_tokens_wallet` (`BEFORE INSERT` trên `execution_tokens`) ném `action_not_executable: <lý do>` nếu recheck không qua, nên `issue_execution_token` (0052, không đổi) không bao giờ ghi token cho một khoản trả mà hạn mức không còn cho phép, dù người gọi quên kiểm. `asTokenError` đã đổi tiền tố này thành `ExecutionTokenError("action_not_executable", detail)`.
- **`issueExecutionTokenChecked(db, orgId, input, now)`** (mới, TS): mở giao dịch riêng, gọi `issueExecutionToken` trong savepoint; nếu DB từ chối với `wallet_limit_changed` thì `stopBeforeDispatch(..., "INVALIDATED")` và **commit**, trả `{ refused: "wallet_limit_changed" }`; mọi từ chối khác ném như cũ. `wallet_hold_missing` không huỷ hiệu lực gì (ném như cũ). Người gọi sai key/agent nhận `action_not_found` trước khi tới trigger, nên không ai huỷ được hành động của người khác (có test).
- **Xin bạn nhìn kỹ một chỗ:** chú thích đầu `execution-token.ts` nói giao dịch cấp token chạy "with no other guarded insert in it" (vì `kill_switch_pass`). Ở nhánh từ chối, sau khi savepoint cấp token đã rollback, cùng giao dịch ngoài ghi các sự kiện INVALIDATED và nhả khoản giữ. Tôi cho là an toàn (chỉ dừng, không cấp gì), nhưng tôi không chắc luật khoá của ADR-008 có cấm thứ tự này không.
- **`decideApproval`:** sau `PENDING → AUTHORIZED` của một hành động delegated type `x402.payment`, recheck; từ chối → `stopBeforeDispatch(tx, …, "INVALIDATED", system, "wallet", now, lý do)` trong cùng giao dịch. Hàm vẫn trả `"approved"` (route trả 201 như bàn giao mục 5 đã ghi cho C3).
- **Nhả khoản giữ ví** là trigger `wallet_settle` của #833; lát này thêm test cho đường hết hạn (`expire_action`) và đường INVALIDATED.
- **Test viết cùng code**, không có commit đỏ trước. 13 đột biến, cả 13 làm đỏ: bỏ kiểm người nhận; bỏ kiểm per-payment; bỏ từng điều kiện hạn mức 0 (cả ba, ngày, tháng); bỏ trigger token; thiếu khoản giữ vẫn qua; recheck không lọc org; so cả tổng ngày; duyệt không recheck; từ chối token không commit INVALIDATED; hết hạn không nhả; INVALIDATED không nhả.
- `infra/checks/rls-smoke.ts`: thêm `wallet_recheck(uuid)` vào danh sách hàm `SECURITY DEFINER` đã duyệt (như #833).
- ADR-009 §2.4a và spec f6 §4 sửa chữ "every limit zero" thành "a limit of zero", và ghi rõ lượt duyệt vẫn được ghi.

Self-review: checklist ✅ · tests run

### Gửi C3

- Route token dùng `issueExecutionTokenChecked(db, orgId, input, now): Promise<IssuedExecutionToken | { refused: "wallet_limit_changed" }>` thay cho `withOrg` + `issueExecutionToken`; `refused` → `409 action_not_executable`, detail `wallet_limit_changed`.
- `recheckWallet(tx, actionId): Promise<"wallet_limit_changed" | "wallet_hold_missing" | null>` nếu cần hỏi trước.
- Route duyệt không đổi: 201, rồi hành động là `INVALIDATED` (sự kiện cuối có `reason: wallet_limit_changed`).
- Sau lát 3b (report) mới đăng ký `x402PaymentAdapter`.

### Handoff

- Ticket: LEV-020 (debut feature 6) · ADR-009 §2.4a · spec §4, §7 item 10 (and item 5: expiry)
- Base SHA: head of #833 · Head SHA: see the PR head
- Files changed: `packages/db/drizzle/0061_wallet_recheck.sql` + `meta/0061_snapshot.json` + `_journal.json`, `packages/db/src/actions/{decide,execution-token,wallets}.ts`, `packages/db/test/wallet-recheck.pg.test.ts` (new, 15 cases), `infra/checks/rls-smoke.ts`, `docs/adr/ADR-009-x402-payment-and-wallet-limits.md`, `docs/debut/f6-x402-wallet-limit-spec.md`, `docs/progress/2026-12-07-c1-x402-lat3.md`
- Migrations: `0061_wallet_recheck` (two functions and one trigger; no table change)
- Commands run + result: at 620ea22, PostgreSQL 16 locally: `pnpm lint` ✅ · `pnpm typecheck` ✅ · `pnpm -r --no-bail test`: every package green (db 684, api 654, worker 171, tests/contract 577, tests/critical 120, tests/adversarial 32) except the three suites that are always red on PostgreSQL 16 on this machine and are untouched here (`apps/migrate` 7 files, `infra` 4 files, `tests/critical` `migrate-job.test.ts`). PostgreSQL 17 is CI.
- Acceptance cases covered (spec §7): 10 in full for both steps (every limit zero, one zero limit, recipient removed, empty list, lower per-payment limit → `INVALIDATED` + both holds released; a lower day or month limit does not invalidate), with the other wallet of A and the same wallet of B untouched; 5 for the expiry of an offer; a replay of a token request after the limit changed returns the stored token.
- Not covered / open risks: the route wiring (C3); a token already issued is not recalled (ADR-009 §2.4a, stated limit); the lock-order question above.
- Tests assigned to Codex: `tests/adversarial/**`: `wallet_recheck` called by the runtime role for actions in every state; concurrent `set_wallet_limit` and token issue for the same wallet.
- Founder questions: none new.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
