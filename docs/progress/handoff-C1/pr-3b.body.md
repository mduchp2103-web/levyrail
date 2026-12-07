[C1] **CHỜ REVIEW (core, C4).** LEV-020 x402 lát 3b + 4 (ADR-009 §2.6; spec f6 §5, §6, §7 mục 9 và 11): khối `x402` của report, số tiền được tính sau khi trả, cảnh báo khi report lệch, và bộ đọc cho khối `x402` của biên lai. PR thứ ba của C1, mở theo #278 7473908716 (điểm 4). Chồng trên #834 (base là nhánh của #834, tức sâu ba tầng #833 → #834 → PR này; khi hai PR kia merge tôi đổi base sang `main`). Giữ chưa merge tới khi Đức báo staging xong.

## Cho Đức

Sau khi agent trả tiền, nó báo lại đã trả gì (mạng, token, ví trả, người nhận, số tiền, mã giao dịch). PR này làm cho cơ sở dữ liệu:

- **Lưu lại lời báo đó**, đúng một lần cho mỗi hành động, không sửa và không xoá được.
- **Ghi rõ chỗ nào lệch** so với khoản đã được duyệt (mạng, token, ví trả, người nhận, số tiền).
- **Tính vào hạn mức ngày và tháng số lớn hơn** giữa số đã duyệt và số agent báo đã trả, khi cùng ví và cùng token. Báo thấp hơn không bao giờ làm giảm số đã tính. Nếu agent báo một token hoặc ví khác thì hai con số không so được với nhau, nên vẫn tính số đã duyệt.
- **Ghi một cảnh báo** khi tiền đi sai mạng, sai token, sai ví trả hoặc sai người nhận. Cảnh báo này chỉ báo, không tự bật công tắc dừng. Lệch riêng số tiền thì chỉ ghi trong báo cáo, không cảnh báo.

- **Cho biên lai đọc được khoản trả** (lát 4): ví, mạng, token, người nhận, số tiền đã duyệt, hạn mức lúc này và còn lại hôm nay / tháng này, trạng thái (đang giữ, đã tính, đã nhả), số được tính, và agent đã báo gì, lệch ở đâu.

Levyrail vẫn chỉ ghi lại điều agent báo; nó không tự đọc blockchain để kiểm (đó là phần "verified" của lát sau). Vì vậy biên lai chưa được nói khoản trả là "đã xác minh".

## Cho C4

