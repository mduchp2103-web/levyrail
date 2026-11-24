# Levyrail – Quy tắc làm việc chung cho Claude Code và Codex

**Dán nguyên văn vào cả hai.** Ai đọc cũng phải theo đúng phần của mình. Nếu repo chưa có `docs/WORKING_AGREEMENT.md`, Claude thêm file này vào PR docs tiếp theo (được tự merge); từ đó trở đi, file trong repo là bản chuẩn.

## 1. Ai làm gì

| | Claude Code | Codex | Đức (founder) |
|---|---|---|---|
| Vai trò | Người viết code (implementer) | Người review và tester độc lập | Chủ sản phẩm |
| Được sửa | Source, migration, unit test trong module, docs, ADR | Chỉ `tests/adversarial/**`, fixture được giao trong issue, `docs/lev-*/test-matrix.md` | Mọi thứ |
| Không được | Tự merge PR có code khi chưa có review của Codex | Sửa source, migration, CI; merge; push `main` | – |
| Quyết định | Đề xuất trong ADR | Ghi finding | Chốt scope, ADR còn tranh cãi, deploy, credentials, tiền |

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

## 4. Vòng làm việc của một ticket

1. **Claude làm.** Tạo nhánh từ `main` mới nhất → code và unit test → `pnpm lint && pnpm typecheck && pnpm test` → mở PR. Mô tả PR có phần tiếng Việt cho Đức và **khối handoff** (mục 7).
2. **Claude chờ CI** bằng một lệnh:
   ```
   SHA=$(git rev-parse HEAD); R=repos/mduchp2103-web/levyrail/commits/$SHA/check-runs; for i in $(seq 1 50); do T=$(gh api $R -q .total_count); P=$(gh api $R -q '[.check_runs[]|select(.status!="completed")]|length'); [ "$T" != "0" ] && [ "$P" = "0" ] && break; sleep 30; done; gh api $R -q '.check_runs[]|"\(.name) \(.conclusion)"'
   ```
   CI đỏ thì sửa đến khi xanh. Xanh thì ghi đầu mô tả: **"CHỜ CODEX REVIEW"**.
3. **Codex review** đúng head SHA ghi trong handoff:
   - checkout SHA đó, chạy lại lint, typecheck và test;
   - đọc diff, đối chiếu với bản final, ADR và luật cứng;
   - viết test phá hệ thống vào `tests/adversarial/**` trên nhánh riêng `codex/lev-00X-tests`, mở PR riêng;
   - đăng review trên PR của Claude theo mẫu ở mục 6.
4. **Claude sửa** theo finding, push, cập nhật head SHA trong handoff, và trả lời từng finding: đã sửa ở commit nào, hoặc vì sao không sửa.
5. **Codex kiểm lại** trên head SHA mới. Hết finding chặn thì ghi đúng dòng: `No blocking findings at <SHA>`.
6. **Merge.** Claude merge PR code khi đủ ba điều kiện:
   - CI xanh trên đúng head, sau khi đã merge `main` mới nhất;
   - có dòng `No blocking findings at <SHA>` của Codex cho đúng SHA đó;
   - dùng merge commit, không squash: `gh api -X PUT repos/mduchp2103-web/levyrail/pulls/<số>/merge -f merge_method=merge -f sha=$SHA`.

   Sau đó merge PR test của Codex nếu CI xanh. Thứ tự: PR code trước, PR test sau. Nếu test của Codex đỏ trên `main`, đó là bug và Claude sửa source; không ai sửa test cho khớp.
7. **PR chỉ có docs** (`.md`, ADR, progress) thì Claude được tự merge khi CI xanh. Codex review sau; nếu có finding thì sửa bằng PR bổ sung (ví dụ ADR-001a).

## 5. Khi một bên vắng

- **Không có Codex:** Claude được làm và merge PR docs. PR code để mở với "CHỜ CODEX REVIEW". Không mở ticket code mới chồng lên PR chưa merge, trừ khi Đức cho phép. Dùng thời gian còn lại cho docs, ADR và progress.
- **Không có Claude:** Codex review PR đang mở, viết test và test-matrix. Không sửa source; ghi finding để Claude sửa sau.
- **Hết hạn mức giữa chừng:** commit và push những gì đang có lên nhánh, ghi trạng thái vào mô tả PR ("đã làm / còn lại / bước tiếp theo"), không để thay đổi chỉ nằm trong máy.

## 6. Mẫu review của Codex (comment trên PR)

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

## 7. Khối handoff (cuối mọi mô tả PR của Claude)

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
