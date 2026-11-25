# Levyrail – Quy tắc làm việc chung cho Claude Code và Codex

**Dán nguyên văn vào cả hai.** Ai đọc cũng phải theo đúng phần của mình. Nếu repo chưa có `docs/WORKING_AGREEMENT.md`, Claude thêm file này vào PR docs tiếp theo (được tự merge); từ đó trở đi, file trong repo là bản chuẩn.

## 1. Ai làm gì (sửa theo Brief 20, 24/11/2026)

Hai AI cùng viết code, mỗi bên một vùng riêng, và review chéo cho nhau. Đức là chủ sản phẩm: chốt scope, ADR còn tranh cãi, deploy, credentials, tiền, và duyệt thay đổi CI.

| Vùng | Chủ | Ghi chú |
|---|---|---|
| `packages/db/**`, mọi migration | **Claude** | Chỉ Claude tạo migration |
| `packages/contracts/**` (kiểu dữ liệu, port, OpenAPI) | **Claude** | Hợp đồng chung. Codex cần đổi thì mở issue hoặc ghi finding |
| `packages/actions-core/**`, worker (`apps/worker/**`), verifier, budget, model gateway | **Claude** | Phần lõi có bất biến tiền và đăng bài |
| `apps/api/**` | **Claude** | Route HTTP |
| `packages/cms-wordpress/**` (adapter WordPress thật, implement port `CmsReader`/`CmsWriter` do Claude định nghĩa) | **Codex** | HTTP client không tự retry khi ghi. Chuẩn hoá nội dung **dùng hàm của contracts**, không viết hàm riêng |
| `packages/wordpress-fake/**` (WordPress giả cho test: đếm số lần ghi, giả timeout sau khi đã ghi, đổi permalink khi publish) | **Codex** | Claude dùng nó trong test worker |
| `infra/**` (docker-compose: Postgres 17, WordPress + MariaDB, API, worker; seed demo; script tạo pool bản nháp) | **Codex** | Không commit secret; dùng `.env.example` |
| `apps/web/**` (dashboard: duyệt, receipt, lịch sử, public receipt) | **Codex** | Chỉ gọi API qua client sinh từ OpenAPI. Không đọc database trực tiếp |
| `tests/adversarial/**`, `docs/lev-*/test-matrix.md` | **Codex** | Test phá hệ thống cho code của Claude |
| `docs/adr/**`, `CLAUDE.md`, `AGENTS.md`, `docs/WORKING_AGREEMENT.md`, `docs/BETA_SCOPE.md` | **Claude** viết, **Codex** review | Codex muốn đổi gì thì đề xuất trong review |
| `.github/workflows/**` | Founder duyệt | Bên nào cần đổi CI thì mở PR riêng, ghi "CẦN ĐỨC DUYỆT" |

Cần sửa file thuộc vùng của bên kia: **không sửa**. Ghi finding hoặc issue kèm đề xuất cụ thể; chủ vùng sửa.

Hai AI **không chung trí nhớ**. Trạng thái chung chỉ nằm trên GitHub: code trên `main`, `docs/LEVYRAIL_FINAL_VI.md`, `docs/adr/`, `docs/lev-001/`, mô tả PR và comment review. Mỗi phiên bắt đầu bằng việc đọc những thứ đó, không dựa vào lịch sử chat.

## 2. Thứ tự đọc khi bắt đầu mọi phiên

1. `CLAUDE.md` (luật cứng, áp dụng cho cả hai) và `AGENTS.md` (riêng Codex).
2. `docs/LEVYRAIL_FINAL_VI.md`, `docs/adr/` (mới nhất trước), `docs/lev-001/inventory.md`.
3. `docs/progress/` (file mới nhất).
4. Các PR đang mở: `gh pr list` hoặc `gh api repos/mduchp2103-web/levyrail/pulls?state=open`.
5. Đúng ticket được giao. Không tự nhận ticket khác.

## 3. Nhánh và tên

- Claude: `claude/lev-00X-<mô-tả-ngắn>`. Codex: `codex/lev-00X-<mô-tả-ngắn>`.
- Tiêu đề PR: `LEV-00X: …`. PR của Codex: `LEV-00X tests: …`.
- Một ticket một PR, dưới khoảng 400 dòng thay đổi. Một module chỉ có một người sửa tại một thời điểm.
- Không tạo nhánh chồng lên PR chưa merge, trừ khi ticket ghi rõ là được.

## 4. Review chéo và merge (sửa theo Brief 20)

- **Mọi PR có code** cần bên kia review trên đúng head SHA, kết thúc bằng `No blocking findings at <SHA>`. Có dòng đó và CI xanh trên đúng head (sau khi đã merge `main` mới nhất) thì **tác giả tự merge** bằng merge commit: `gh api -X PUT repos/mduchp2103-web/levyrail/pulls/<số>/merge -f merge_method=merge -f sha=$SHA`.
- **Review còn hiệu lực sau khi merge `main` (Brief 22).** Review `No blocking findings at X` vẫn có hiệu lực cho head Y mới khi đủ ba điều:
  1. `git rev-list --no-merges X..Y ^origin/main` trả về rỗng (từ X tới Y chỉ có commit merge `main`, không có commit nào khác của tác giả);
  2. lúc merge `main` không phải giải xung đột;
  3. CI xanh trên Y.

  Trước khi merge, tác giả comment trên PR: `Review at X carries to Y: main merge only, no conflicts, CI green`, kèm output của lệnh ở điều 1. Có xung đột, hoặc có thêm commit của tác giả: bên kia phải review lại trên Y như cũ.
