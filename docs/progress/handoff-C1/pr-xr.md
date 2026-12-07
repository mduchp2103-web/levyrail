[C1] **x402: `resource` lưu theo origin + path, query chỉ lưu dạng băm** (ADR-009 §2.3a, không có migration)

## Cho Đức
Theo quyết định của anh ngày 7/12 (#278, câu 4): khi agent xin trả tiền cho một URL có tham số (`…/report?month=2026-11`), Levyrail chỉ lưu phần địa chỉ và đường dẫn; phần tham số chỉ lưu dạng băm, không lưu chữ, vì đó là nơi khoá API và token hay nằm. Bản duyệt vẫn gắn với cả URL: đổi tham số thì băm đổi, bản duyệt cũ không dùng được. Trước PR này URL có tham số bị từ chối hẳn.

## Handoff (English)
- **Spec:** ADR-009 §2.3a (new, first commit of this PR) and `docs/debut/f6-x402-wallet-limit-spec.md` §2. Core (snapshot content of a payment type).
- **Changes:** `packages/x402-payment/src/adapter.ts`: `parseResource` splits at the first `?`; the part before goes through `parseHttpsUrl` unchanged; the query (non-empty, nothing the URL parser would repair, whole URL ≤ 2 048) is kept only as `resource_query_sha256` (SHA-256 hex of its characters as sent). No query → no key. `target.url` has no query.
- **Tests:** `packages/x402-payment/test/adapter-query.test.ts`, red first (commit b82f327: 3 of 4 red), green after.
- **One line of a merged test changes (rule 9, for C4):** `adapter.test.ts` had `"https://api.example.com/x?key=1" → invalid_resource`. That is the behaviour the founder changed; the line now checks the bare `?`, which is still refused. Own sentence in commit 5d8449c. The adapter is not registered yet (#845), so no stored payload has the old form.
- **For C3:** issue #856 (additive receipt field `x402.resource_query_sha256`; the request contract must allow a query). Until then the receipt shows origin and path only; nothing in C3's area is touched here.
- **Local run (PostgreSQL 16)** at 5d8449cd (before the clean merge of main to ff2129c8): `pnpm lint` ✅, `pnpm typecheck` ✅, `pnpm -r --no-bail test` red only where this machine is always red (`apps/migrate` 7 files, `infra` 4 files, `tests/critical/migrate-job.test.ts`).
- Self-review: checklist ✅ · tests run.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