- **Kênh truyền khối report:** wrapper TS `reportExecutionResult` luôn chạy `set_config('levyrail.x402_report', <json hoặc ''>, true)` ngay trước `report_execution_result` (0056, **không đổi**). Trigger `execution_reports_x402` (`AFTER INSERT` trên `execution_reports`, hàm `store_x402_report()`) đọc cấu hình đó, xoá nó ngay (một report, một khối), kiểm hình dạng và ghi `x402_reports`. Tiền lệ của cách này: `levyrail.action_apply`. Lý do không thêm tham số: không phải định nghĩa lại hàm report dài đã qua review, và khối chỉ được lưu **cùng** một dòng report mà hàm đó đã nhận (token, khoá, idempotency đã kiểm). Một replay không chèn dòng report nên không lưu gì lần hai.
- **Cấu hình là dữ liệu không tin cậy** (role runtime tự đặt được, và đó chính là đường của agent): trigger kiểm là object, sáu trường là chuỗi, `amount` là chuỗi thập phân chuẩn tối đa 78 chữ số; bảng có CHECK riêng. Khối gửi cho một hành động không phải `x402.payment` (không có `wallet_spend`) → `check_violation`, cả report bị từ chối.
- **Thứ tự trigger:** `report_execution_result` chèn dòng `execution_reports` trước sự kiện kết quả, nên lúc `wallet_settle()` chạy thì `x402_reports` đã có. `wallet_settle()` được `CREATE OR REPLACE` (chỗ đổi đánh dấu `-- 0062`): `SPENT` đếm `greatest(đã duyệt, đã báo)` chỉ khi network + asset + payer của report bằng của khoản đã duyệt; ngược lại và khi không có khối: số đã duyệt. Đường resolution (`UNKNOWN → SUCCEEDED` do người chốt) đọc cùng dòng đó (có test).
- **Số báo cao hơn có thể đẩy ngày vượt hạn mức:** được ghi nhận, không từ chối (tiền đã đi rồi; ADR-009 §2.6).
- **`anomaly_alerts`:** thêm cột `action_id` (bắt buộc đúng với rule mới, CHECK `anomaly_alerts_action`), rule `x402_report_mismatch` trong `anomaly_alerts_rule_known`, chủ thể là khoá agent gửi report (`api_key_id`), `observed = threshold = 1`, cửa sổ từ lúc giữ tới lúc báo, không có kill switch (CHECK), trigger same-org cho `action_id`. Bộ đọc `listAnomalyAlerts` và contract `AnomalyAlert` không đổi: contract đã cho phép rule lạ, và dòng mới qua được schema đáp ứng (khoá có, budget null, spend null).
- **Lát 4, `readX402Receipt(tx, actionId): Promise<X402Receipt | null>`** trong `wallets.ts` (không migration): đọc `wallet_spend`, `wallet_spend_events`, `wallet_limits`, `x402_reports` dưới RLS của phiên; `null` cho hành động không phải `x402.payment` hoặc của org khác. Số tiền là `bigint`. Test `x402-receipt.pg.test.ts` 4 ca, **đỏ trước ở `50f1d50`**; 8 đột biến, 7 đỏ; cái xanh là "bỏ lọc org trong truy vấn" vì RLS đã ẩn dòng (lọc trong truy vấn chỉ là lớp thứ hai).
- **Sửa FK tìm thấy khi chạy bộ đầy đủ:** `x402_reports.action_id` tham chiếu `actions(id)`, không phải `wallet_spend`. Với FK tới `wallet_spend`, một `TRUNCATE` các bảng sổ ví bị PostgreSQL từ chối vì FK **trước** khi trigger cấm truncate chạy, và ca truncate của `wallet-limits.pg.test.ts` (đã duyệt ở #833) đỏ. Tôi sửa sản phẩm, không đụng test đó. Ràng buộc "chỉ `x402.payment` có report" vẫn do trigger giữ (có test).
- **Điểm mở của bạn từ #833** (giữ khoản khi report `failed` có `transaction`): chưa code; cần sửa ADR-009 §2.5 trước. Xin nói "defer to issue" hoặc tôi mở ADR-PR sau lát này.
- **Cỡ PR:** ~390 dòng sản phẩm (SQL 166, TS 139, schema 65, khác 20) + 729 dòng test trong hai file. Không tách vì điều phối cho mở đúng một PR cho 3b+4, và lát 4 chỉ đọc các bảng của 3b.
- **Lát 3b: test viết cùng code**, không có commit đỏ trước. 15 đột biến, cả 15 làm đỏ: max qua token khác; max bỏ payer; max bỏ network; đếm số báo dù thấp hơn; không bao giờ đếm số báo; không cảnh báo; cảnh báo cả khi chỉ lệch số tiền; bỏ payer khỏi cảnh báo; nhận khối cho type khác; không kiểm dạng số tiền; không viết thường; bỏ trigger report; bỏ same-org của cảnh báo; bỏ RLS; wrapper bỏ khối.
- `infra/checks/rls-smoke.ts`: thêm `x402_reports` vào danh sách bảng append-only đã duyệt.

Self-review: checklist ✅ · tests run

### Gửi C3

- `reportExecutionResult(…, { …, x402?: { network, asset, payer, payTo, amount: bigint, transaction } })`. Route report: khối `x402` ở report của type khác → 400 (DB cũng từ chối bằng `check_violation`, thông điệp bắt đầu `x402_report:`).
- Sau khi lát này vào `main`: **được đăng ký `x402PaymentAdapter`**.
- Cảnh báo `x402_report_mismatch` đã ra ở `GET /v1/anomaly/alerts` với contract hiện tại; `action_id` chưa có trong contract (nếu bạn muốn thêm trường: `anomaly_alerts.action_id`, tôi thêm vào `listAnomalyAlerts`).
- Biên lai: `readX402Receipt(tx, actionId)` trả `{ wallet, network, asset, payTo, amount, limit: { maxPerPayment, maxPerDay, maxPerMonth, leftToday, leftThisMonth }, countedDay, state: "held" | "spent" | "released", countedAmount, reported, mismatch } | null`; bạn thêm `resource` từ snapshot, `amount_display`/`asset_symbol` từ danh sách đóng và `note: not_sent_by_levyrail`.

### Handoff

- Ticket: LEV-020 (debut feature 6, slices 3b and 4) · ADR-009 §2.6 · spec §5, §6, §7 items 9 and 11
- Base SHA: a812e4e3 (head of #834) · Head SHA: see the PR head
- Files changed: `packages/db/drizzle/0062_x402_reports.sql` + `meta/0062_snapshot.json` + `_journal.json`, `packages/db/src/schema.ts`, `packages/db/src/actions/execution-report.ts`, `packages/db/src/actions/wallets.ts` (`readX402Receipt`), `packages/db/src/actions/execution-token.ts` (a comment), `packages/db/test/x402-report.pg.test.ts` (new, 9 cases), `packages/db/test/x402-receipt.pg.test.ts` (new, 4 cases), `infra/checks/rls-smoke.ts`, `docs/progress/2026-12-07-c1-x402-lat3.md`
- Migrations: `0062_x402_reports` (one new table; `anomaly_alerts` gains a nullable column and three replaced CHECKs; two functions, two triggers; `wallet_settle()` replaced)
- Commands run + result: at 32c64ec, PostgreSQL 16 locally: `pnpm lint` ✅ · `pnpm typecheck` ✅ · `pnpm -r --no-bail test`: every package green (db 698, api 654, worker 171, tests/contract 577, tests/critical 120, tests/adversarial 32) except the three suites that are always red on PostgreSQL 16 on this machine and are untouched here (`apps/migrate` 7 files, `infra` 4 files, `tests/critical` `migrate-job.test.ts`). PostgreSQL 17 is CI.
- Acceptance cases covered (spec §7): 9 (equal report; higher and lower amount of the same asset; another asset, network, payer or recipient → mismatch named, approved amount counted, one alert, no switch), 11 (the block refused for another type and when malformed; a replay stores nothing twice), and for item 5 a `failed` report releases, `unknown` keeps the hold until a person resolves it either way; two tenants throughout.
- Not covered / open risks: the route (C3); no independent read of the chain (the receipt may not call the payment verified); `action_id` is not in the alert contract.
- Tests assigned to Codex: `tests/adversarial/**`: the setting `levyrail.x402_report` set by the runtime role outside a report (must store nothing); a block of 1 MB; two reports of one action racing.
- Founder questions: none new.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