- **PR chỉ có docs:** tác giả tự merge khi CI xanh; bên kia review sau, có finding thì sửa bằng PR bổ sung (ví dụ ADR-001a).
- **Ưu tiên:** review PR đang chờ trước, viết code mới sau. Một PR không được chờ review quá một phiên của bên kia.
- **Khi bên kia vắng:** chỉ làm việc không phụ thuộc. PR code để mở, ghi "CHỜ REVIEW". Không chồng PR quá hai tầng.
- Tác giả chờ CI bằng một lệnh:
  ```
  SHA=$(git rev-parse HEAD); R=repos/mduchp2103-web/levyrail/commits/$SHA/check-runs; for i in $(seq 1 50); do T=$(gh api $R -q .total_count); P=$(gh api $R -q '[.check_runs[]|select(.status!="completed")]|length'); [ "$T" != "0" ] && [ "$P" = "0" ] && break; sleep 30; done; gh api $R -q '.check_runs[]|"\(.name) \(.conclusion)"'
  ```
- Người review: checkout đúng head SHA, chạy lại lint, typecheck và test, đọc diff, đối chiếu bản final, ADR và luật cứng, rồi đăng review theo mẫu ở mục 6. Tác giả sửa theo finding, cập nhật head SHA trong handoff và trả lời từng finding. Người review kiểm lại trên head mới.
- Nếu test đối kháng đỏ trên `main`, đó là bug: chủ vùng của source sửa; không ai sửa test cho khớp.
- Mẫu review (mục 6) và khối handoff (mục 7) giữ nguyên, dùng cho cả hai bên. Tên nhánh: `claude/lev-…` và `codex/lev-…`.

## 5. Khi một bên vắng

- **Không có Codex:** Claude làm việc trong vùng của mình mà không phụ thuộc PR đang chờ; PR code để mở với "CHỜ REVIEW"; không chồng PR quá hai tầng.
- **Không có Claude:** Codex làm việc trong vùng của mình mà không phụ thuộc PR đang chờ, review PR đang mở, viết test đối kháng; không sửa vùng của Claude, ghi finding để Claude sửa.
- **Hết hạn mức giữa chừng:** commit và push những gì đang có lên nhánh, ghi trạng thái vào mô tả PR ("đã làm / còn lại / bước tiếp theo"), không để thay đổi chỉ nằm trong máy.

## 6. Mẫu review (comment trên PR, cả hai bên)

```
Review of LEV-00X at <head SHA>
Commands: pnpm lint ✅ · typecheck ✅ · test ✅ (N tests)

[blocking] packages/db/src/actions/x.ts:42 – <tiêu đề>
  Expected: … Observed: … Test: tests/adversarial/x.test.ts › "<tên test>"
[should-fix] …
[note] …

No blocking findings at <SHA>   ← chỉ ghi khi đúng
```

- **blocking:** vi phạm luật cứng, sai tenant, sai approval binding, gửi lại lệnh có kết quả chưa rõ, mất tiền hoặc tính sai tiền, mất dữ liệu, test sai.
- **should-fix:** lỗi thật nhưng không phá bất biến. Claude sửa trong PR này hoặc ghi vào ticket sau.
- **note:** gợi ý. Không bắt buộc.

## 7. Khối handoff (cuối mọi mô tả PR, cả hai bên)

```
### Handoff
- Ticket: LEV-00X · F-IDs: …
- Base SHA: … · Head SHA: …
- Files changed: …
- Migrations: none | 00NN_… (reversible? how)
- Commands + result: pnpm lint ✅ · typecheck ✅ · test ✅ (N tests)
- Acceptance cases covered (§7 final): …
- Not covered / open risks: …
- Tests assigned to Codex: tests/adversarial/…
- Founder questions: …
```

## 8. Khi hai bên không đồng ý

1. Finding sai thì Claude trả lời trong PR, kèm bằng chứng (file, test, đoạn trong bản final hoặc ADR).
2. Sau một lượt qua lại vẫn chưa thống nhất: dừng PR đó, ghi **"CẦN ĐỨC QUYẾT"** ở đầu mô tả, tóm tắt hai phương án trong tối đa 5 dòng. Chuyển sang việc không phụ thuộc.
3. Không AI nào được lẳng lặng đổi API, schema hay ý nghĩa receipt. Muốn đổi thì viết ADR trước.

## 9. Luật chung không bao giờ phá

- Không push thẳng `main`, không force-push, không xoá nhánh, không sửa lịch sử git.
- Không tắt, bỏ qua hay nới test và CI. Không sửa test cho khớp code.
- Không commit secret, token, khoá hay dữ liệu cá nhân thật, kể cả trong comment, log hay mô tả PR.
- `main` đỏ thì việc đầu tiên là sửa: Claude sửa source; Codex chỉ báo nguyên nhân.
- Trả lời ngắn, không tóm tắt lại sau mỗi bước, đọc file theo đoạn cần thiết.
- Mỗi phiên kết thúc bằng `docs/progress/<ngày>-<claude|codex>.md` (PR docs): đã xong gì, PR nào đang chờ ai, câu hỏi cho Đức.
