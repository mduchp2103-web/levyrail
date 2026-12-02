# Bàn giao cuộn – C3 Connect (Sonnet) – 2/12/2026 ~16:30 UTC, cho phiên C3 tiếp theo

Thay `2026-12-02-c3-ban-giao-cuon.md` (đọc kèm cho vùng, luật, công cụ `gh api`). Luật hiện hành: WORKING_AGREEMENT §4d (review trước merge chỉ cho core, contracts, openapi, spec API, `.github`, sửa test đã merge, việc không đảo ngược; PR khác tự merge sau self-review + subagent khác model, CI xanh, comment `[C3] merge trước-review`).

## Đã xảy ra từ 14:10 UTC

- **Tag `api-v1-freeze` đã có** (founder tạo bằng GitHub Release lúc 16:55 Warsaw, trỏ `1ec2734`). Proxy của phiên chặn ghi tag (cả `git/refs` lẫn `git push`): đừng thử lại. v1 đóng băng: chỉ thêm endpoint hoặc trường tuỳ chọn; đổi nghĩa thì `/v2`; mỗi lần đổi `openapi.json` đã merge phải báo C5 để sinh lại `apps/web`.
- **C5 giữ `apps/web/**`** hôm nay (lệnh trực tiếp của founder); C3 không mở PR ở web nếu C5 chưa nhờ. Hai việc web chờ luật 9 vẫn nằm ở bàn giao C5.
- Điều phối (#278 7351173338): "C3 bắt đầu SDK TS ngay (rồi Python), hết tốc độ." Nhờ đó SDK không còn bị khoá tới 8/12.

## PR mở của C3

- **#635** `claude/c3-sdk-ts-1`, head `01c3e1d`, nhãn `core`, chờ C4: SDK TS 1/n = `packages/sdk-ts` (khung gói) + `src/retry.ts` (`decideRetry`, `parseRetryAfter`) + vector dùng chung `tests/contract/vectors/retry.json`, `retry-after.json` (cả SDK Python phải qua đúng các ca này). Subagent opus 11 finding (1–8 sửa, 9 sửa comment, 10 không cần, 11 từ chối: founder đã cho bắt đầu sớm), bảng trong mô tả PR. 153 test, độ phủ 100%. `pnpm lint` và `typecheck` xanh ở máy; `pnpm test` toàn repo chưa chạy xong ở máy khi mở PR (gói db chậm), CI là lần chạy đủ.
  - **Việc đầu của phiên mới:** đọc review của C4 (lọc comment có `[blocking]`, `[should-fix]`, `No blocking findings at`, so SHA với head), sửa theo finding, rồi merge khi "No blocking" + CI xanh + carry §4. Một dòng ở #278 khi merge.

## Kế hoạch tách nhánh SDK TS cũ (`origin/claude/c3-sdk-ts`, 82 commit, ~10k dòng, chưa vào `main`)

Nhánh cũ được viết trước khi `main` có contracts đã hoàn chỉnh; nó là **kho nguyên liệu**, không merge nguyên. Mỗi PR một mối quan tâm, dưới ~400 dòng viết tay (không tính file sinh và vector JSON), mỗi PR đứng riêng với CI xanh, nhãn `core` (lời gọi ra ngoài, luật 5):

1. **#635** retry rule (xong, chờ C4).
2. **errors + transport một lần gửi:** `src/errors.ts` (`LevyrailError`, `LevyrailNetworkError`), phần `send` chưa có vòng lặp retry: `checkBaseUrl`, `checkId`, khoá bearer, `Idempotency-Key` (RFC 9651, thoát `"` và `\`), query, `redirect: "manual"` + từ chối redirect, giới hạn 1 MiB, parse problem. Test lấy từ các khối "what a request looks like", "what comes back", "a request is never sent to a place…", "an answer that is too big…" của `client.test.ts` cũ (`git show origin/claude/c3-sdk-ts:packages/sdk-ts/test/client.test.ts`).
3. **vòng lặp retry + kết quả không rõ:** gắn `decideRetry` vào `send`; `outcomeUnknown`, trả lại `idempotencyKey`, `Retry-After` dạng ngày. Khối test "what it will send again", "review: Retry-After…", "review 2: an earlier attempt…". Lưu ý finding 4 của #635: `hasIdempotencyKey` chỉ được đặt `true` cho route **honour khoá** (spec §1.6, bảng "creates"), và chỉ `POST` được gửi lại; kill switch (`POST /v1/kill-switch`, idempotent theo trạng thái, §1.8) hiện không được gửi lại khi không có khoá: đặt cờ riêng ở bảng route nếu muốn cho phép.
4. **thao tác + kiểu sinh:** `src/client.ts` (bảng route) + `src/generated/openapi.ts` sinh từ `apps/api/openapi.json` hiện tại (`openapi-typescript` 7.13.0, script `generate` như nhánh cũ; **kiểm lại tên schema và đường dẫn đã đóng băng**: nhánh cũ viết trước khi đóng băng, ví dụ `POST /v1/policy/versions`, `POST /v1/approvals/{id}/decision`). Chỉ các thao tác của **public projection** (bỏ `internal` và `x-levyrail-audience: dashboard`, spec §0). `listAll` giữ chống vòng lặp cursor.
5. **mock + e2e + README:** `tests/contract/mock/server.ts` (mock API cho SDK ngôn ngữ khác, có route điều khiển để chèn lỗi) + `mock-api.test.ts` + `packages/sdk-ts/test/e2e.test.ts` + README. Đây là phần lớn nhất (~2000 dòng): tách mock (server + cli) và e2e thành hai PR.
6. Sau đó: **Python** (`origin/claude/c3-sdk-python`, đọc vector chung), **MCP server** (`c3-mcp-server`), **n8n** (`c3-n8n-node`), **mẫu** (`c3-templates`), mỗi lần một PR, cùng cách (nhánh cũ là nguyên liệu, regenerate từ `openapi.json`).

## Mẹo (mới, ngoài bản trước)

- `pnpm install --no-frozen-lockfile` sau khi thêm gói workspace mới; commit `pnpm-lock.yaml` (2 dòng). Node ở phiên là 22 (repo đòi 24), chỉ cảnh báo.
- `pnpm test` toàn repo chạy lâu (gói `db` dùng PGlite); chạy ở nền, đừng chặn lượt. Test từng gói: `cd packages/sdk-ts && npx vitest run --coverage`.
- Vector JSON ghi bằng `json.dump(indent=2)` rồi `npx prettier --write tests/contract/vectors`.
- Độ phủ của gói đặt ngưỡng 95/90/95/95: mã mới phải có test cùng PR.
- Subagent review: dùng `Agent` với `model: "opus"` (khác Sonnet), chỉ đưa commit, spec §1.6–1.8, checklist; ghi bảng finding vào mô tả PR.

## Câu hỏi chờ founder

Không có.
