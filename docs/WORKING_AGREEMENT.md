# Levyrail – Quy tắc làm việc chung cho Claude Code và Codex

**Dán nguyên văn vào cả hai.** Ai đọc cũng phải theo đúng phần của mình. Nếu repo chưa có `docs/WORKING_AGREEMENT.md`, Claude thêm file này vào PR docs tiếp theo (được tự merge); từ đó trở đi, file trong repo là bản chuẩn.

## 1. Ai làm gì (sửa theo Brief 20, 24/11/2026; Brief 31, 26/11/2026)

Từ Brief 31: Claude (gói Max) viết gần như toàn bộ code và tự review trước (§4a). Codex (gói Plus) chỉ làm việc nhẹ: review, merge, giữ vùng nhỏ bên dưới và chạy smoke trên WordPress thật. Bớt việc cho Codex nhưng không bớt lớp kiểm: phần bớt đi chuyển sang Claude. Đức là chủ sản phẩm: chốt scope, ADR còn tranh cãi, deploy, credentials, tiền, và duyệt thay đổi CI.

| Vùng | Chủ | Ghi chú |
|---|---|---|
| `packages/db/**`, mọi migration | **Claude** | Chỉ Claude tạo migration |
| `packages/contracts/**` (kiểu dữ liệu, port, OpenAPI) | **Claude** | Hợp đồng chung. Codex cần đổi thì mở issue hoặc ghi finding |
| `packages/actions-core/**`, worker (`apps/worker/**`), verifier, budget, model gateway | **Claude** | Phần lõi có bất biến tiền và đăng bài |
| `apps/api/**` | **Claude** | Route HTTP |
| `packages/cms-wordpress/**` (adapter WordPress thật, implement port `CmsReader`/`CmsWriter` do Claude định nghĩa) | **Codex** | HTTP client không tự retry khi ghi. Chuẩn hoá nội dung **dùng hàm của contracts**, không viết hàm riêng |
| `packages/wordpress-fake/**` (WordPress giả cho test: đếm số lần ghi, giả timeout sau khi đã ghi, đổi permalink khi publish) | **Codex** | Claude dùng nó trong test worker |
| `infra/**` (docker-compose: Postgres 17, WordPress + MariaDB, API, worker; seed demo; script tạo pool bản nháp) | **Codex** | Không commit secret; dùng `.env.example` |
| `apps/web/**` (dashboard: duyệt, receipt, lịch sử, public receipt) | **Claude** (từ Brief 31) | Chỉ gọi API qua client sinh từ OpenAPI. Không đọc database trực tiếp |
| File **mới** trong `tests/adversarial/**` | **Claude** (từ Brief 31) | Viết từ mục "Adversarial cases" Codex ghi trong review; Codex kiểm test có khớp kịch bản |
| File đã có trong `tests/adversarial/**`, `docs/lev-*/test-matrix.md`, smoke trên WordPress thật | **Codex** | |
| `docs/review-checklist.md`, `docs/escapes.md` | **Claude** viết, **Codex** review | Checklist lớn dần từ sổ lỗi lọt |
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
- Một mối quan tâm một PR, dưới khoảng 400 dòng viết tay (§4a, R2). Một module chỉ có một người sửa tại một thời điểm.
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
- **Tìm review (cả hai agent đăng bằng cùng một tài khoản GitHub).** Không lọc theo tác giả hay theo giờ, và không chỉ theo tiêu đề. Đọc mọi comment có `[blocking]`, `[should-fix]` hoặc `No blocking findings at` (tiêu đề có thể là `Review of`, `Draft review of`, `Conflict-resolution preflight`…) và so SHA trong đó với head hiện tại:
  ```
  N=<số PR>; HEAD=$(gh api repos/mduchp2103-web/levyrail/pulls/$N -q .head.sha); gh api "repos/mduchp2103-web/levyrail/issues/$N/comments?per_page=100" -q '.[]|select(.body|test("\\[blocking\\]|\\[should-fix\\]|No blocking findings at|^(Draft )?Review of"))|.created_at+" "+(.body|split("\n")[0])'; echo "head $HEAD"
  ```
