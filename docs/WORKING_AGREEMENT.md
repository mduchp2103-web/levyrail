# Levyrail – Quy tắc làm việc chung (v3.6: C7 review không core, luật mới cho PR core; §4f)

**Bản v3 (Brief 34, founder duyệt 29/11/2026); v3.2: Brief 34c (founder chốt 29/11/2026 23:10) thay mọi chỉ dẫn trước về review, CI và Codex (§4, §4b, §4c); v3.3: Brief 34d (founder chốt 30/11/2026 00:30) thêm C5, C6, C7 và chia đôi cổng `core`.** Thay bản v2 (Brief 20, 22, 31). File này trong repo là bản chuẩn cho bảy phiên Claude (C1–C7) và Codex; brief nào khác với file này thì file này đúng, trừ khi brief ghi rõ là sửa nó.

## 1. Ai làm gì (Brief 34, 34d)

Bảy phiên Claude chạy song song, mỗi phiên một vùng (từ Brief 34d, 30/11). C4 và C6 chia nhau cổng review của PR `core` (§4b); PR code không core do một phiên khác model với tác giả duyệt (§4). Codex không giữ vùng nào và không là cổng: Codex audit mẫu sau merge (§4b). Maintainer là chủ sản phẩm: chốt scope, ADR còn tranh cãi, deploy, credentials, tiền, và duyệt thay đổi CI. Founder không làm thao tác tay giữa phiên: việc thật sự cần founder thì ghi vào file progress cuối phiên, rồi làm tiếp việc khác.

| Phiên | Vùng (một vùng một chủ) |
|---|---|
| **C1 Lõi** | `packages/db/**` và **mọi** migration; `packages/contracts/**` trừ phần của C3; `packages/actions-core/**`; `apps/worker/**`; verifier; budget; `packages/model-gateway/**`; `apps/api/src/routes/actions*.ts` và route thực thi / kết quả / policy / kill switch mới; `packages/cms-wordpress/**` và `packages/wordpress-fake/**` (nhận từ Codex); `docs/adr/ADR-006`, `ADR-007`, `ADR-008` |
| **C2 Nền tảng** | `apps/api/src/auth/**` và route session, signup, API key, usage/quota, rate limit, Turnstile; khởi động / ready; archive phần thuế (LEV-005a); `docs/adr/ADR-005`. Từ Brief 34d: dồn sức vào B3 (auth, key, quota, rate limit, Turnstile) cùng C1 qua issue #191; PR đang mở ở `apps/web`, deploy, `infra` thì hoàn tất và merge, việc mới ở đó thuộc C5/C7 |
| **C3 Kết nối** | `packages/contracts/src/api/**` (schema request/response công khai); `apps/api/src/openapi*.ts`; `apps/api/openapi.json`; `docs/api-spec-v1.md`; `docs/integrations/**`; `tests/contract/**`; sau 8/12: `sdks/python/**`, `packages/sdk-ts/**`, `packages/mcp-server/**`, `integrations/n8n/**`, `templates/**` |
| **C4 Reviewer** | Cổng `core` cho PR của C1 và C3 (§4b); review PR không core khi nhận (§4); đọc lại PR đụng `packages/contracts` trước tag `api-v1-freeze`; ca đối kháng mới trong `tests/adversarial/**` và `tests/critical/**` cho mọi vùng `core` đã merge. `tests/critical/**`, `tests/load/**`, `scripts/video/**`, `docs/BETA_SCOPE.md`, `docs/WORKING_AGREEMENT.md`, `CLAUDE.md`, `AGENTS.md`, `docs/review-checklist.md`, `docs/escapes.md`. **Không viết code sản phẩm** |
| **C5 Web** (Fable, từ 30/11) | `apps/web/**` (nhận từ C2) |
| **C6 Reviewer 2** (Opus, từ 30/11) | Cổng `core` cho PR của C2, C5, C7 (§4b); `tests/e2e/**` (nhận từ C4). **Không viết code sản phẩm** |
| **C7 Deploy** (Sonnet, từ 30/11) | `render.yaml` và script deploy; `infra/**` (nhận từ C2) |
| **Codex** | Không giữ vùng nào. Không chặn merge, không chặn staging. Audit mẫu sau merge khi có hạn mức (§4b) |

- `apps/api/src/app.ts` (đăng ký route): ai cần thì thêm đúng dòng của mình; PR merge sau tự giải xung đột.
- `.github/workflows/**`: PR riêng, ghi **"needs maintainer approval"**. Riêng việc gỡ bước CI phần thuế ở LEV-005a: founder đã duyệt trước (24/11).
- `tests/adversarial/**`: không ai sửa test có sẵn cho khớp code. C4 được **thêm** ca đối kháng mới vào `tests/adversarial/**` hoặc `tests/critical/**` (Brief 34c §3); test cho bốn lỗi không được có vào `tests/critical/**`.
- File hay thư mục không có trong bảng (file cấu hình gốc, `docs/lev-*/`, `docs/progress/`): phiên cần thì sửa đúng phần của mình trong PR của mình và ghi rõ trong mô tả.

Cần sửa file thuộc vùng phiên khác: **không sửa**. Mở issue hoặc ghi finding kèm đề xuất cụ thể; chủ vùng sửa.

**Migration: chỉ C1 viết.** Phiên khác (kể cả C5, C7) cần bảng hoặc cột thì mở issue nhãn `need-migration`, ghi đúng schema: cột, kiểu, RLS, khoá, test hai tenant. C1 làm issue `need-migration` trước việc khác của mình, mục tiêu trong ngày.

Các phiên **không chung trí nhớ**. Trạng thái chung chỉ nằm trên GitHub: code trên `main`, docs, mô tả PR, comment review, issue. Mỗi phiên bắt đầu bằng việc đọc những thứ đó, không dựa vào lịch sử chat.