- Người review: checkout đúng head SHA, chạy lại lint, typecheck và test, đọc diff, đối chiếu bản final, ADR và luật cứng, rồi đăng review theo mẫu ở mục 6. Tác giả sửa theo finding, cập nhật head SHA trong handoff và trả lời từng finding. Người review kiểm lại trên head mới.
- Nếu test đối kháng đỏ trên `main`, đó là bug: chủ vùng của source sửa; không ai sửa test cho khớp.
- Mẫu review (mục 6) và khối handoff (mục 7) giữ nguyên, dùng cho cả hai bên. Tên nhánh: `claude/lev-…` và `codex/lev-…`.

## 4a. Quy tắc review v2 (Brief 31, founder duyệt 26/11/2026)

Mục tiêu: không để một lỗi nào lọt vào `main`.

**R1. Tác giả tự review trước khi ghi "CHỜ REVIEW"** (bắt buộc với mọi PR có code).
- a. Chạy hết `docs/review-checklist.md`; mỗi mục ghi ✅, hoặc N/A kèm lý do.
- b. PR đụng **vùng lõi** (migration và schema, `packages/db`, worker, verifier, budget và tiền, model gateway, phân quyền và tách tenant trong `apps/api`, mọi chỗ gọi ra ngoài): gọi một **subagent review độc lập**, ngữ cảnh mới, chỉ đưa diff, spec, ADR liên quan và checklist (không có lịch sử chat hay lý giải của tác giả). Subagent tìm lỗi theo checklist và tự viết thêm kịch bản tấn công. Mọi finding của nó: sửa, hoặc bác bỏ kèm bằng chứng.
- c. Mỗi bản sửa lỗi có một test đỏ trước khi sửa, xanh sau khi sửa.
- Mô tả PR ghi: `Self-review: checklist ✅ · independent subagent review at <SHA>: <n> findings, all fixed/rejected (list)`.

**R2. PR nhỏ.** Dưới ~400 dòng viết tay (không tính snapshot drizzle, lockfile, file sinh tự động). Một mối quan tâm cho mỗi PR, tách theo lớp: migration và schema → hàm trong db → route API → nối dây. PR nào cũng tự đứng được, CI xanh, không để `main` dở dang. Chồng tối đa hai tầng.

**R3. Review của AI kia vẫn là cổng bắt buộc.** Luật 14 giữ nguyên (`No blocking findings at <SHA>`, CI xanh, merge commit). Codex review theo cùng checklist, tập trung vùng lõi và mục rủi ro; chạy test của package bị đổi; PR có đồng thời, migration, worker hoặc tiền thì chạy thêm `tests/adversarial` trên Postgres thật. Bộ test đầy đủ do CI chạy. PR không đụng vùng lõi (docs, script infra, giao diện thuần, test thuần) vẫn cần Codex review, một vòng là đủ trừ khi có blocking.

**R4. Không mất finding nào.** Mọi finding, kể cả should-fix, sửa trong PR trước khi merge. Chỉ hoãn khi reviewer ghi rõ `defer to issue #N`; issue đó gắn ID ticket và phải đóng trước khi ticket xong. Finding đụng một trong 16 luật cứng luôn là blocking.

**R5. Sổ lỗi lọt** (`docs/escapes.md`). Mọi lỗi phát hiện **sau** khi merge (smoke, review sau, test sau, founder báo) được ghi: ngày, PR gốc, nguyên nhân, test mới, mục mới thêm vào checklist. Checklist lớn dần từ đó.

**R6. Người sở hữu** (§1): Claude nhận `apps/web` và file mới trong `tests/adversarial`. Codex giữ `infra/`, `packages/wordpress-fake`, `packages/cms-wordpress`, `docs/lev-*/test-matrix.md` và smoke trên WordPress thật. Giữ độc lập của test: khi review PR lõi, Codex ghi mục **"Adversarial cases"** (kịch bản + kết quả mong đợi, bằng chữ); Claude biến từng mục thành test trong `tests/adversarial` ở PR sau; Codex chỉ kiểm test có khớp kịch bản.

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
- **should-fix:** lỗi thật nhưng không phá bất biến. Sửa trong PR này trước khi merge, trừ khi reviewer ghi `defer to issue #N` (§4a, R4).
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