## 2. Thứ tự đọc khi bắt đầu mọi phiên

1. `CLAUDE.md` (16 luật cứng, áp dụng cho mọi phiên và Codex); Codex đọc thêm `AGENTS.md`.
2. File này, `docs/LEVYRAIL_FINAL_VI.md`, `docs/adr/` (mới nhất trước), `docs/BETA_SCOPE.md` (scope và lịch beta; khi khác blueprint về scope thì BETA_SCOPE đúng).
3. `docs/lev-004/spec.md` §9, `docs/lev-005/spec.md`, và spec của ticket đang làm.
4. File mới nhất của `docs/progress/` (của phiên mình và của các phiên khác).
5. PR và issue đang mở.

## 3. Nhánh, tên và tiền tố

- Nhánh: `claude/c1-…` tới `claude/c7-…`; Codex: `codex/…`.
- Tiêu đề PR có ID: `LEV-0xx: …` hoặc `ADR-00x: …`.
- Bảy phiên và Codex dùng chung một tài khoản GitHub: **mọi** comment, review và mô tả PR mở đầu bằng `[C1]` … `[C7]` (Codex: `[Codex]`).
- Nhãn: `core` (vùng lõi; cổng là C4 hoặc C6 theo tác giả, điều kiện §4b), `c4-review` (cũ, trước Brief 34c; PR mới không dùng), `need-migration` (issue xin C1 viết migration). Không có nhãn `api-v1-freeze` (founder 30/11, #278 câu 10 (b)); `api-v1-freeze` chỉ còn là tag.
- Một mối quan tâm một PR, dưới khoảng 400 dòng viết tay (§4a, R2). Chồng PR tối đa hai tầng.

**Đóng băng hợp đồng API (7–8/12).** Sau 8/12, OpenAPI và `docs/api-spec-v1.md` chỉ được thêm endpoint hoặc trường tuỳ chọn; đổi nghĩa thì sang `/v2`. Không cần nhãn: `tests/contract/freeze.test.ts` chặn trong CI mọi thay đổi phá vỡ hợp đồng (founder 30/11, #278 câu 10 (b); spec §1.9).

## 4. Review và merge (v3)

### 4f. Đợt 2 và C7 (11/12; #278 7602845182, 7604463773, 7604715563, 7604831512, 7607831743)

**Mục này thắng §4e và mọi mục dưới ở điểm trái ngược.** 16 luật cứng giữ nguyên.

**From 25/12 (levyrail-ops #4 8052193545):** a second core gate, C14, gates the January core drafts of C2, C3, C8 and C16. C4 keeps every release PR, every migration and database role, everything of C1 and C15, and mixed PRs. C13 stays the gate for signing and anchoring. The areas of C14, C15 and C16 are in CLAUDE.md rule 15, which wins here where they differ.

**Merge trains (proposed 25/12, levyrail-ops #4 8059126378; in force from 25/12, maintainer approval levyrail-ops #5 8062655737).** CI time per merge is the bottleneck, so gated PRs may merge in trains. For a PR that rides a train, this paragraph replaces "CI green on the exact head" and "the author merges". It changes nothing else, and it wins over rule 15's "C7 merges for no one" only for building trains.
- **What a train is:** a branch `claude/train-<date>-<n>`, based on a commit of origin/main and opened as its own non-draft PR. Its commits are, in order, one two-parent merge commit per riding PR, of the exact head that holds that PR's gate line (C4, C14, C7, or the docs-only subagent). Nothing else: no fix, no conflict resolution, no rebase, and main is never merged into a train. At most ten PRs; at most one migration, which merges first. A PR whose head moves, or that conflicts, leaves the train. One train is open at a time.
- **Who may not ride:** a PR that touches `.github/**`, a release PR, and a PR gated by C13 (signing and anchoring).
- **Who:** a builder (any session, never the train's gate) builds the train, runs full CI on it, and merges it. The train's gate is C14 when every riding PR is C14-gated or non-core; otherwise it is C4. Rule 9 OKs and every hard rule stay per PR, as before.
- **The train PR itself** needs only the gate's line and the green run. Rule 11's size and one-concern limits, R1 and the open-PR limit do not apply to it.
- **The gate's check, on the train head, in one line (`[C14|C4] Train <full SHA>: <PR list> carries`):**
  - the first-parent history is the base plus one merge per PR;
  - each second parent is that PR's gated head, in full SHA;
  - `git show --remerge-diff` is empty for every merge;
  - the base meets §4's carry rule;
  - full CI with the label `core` (so the scope step runs every suite), `tests/critical` and `tests/adversarial` included, is green on that head, with nothing pushed after it.
- **Just before the merge,** the builder runs §4's check, taking every riding PR's changed files as the PR's files. If a main commit after the base hits that list or a guarded path, the builder rebuilds from main, and the train needs a new run and a new gate line.
- **Red:** the builder takes the suspect PR off, rebuilds from main and runs again. Nobody fixes code on a train branch. If main is red after a train, the builder reverts the train merge (`git revert -m 1`) at once. A rider of a reverted train is not on main although GitHub shows it as merged, and merging its head again does nothing. The builder lists the riders in the revert PR. Each good rider comes back in a new PR by its author, with its commits applied again on main (`git cherry-pick`) and a new gate line on that head, which needs only a check that the diff is the same. A migration that already ran anywhere outside CI is never reverted; it is fixed forward.
- **Exception, ADR-034's migration groups only (maintainer approval levyrail-ops #5 8063365931, on C4's conditions 8063070835).** The 15 migrations of ADR-034 steps 3 and 4 merge in three group trains (A, B, C, on C1's number block), which may carry several migrations and C13-gated riders. Conditions:
  1. Every migration stays its own PR, gated at its exact head by C4, and by C13 where signing or anchoring is touched, before the group branch is built. The group branch merges only those gated heads, in number order, with no fix and no conflict resolution. Any change goes back to that PR and its gate.
  2. C4 is the gate of each group branch, with this section's checks: second parents equal the gated heads, every remerge-diff is empty, and one full run from an empty database is green on the group head.
  3. The numbers come from C1's fixed block (8063438030), so no gated head needs a renumber; the journal is in order, with no gap inside a group.
  4. On the group head, C4 diffs the live body (`pg_get_functiondef`) of every function the group replaces against each parent migration's body. A function replaced by two migrations keeps both changes.
  5. A test in the repository, added in group A's first PR, runs on each group head and upgrades a filled database through that group. It checks three things: row counts and content hashes of existing tables are equal before and after; each new table refuses a cross-tenant read, for two orgs; and one erasure after the upgrade leaves no row of the erased org in the new tables.
  6. One group per migration window (the first 15 minutes of an even UTC hour). If anything is red, the whole group stays out; for a group train this replaces "the builder takes the suspect PR off" above.
  7. C13-gated riders are allowed only inside such a group. Every other train keeps the rules above.
- **Merge:** the train PR merges into main by merge commit (never squash), so every PR shows as merged with its own commits. Each author then checks that their PR is marked merged.

**Phiên đang chạy:**
- C1, C2, C3, C4.
- C5: dashboard UX và onboarding trong `apps/web` (C8 làm UI đợt 2 ở đó khi chạy lại; ngoài hai phần này `apps/web/**` vẫn thuộc C2 cho tới khi maintainer quyết).
- **C7** (Opus): reviewer của PR không core. Không viết code sản phẩm, không merge thay ai.
- C6 (nội dung) và **C8** (Opus, UI của tính năng đợt 2) nghỉ tới **T4 16/12 14:00 Warsaw**.

**Review: mỗi PR vẫn đúng một cổng.**
- **PR `core`:** tác giả tự chạy checklist và test. Sau đó tác giả chạy **một subagent Opus review trên đúng head**, sửa hết finding blocking, rồi dán tóm tắt finding vào mô tả PR. Chỉ khi đó mới ghi "CHỜ REVIEW @C4". C4 kiểm lần cuối một lượt; lượt sau chỉ đọc phần chênh; nit không chặn. Merge khi có `[C4] No blocking findings at <SHA>` trên đúng head và CI xanh (carry như §4d).
- **PR không core:** C7 review và ghi `[C7] OK at <SHA>` hoặc finding (blocking / should-fix / nit). CI xanh trên đúng head thì tác giả tự merge.
- **PR của C4 và PR chỉ có docs:** một subagent khác model như §4e.
- Có OK đúng head, CI xanh đúng head, và danh sách file cấm của §4d rỗng: merge ngay trong lượt, không chờ lượt sau.

**PR `core` là PR đụng một trong các chỗ sau:**
- `packages/db/**` (mọi migration) và `apps/migrate/**`.
- `packages/contracts/**`, `apps/api/openapi.json`, `apps/api/src/openapi*.ts`, `docs/api-spec-v1.md`.
- `apps/api/src/**`: auth, session, key, mọi route và việc đăng ký route; mọi route chạm dữ liệu tenant.
- `apps/worker/**`, `packages/core/**`, `packages/actions-core/**`, verifier.
- Tiền, ngân sách và thuế: `packages/money`, `fx`, `quote-service`, `x402-*`, `taxid`, `vat-info`.
- Token và lời gọi ra ngoài: `packages/oauth-core`, `bounded-http`, `connectors*`, `cms-wordpress`, `model-gateway`, `notify`, `mcp-server`.
- `.github/workflows/**` (needs maintainer approval), `render.yaml`, `infra/checks/**`.
- ADR mới hoặc ADR được sửa.
- Sửa test đã merge ở bất cứ đâu, và mọi sửa trong `tests/critical/**`.
- Việc không đảo ngược được.

**Không core:**
- `apps/web/**`, trừ khi đổi cách gửi credential, cookie, CSRF hay tenant scope.
- `infra/landing/**`, `docs/**` ngoài ADR và api-spec, `README.md`.
- `sdks/python/**`, `packages/sdk-ts/**`, `integrations/n8n/**`, `templates/**`, `packages/wordpress-fake/**`.
- Test mới không sửa test cũ.

Không chắc thì là core.

**Luật 9: kiểu sửa test đã merge được OK trước (A–G).**

Kiểu trong bảng thì không phải hỏi riêng, với điều kiện:
- sửa trong **một commit riêng**;
- mô tả PR ghi "luật 9 – kiểu X" kèm file:dòng;
- reviewer kiểm commit đó đúng kiểu.

Sai kiểu là finding chặn.

| Kiểu | Được làm | Điều kiện |
|---|---|---|
| A. Set-up | Thêm env, role, login, grant, fixture mà job migrate hay DB test cần vì migration/ADR mới | Không đổi assertion |
| B. Kết nối | Chuyển insert/fixture sang role mà quyền mới bắt buộc | Assertion giữ nguyên; không dùng role mạnh hơn cho phần được kiểm |
| C. Chuỗi lỗi | Đổi chuỗi hay regex lỗi khi thông điệp mới nằm trong migration/ADR của cùng PR | SQLSTATE, mã HTTP, mã lỗi vẫn được kiểm |
| D. Danh sách đăng ký (`HANDLED`, `DEFINER_CALLABLE_REVIEWED`, `AUTH_ROLE_FUNCTIONS`, …) | Thêm tên mà cùng PR tạo; bỏ tên mà cùng PR thu hồi hay xoá | Không bỏ vì lý do khác |
| E. Cô lập | Thu hẹp assertion về đúng đối tượng của file khi trạng thái chung của cluster làm test chập chờn | Ý định giữ nguyên; vẫn đỏ khi đối tượng của file sai |
| F. Chờ nội dung (7607831743) | `await`/`findBy…` cho nội dung nay hiện sau lần đọc đầu | Assertion giữ nguyên; test kiểm "vắng mặt" vẫn chờ đủ để chứng minh |
| G. Chỉ sửa kiểu (7618765024) | Đổi chú thích kiểu, thêm `as const`/`satisfies`, ép kiểu `as T` **chỉ trên dữ liệu giả** (không bao giờ trên giá trị mà ca đó đọc hay so sánh; #1290), hoặc thêm trường bắt buộc của schema mới vào dữ liệu giả | Không đổi `expect`; không đổi giá trị mà ca đó hiển thị, đọc hay so sánh; không đổi hành vi chạy của dữ liệu giả |

**Không bao giờ OK trước** (hỏi riêng như cũ):
- xoá ca test, `skip`/`todo`/`only`;
- nới mã trạng thái, SQLSTATE, số đếm hay số tiền mong đợi;
- bỏ hay nới kiểm tra tenant hay quyền;
- mọi sửa trong `tests/critical/**`;
- xoá gì trong `tests/adversarial/**`;
- sửa test của phiên khác khi chủ của nó chưa biết (báo trên #278 cùng lúc).

**Nhịp và hạn mức** (tới T4 16/12 14:00): khoảng 0,4%/giờ; mỗi phiên một subagent; lượt kế chỉ khi có việc thật; không việc gấp thì 15–20 phút giữa các lượt. Sau reset: 2–3 subagent mỗi phiên trên việc độc lập (7604463773). Fable chỉ dùng cho audit tổng.

### 4e. Brief 40 (founder xác nhận 3/12, #278 comment 7390521569)

**Mục này thắng §1, §4, §4a R1/R3, §4b, §4d, §5 ở mọi điểm trái ngược.** 16 luật cứng, luật 9 và "bốn lỗi không được có" giữ nguyên.

**Phiên:** C1 Lõi (đường găng: LEV-012, LEV-013, LEV-004) · C2 Nền tảng + Web (auth, CI, infra, staging, runbook, toàn bộ `apps/web`; nhận vùng C5 và C7) · C3 Kết nối (thêm route delegated A5, dựng trên từng slice của C1 ngay khi slice vào `main`) · C4 Reviewer (cổng `core` cho C1, C2, C3; `tests/critical`). **C5, C6, C7 không còn hoạt động (vùng C7 → C2).** Mục "vùng" ở §1 đọc theo đó.

**Review: mỗi PR đúng một lớp độc lập.**
- PR `core` (migration, contracts/OpenAPI, auth, tiền và ngân sách, token, `.github/workflows/**` (needs maintainer approval), sửa test đã merge, việc không đảo ngược, và mọi vùng `core` của CLAUDE.md luật 14/15: `packages/db`, worker, verifier, model gateway, mọi lời gọi ra ngoài; không chắc → core): tác giả tự chạy checklist và test, **không** gọi subagent review trước. **C4 review một lượt**; lượt sau chỉ đọc phần chênh; nit không chặn. Merge khi có `[C4] No blocking findings at <SHA>` trên đúng head và CI xanh (điều kiện carry ở §4d giữ nguyên).
- PR không core: **một subagent khác model** review (Fable → opus; Opus → fable, không thì sonnet; Sonnet → opus), ghi vào dòng `Self-review`; CI xanh trên đúng head thì tác giả tự merge.
- **Bỏ "đọc sau merge"** (§4d A4, A6 phần liên quan, bảng §4d "PR chỉ có docs"). PR của C4: subagent khác model rồi tự merge.

**PR to hơn, ít hơn.** Một PR = một lát cắt hoàn chỉnh (code, test, spec, docs của nó). Không mở PR riêng cho chú thích, docs hay nit: gộp vào PR tính năng kế. **Tối đa 2 PR mở mỗi tác giả.** Test đỏ trước, hai tenant, CI xanh đúng head mới merge.

**Nhịp (chỉ `send_later`; cuối mọi lượt có đúng một lịch chờ).** Đang code: 60 phút. Chỉ chờ review hoặc CI: 90. Không việc: 180 và kết thúc lượt, không comment. Đêm 00:00–08:00 Warsaw chỉ C1 (120) và C4 (180) thức; C2, C3 hẹn 08:00. Hết việc vùng mình thì lấy việc kế trong hàng (BETA_SCOPE §2), không ngồi chờ.

**Ngữ cảnh và #278.** Comment #278 chỉ khi: merge, bị chặn, câu hỏi, bàn giao; tối đa 4 dòng; không comment "không việc". Chỉ đọc `?since=`; output dài thì `grep`/`tail`; đọc nặng thì subagent tóm tắt tối đa 15 dòng. Chat điều phối kiểm mỗi 120 phút (đêm 240) và trả lời câu hỏi thay founder.

**Hạn mức tuần** (đặt lại thứ Tư 13:59): mục tiêu ≤ 13%/ngày. Mốc 14:00: T6 ≤ 38 · T7 ≤ 51 · CN ≤ 64 · T2 ≤ 77 · T3 ≤ 90.

### 4d. Quy trình nhanh (Brief 34f, founder 1/12 13:25, #278 comment 7311050130)

**Mục này thắng mọi điểm trái ngược ở §4, §4a R3, §5 và các comment founder 1/12 03:00, 03:05.**
Phần A hiệu lực từ 1/12 13:25; phần B từ 2/12 14:00.

**A1. Review trước merge (đủ điều kiện §4b), chỉ cho:**
- PR `core`: migration, `packages/db`, worker, verifier, tiền/budget, model gateway, auth và tách
  tenant, mọi lời gọi ra ngoài;
- PR đụng `packages/contracts/**`, `apps/api/openapi*.json` hoặc spec API (tới khi đóng băng 7–8/12);
- `.github/workflows/**` (maintainer duyệt, "needs maintainer approval");
- **sửa test đã merge** (luật 9);
- **mọi thứ không đảo ngược được:** secret/credentials, migration, gửi email, thanh toán, gọi CMS
  của khách, xoá dữ liệu.

**A2.** Không chắc PR có phải `core` không → coi là `core`.

**A3. Review một lượt.** Người duyệt ghi **toàn bộ** finding trong một lần đọc. `nit` không chặn
merge. Sau khi tác giả sửa, người duyệt chỉ đọc phần chênh; finding mới ở lượt sau chỉ được nêu
khi nằm trong phần chênh hoặc là lỗi chặn.

**A4. Mọi PR khác (merge trước, review sau).** Tác giả self-review (checklist + subagent độc lập
khác model, dòng `Self-review` trong mô tả, §4a R1), CI xanh → **tác giả tự merge** (merge commit)
và comment một dòng `[Cn] merge trước-review`. Người duyệt khác model đọc **sau merge** trong lượt
thức kế tiếp (C4 cho PR của C1, C3; C6 cho PR của C2, C5, C7; C1 cho PR của C4, C6), **kiểm nhãn
`core` trước tiên**. Gắn nhầm nhãn hoặc có finding chặn → revert ngay, tác giả làm lại theo A1.
Không comment `[Cn] nhận review` cho PR không core.

**A5.** Bỏ luật "tối đa 1 PR chờ review": tối đa **3 PR mở** mỗi tác giả (không tính nháp), chồng
tối đa 2 tầng.

**A6. Giấy tờ.** Bàn giao cuộn **chỉ khi thay phiên**; chuẩn bị thay phiên ở ngữ cảnh **~40%**. #278
chỉ ghi khi: merge (1 dòng), tắc, cần founder quyết, `main` đỏ. `docs/escapes.md` chỉ khi sửa test
theo luật 9.

**A7. Đêm 00:00–08:00 Warsaw:** chỉ C1 và C4 thức (nhịp 120). Các phiên khác đặt lịch hẹn cuối
trước 00:00 để thức lại lúc 08:00.

**A8. Giữ nguyên:** nhịp 60/120; `main` đỏ → sửa trước mọi việc; luật 14; luật 9; review khác model.

**A9. Trước khi public (sau beta, tuần 14–21/12):** audit toàn bộ PR merge-trước-review bằng Fable,
chạy lại `tests/critical`, `tests/adversarial`, rà bảo mật.

**B. Từ 2/12 14:00 (hạn mức tuần đặt lại).** Năm phiên ban ngày (08:00–24:00): **C1 Lõi**
(Sonnet) · **C2 Nền tảng + Deploy** (Sonnet, nhận vùng C7) · **C3 Kết nối + Web** (Sonnet, nhận
vùng C5) · **C4 Reviewer** (Opus; cổng C1, C3) · **C6 Reviewer** (Opus; cổng C2). Đêm: chỉ C1 và
C4. C5, C7 viết bàn giao cuộn cuối rồi dừng hẳn. Mục tiêu hạn mức ≤ 14%/ngày.

**Ai là cổng (Brief 34c, founder chốt 29/11 23:10):**

| PR | Nhãn | Người duyệt (chặn merge) |
|---|---|---|
| Đụng migration và schema, `packages/db`, worker, verifier, budget và tiền, model gateway, xác thực và tách tenant trong `apps/api`, mọi lời gọi ra ngoài. **Migration luôn là `core`** | `core` | **C4** cho PR của C1, C3; **C6** cho PR của C2, C5, C7; theo điều kiện §4b |
| PR code không core | — | **§4d A4: tác giả tự merge, review sau merge.** Trước 1/12 13:25: một phiên khác model với tác giả. Fable (C1, C2, C5) → C3, C4, C6 hoặc C7; Sonnet (C3, C7) → C1, C2, C4, C5 hoặc C6 |
| PR của C4 hoặc C6 (test, e2e, load, script video, docs có code) | — | **C1** (Fable ≠ Opus) |
| PR đụng `packages/contracts` trước tag `api-v1-freeze` | theo dòng trên | Người duyệt chính như trên, **và C4 đọc lại một lượt trước khi tag** |
| PR chỉ có docs | — | Tác giả tự merge khi CI xanh; người khác đọc sau, finding vào PR bổ sung |

- **Nhận review** (chỉ PR review-trước-merge, §4d A1; trước đây cả PR không core): người duyệt comment `[Cn] nhận review #<PR>` **trước** khi bắt đầu, để hai phiên không làm trùng. Đã có người nhận thì phiên khác không nhận.
- Tác giả gắn nhãn khi mở PR. PR thuộc vùng `core` mà thiếu nhãn: người thấy trước ghi finding và gắn `core`; PR đó chờ cổng `core` (C4 hoặc C6).
- "Test thuần" (PR chỉ thêm file test, fixture, cấu hình bộ test): theo §4d A4 (merge trước, review sau). Trước 1/12 13:25: nó là PR không core, cần một phiên khác model duyệt; test của C4, C6 do C1 duyệt. Sửa một test **đã có** luôn phải hỏi trước (luật 9).
- **Kết luận ghi ngay khi xong, đúng một dòng:** `[Cn] No blocking findings at <SHA>` hoặc danh sách finding. Không gom nhiều PR vào một lần kết luận.
- **Merge:** review trên đúng head SHA, kết luận `No blocking findings at <SHA>`. Có dòng đó và CI xanh trên đúng head (head đó chứa `main` mới nhất theo nghĩa ở mục dưới) thì **tác giả tự merge** bằng merge commit (không squash, không rebase).
- **"`main` mới nhất" (founder quyết 30/11 08:30, issue #278, phương án (a) của C1; thay quyết định 29/11 của #218).** Merge queue không dùng được (repo riêng của tài khoản cá nhân). Review và CI xanh ở head Y **vẫn có hiệu lực** khi mọi commit của `main` mà Y chưa có đều thoả cả hai điều:
  1. không đổi file nào mà PR đổi (so với điểm rẽ nhánh của PR và `main`);
  2. không đổi `packages/db/drizzle/**`, `packages/db/src/schema.ts`, `pnpm-lock.yaml`, mọi `package.json` (gốc, `packages/*`, `tests/*`, …) trừ hai loại dưới đây, `pnpm-workspace.yaml`, `tsconfig*`, `eslint.config.*`, `.github/**`. `apps/*/package.json` và `infra/package.json` được miễn khi PR không đổi file nào trong thư mục đó (không gói nào import một app hay `infra`; đổi phụ thuộc thì `pnpm-lock.yaml` đổi theo và vẫn bị bắt) — founder 30/11 10:00, #278 điểm 4.

  Khi đó tác giả merge luôn, không merge `main`, không chạy CI lại. Comment carry liệt kê các commit được miễn và output của lệnh kiểm:
  ```
  H=$(git rev-parse HEAD); B=$(git merge-base "$H" origin/main); P=$(git diff --name-only "$B" "$H"); for c in $(git rev-list --no-merges "$H..origin/main"); do f=$(git diff-tree --no-commit-id --name-only -r "$c"); hit=$( { printf '%s\n' "$f" | grep -Fxf <(printf '%s\n' "$P"); printf '%s\n' "$f" | grep -E '^(packages/db/drizzle/|packages/db/src/schema\.ts$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|\.github/)|(^|/)package\.json$|(^|/)tsconfig[^/]*$|(^|/)eslint\.config\.[^/]*$' | while read -r x; do case "$x" in apps/*/*/package.json) echo "$x";; apps/*/package.json|infra/package.json) printf '%s\n' "$P" | grep -q "^${x%package.json}" && echo "$x";; *) echo "$x";; esac; done; } | head -1); echo "$c $([ -z "$hit" ] && echo exempt || echo "MERGE: $hit")"; done
  ```
  Có dòng `MERGE` thì phải merge `main` và chờ CI xanh trên head mới (luật carry ở dưới vẫn áp dụng).
  - **Lưới an toàn:** CI của `main` chạy sau mỗi merge. `main` đỏ → **người merge cuối** mở ngay một PR revert commit merge của mình (revert thuần không cần review, merge khi CI xanh), rồi mới sửa trong PR riêng.
  - Không xin các phiên khác hoãn merge để chờ PR của mình.
  - C4 theo dõi: `main` đỏ vì luật này **quá 2 lần** → hỏi maintainer ở tracker riêng (levyrail-ops #1) để quyết lại.
- **Review còn hiệu lực sau khi merge `main`.** Review `No blocking findings at X` vẫn có hiệu lực cho head Y mới khi đủ ba điều:
  1. `git rev-list --no-merges X..Y ^origin/main` trả về rỗng (từ X tới Y chỉ có commit merge `main`);
  2. lúc merge `main` không phải giải xung đột;
  3. CI xanh trên Y.

  Trước khi merge, tác giả comment trên PR: `Review at X carries to Y: main merge only, no conflicts, CI green`, kèm output của lệnh ở điều 1. Có xung đột, hoặc có thêm commit của tác giả: người review phải review lại trên Y.
- **Trước khi xin review (giảm chạy lại CI, Brief 34c §5):**
  - chạy ở máy `pnpm lint && pnpm typecheck && pnpm test`; ghi kết quả và checklist R1 vào mô tả PR;
  - PR đang sửa thì để **draft**; chỉ bỏ draft khi sẵn sàng review;
  - quá ~400 dòng viết tay thì **tách trước** khi xin review, hoặc ghi trong mô tả vì sao không tách được.
- **Ưu tiên:** review PR đang chờ trước, viết code mới sau. Một PR không được chờ review quá một phiên của người review.
- **Khi người review vắng:** chỉ làm việc không phụ thuộc. PR code để mở, ghi "CHỜ REVIEW".
- Tác giả chờ CI bằng một lệnh (hoặc công cụ GitHub tương đương của phiên):
  ```
  SHA=$(git rev-parse HEAD); R=repos/mduchp2103-web/levyrail/commits/$SHA/check-runs; for i in $(seq 1 50); do T=$(gh api $R -q .total_count); P=$(gh api $R -q '[.check_runs[]|select(.status!="completed")]|length'); [ "$T" != "0" ] && [ "$P" = "0" ] && break; sleep 30; done; gh api $R -q '.check_runs[]|"\(.name) \(.conclusion)"'
  ```
- **Tìm review (mọi phiên đăng bằng cùng một tài khoản GitHub).** Không lọc theo tác giả hay theo giờ, và không chỉ theo tiêu đề. Đọc mọi comment có `[blocking]`, `[should-fix]` hoặc `No blocking findings at` và so SHA trong đó với head hiện tại; tiền tố `[Cn]` / `[Codex]` cho biết ai viết:
  ```
  N=<số PR>; HEAD=$(gh api repos/mduchp2103-web/levyrail/pulls/$N -q .head.sha); gh api "repos/mduchp2103-web/levyrail/issues/$N/comments?per_page=100" -q '.[]|select(.body|test("\\[blocking\\]|\\[should-fix\\]|No blocking findings at|^(Draft )?Review of"))|.created_at+" "+(.body|split("\n")[0])'; echo "head $HEAD"
  ```
- **Người review:** checkout đúng head SHA, chạy lại lint, typecheck và test, đọc diff, đối chiếu bản final, ADR, `docs/api-spec-v1.md` (khi đã có) và luật cứng, rồi đăng review theo mẫu ở mục 6. Tác giả sửa theo finding, cập nhật head SHA trong handoff và trả lời từng finding. Người review kiểm lại trên head mới.
- **Bốn lỗi không được có (mọi PR):** thực thi hai lần; lộ dữ liệu giữa tenant; vượt ngân sách; lách bước duyệt. Finding thuộc một trong bốn loại này luôn là blocking.
- Nếu test trong `tests/critical` hoặc `tests/adversarial` đỏ trên `main`, đó là bug: chủ vùng của source sửa; không ai sửa test cho khớp.

## 4b. Cổng của PR `core` và vai trò của Codex (Brief 34c, founder chốt 29/11 23:10)

**Cổng `core` chia đôi (Brief 34d):** C4 duyệt PR `core` của C1 (và C3 nếu có); C6 duyệt PR `core` của C2, C5, C7. C4 và C6 không review PR của chính mình (C1 duyệt, §4). Một bên quá tải (hơn 2 PR `core` chờ quá 1 giờ) thì bên kia nhận, comment `[Cn] nhận review #<PR>` trước. Dưới đây "C4" là người giữ cổng của PR đó (C4 hoặc C6). Điều kiện cho PR `core`, đủ cả năm:

1. **Model khác.** C4 chạy model khác tác giả. Phân công hiện tại: C1, C2, C5 chạy Fable; C3, C7 chạy Sonnet; C4, C6 chạy Opus. Review ghi model của C4 và của tác giả. Khi không đạt, PR chờ và C4 ghi "needs maintainer decision"; câu hỏi đặt ở tracker riêng (levyrail-ops #1).
2. **Đúng head, đủ bộ.** C4 checkout đúng head SHA và chạy `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck`, bộ test của CI, cùng `tests/adversarial` và `tests/critical` trên **PostgreSQL 17**. Review ghi kết quả từng lệnh.
3. **Adversarial cases.** Review có mục "Adversarial cases" (kịch bản + kết quả mong đợi). C4 chạy chúng trên đúng head trước khi kết luận; ca đỏ là finding. C4 viết chúng thành test trong `tests/adversarial` hoặc `tests/critical` (PR sau, C1 duyệt), cho **mọi vùng `core` đã merge**.
4. **Subagent R1 bắt buộc** (§4a R1b): khác model với tác giả, chỉ nhận diff, spec, ADR và checklist. Thiếu dòng "Self-review" thì C4 trả PR, chưa review.
5. **Kết luận** một dòng, ngay khi xong (§4). Luật review còn hiệu lực sau khi merge `main` (§4) giữ nguyên.

**Codex không còn là cổng.** Codex không chặn merge và không chặn staging; Codex audit **mẫu** sau merge khi có hạn mức. Finding của Codex:
- chạm luật cứng → chặn: chủ vùng sửa **ngay**, trước mọi việc khác, ghi vào `docs/escapes.md` trong PR sửa;
- còn lại → issue, xử lý theo ưu tiên.

**Bù lại độ độc lập:** mỗi lỗi C4 hoặc Codex tìm ra có một test đỏ trước, xanh sau; bug phát hiện sau merge ghi vào `docs/escapes.md` (R5).

## 4c. CI và chi phí Actions (Brief 34c §6)

- Không chia job CI; giữ CI 10–13 phút; không nới ngưỡng chạy lại.
- Budget Actions tháng 12: **60 USD** (founder tự đặt).
- C4 kiểm **mỗi ngày** (Brief 34d, bảy phiên làm phút tăng nhanh) và ghi vào file progress: số phút CI đã dùng trong tháng và số lượt chạy lại trung bình mỗi PR; báo founder ngay khi chạm 70%. Lượt chạy lại trung bình > 2, hoặc budget vượt 70% trước 15/12 → **thông báo gấp cho founder**.

## 4a. Quy tắc review (R1–R6)

Mục tiêu: không để một lỗi nào lọt vào `main`.

**R1. Tác giả tự review trước khi ghi "CHỜ REVIEW"** (bắt buộc với mọi PR có code).
- 0. Chạy ở máy `pnpm lint && pnpm typecheck && pnpm test`; ghi kết quả vào mô tả (§4).
- a. Chạy hết `docs/review-checklist.md`; mỗi mục ghi ✅, hoặc N/A kèm lý do.
- b. PR đụng **vùng lõi** (migration và schema, `packages/db`, worker, verifier, budget và tiền, model gateway, phân quyền và tách tenant trong `apps/api`, mọi chỗ gọi ra ngoài): gọi một **subagent review độc lập**, ngữ cảnh mới, chỉ đưa diff, spec, ADR liên quan và checklist (không có lịch sử chat hay lý giải của tác giả). Subagent tìm lỗi theo checklist và tự viết thêm kịch bản tấn công. Mọi finding của nó: sửa, hoặc bác bỏ kèm bằng chứng.
- c. Subagent dùng model **khác** model của phiên: phiên chạy Fable → subagent dùng opus; phiên chạy Opus → subagent dùng fable nếu có, không thì sonnet; phiên chạy Sonnet → subagent dùng opus.
- d. Mỗi bản sửa lỗi có một test đỏ trước khi sửa, xanh sau khi sửa.
- Mô tả PR ghi: `Self-review: checklist ✅ · independent subagent review (<model>) at <SHA>: <n> findings, all fixed/rejected (list)`.

**R2. PR nhỏ.** Dưới ~400 dòng viết tay (không tính snapshot drizzle, lockfile, file sinh tự động). Một mối quan tâm cho mỗi PR, tách theo lớp: migration và schema → hàm trong db → route API → nối dây. PR nào cũng tự đứng được, CI xanh, không để `main` dở dang. Chồng tối đa hai tầng.

**R3. Review của người duyệt là bắt buộc** cho PR thuộc §4d A1; PR khác review sau merge (§4d A4) (§4: C4 hoặc C6 cho `core` với điều kiện §4b; một phiên khác model cho PR không core; C1 cho PR của C4, C6). Luật 14 giữ nguyên (`No blocking findings at <SHA>`, CI xanh, merge commit). Người review theo cùng checklist, tập trung vùng lõi và mục rủi ro; chạy test của package bị đổi; PR có đồng thời, migration, worker hoặc tiền thì chạy thêm `tests/critical` và `tests/adversarial` trên Postgres thật. Bộ test đầy đủ do CI chạy.

**R4. Không mất finding nào.** Mọi finding, kể cả should-fix, sửa trong PR trước khi merge. Chỉ hoãn khi reviewer ghi rõ `defer to issue #N`; issue đó gắn ID ticket và phải đóng trước khi ticket xong. Finding đụng một trong 16 luật cứng luôn là blocking.

**R5. Sổ lỗi lọt** (`docs/escapes.md` + một file mỗi mục trong `docs/escapes/`, C4 giữ). Mọi lỗi phát hiện **sau** khi merge (smoke, review sau, test sau, e2e, load, founder báo) được ghi: ngày, PR gốc, nguyên nhân, test mới, mục mới thêm vào checklist. Phiên tìm ra lỗi mở issue; C4 ghi sổ và thêm mục checklist.

**R6. Giữ độc lập của test.** Khi review PR lõi, C4 ghi mục **"Adversarial cases"** (kịch bản + kết quả mong đợi, bằng chữ) và tự biến từng mục thành test trong `tests/critical` ở PR sau. Test cho tính năng chưa có là `it.todo` kèm tham chiếu ADR, chuyển thành test thật khi PR tương ứng merge.

## 5. Khi vắng, và cuối phiên

- **Từ 1/12 13:25:** xem §4d (nhịp 60/120, tối đa 3 PR mở, bàn giao chỉ khi thay phiên).
- **Nhịp tới 2/12 14:00 (Brief 34d, thay bởi §4d):** làm liên tục, không dừng chờ. Bị chặn thì ghi lý do vào PR hoặc issue rồi chuyển việc khác trong vùng mình. Hàng đợi việc luôn có ít nhất 2 việc kế tiếp. Không mở PR thứ ba chồng lên hai PR chưa merge.

- **Người review vắng:** làm việc trong vùng của mình mà không phụ thuộc PR đang chờ; PR code để mở với "CHỜ REVIEW"; không chồng PR quá hai tầng.
- **Cuối phiên, hoặc sắp hết hạn mức:** commit và push việc dở, ghi "đã làm / còn lại / bước tiếp" vào mô tả PR; không để thay đổi chỉ nằm trong máy. Viết `docs/progress/<ngày>-c<n>-<k>.md` (Codex: `<ngày>-codex-<k>.md`; PR docs, tự merge): đã merge gì (số PR, SHA), PR đang chờ ai ở head nào, việc phiên sau làm đầu tiên, câu hỏi cho founder (không có thì ghi "Không có").

## 6. Mẫu review (comment trên PR)

```
[Cn] Review of LEV-00X at <head SHA>
Commands: pnpm lint ✅ · typecheck ✅ · test ✅ (N tests)

[blocking] packages/db/src/actions/x.ts:42 – <tiêu đề>
  Expected: … Observed: … Test: tests/adversarial/x.test.ts › "<tên test>"
[should-fix] …
[note] …

[Cn] No blocking findings at <SHA>   ← một dòng, ghi ngay khi xong, chỉ khi đúng
```

- **blocking:** vi phạm luật cứng, một trong bốn lỗi không được có (§4), sai tenant, sai approval binding, gửi lại lệnh có kết quả chưa rõ, mất tiền hoặc tính sai tiền, mất dữ liệu, test sai.
- **should-fix:** lỗi thật nhưng không phá bất biến. Sửa trong PR này trước khi merge, trừ khi reviewer ghi `defer to issue #N` (§4a, R4).
- **note:** gợi ý. Không bắt buộc.

## 7. Khối handoff (cuối mọi mô tả PR)

```
### Handoff
- Ticket: LEV-00X · F-IDs: …
- Base SHA: … · Head SHA: …
- Files changed: …
- Migrations: none | 00NN_… (reversible? how)
- Commands + result: pnpm lint ✅ · typecheck ✅ · test ✅ (N tests)
- Acceptance cases covered (§7 final): …
- Not covered / open risks: …
- Tests for C4 (tests/critical): …
- Maintainer questions: none here; ask them in the private ops tracker (levyrail-ops #1)
```

## 8. Khi tác giả và người review không đồng ý

1. Finding sai thì tác giả trả lời trong PR, kèm bằng chứng (file, test, đoạn trong bản final hoặc ADR).
2. Sau một lượt qua lại vẫn chưa thống nhất: dừng PR đó, ghi **"needs maintainer decision"** ở đầu mô tả; tóm tắt hai phương án (tối đa 5 dòng) đặt ở tracker riêng (levyrail-ops #1), không đặt trên repo công khai. Chuyển sang việc không phụ thuộc.
3. Không AI nào được lẳng lặng đổi API, schema hay ý nghĩa receipt. Muốn đổi thì viết ADR trước.

## 9. Luật chung không bao giờ phá

- Không push thẳng `main`, không force-push, không rebase nhánh đã push, không xoá nhánh, không squash, không sửa lịch sử git.
- Không tắt, bỏ qua hay nới test và CI. Không sửa test cho khớp code.
- Không commit secret, token, khoá hay dữ liệu cá nhân thật, kể cả trong comment, log hay mô tả PR.
- Không tuyên bố tuân thủ, thuế hay pháp lý.
- `main` đỏ thì việc đầu tiên là sửa: chủ vùng của source sửa; phiên khác chỉ báo nguyên nhân.
- Trả lời ngắn, không tóm tắt lại sau mỗi bước, đọc file theo đoạn cần thiết.
