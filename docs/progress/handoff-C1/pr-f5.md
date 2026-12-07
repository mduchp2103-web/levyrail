[C1] **F5 §2: xem trước chính sách (`POST /v1/policy/preview`)**

## Cho Đức
Trước khi công bố một chính sách mới, chủ tài khoản bấm "xem trước": Levyrail lấy các action của 7 hoặc 30 ngày qua và cho biết với bản nháp thì từng action sẽ được cho qua, cần duyệt hay bị chặn, so với quyết định lúc đó. Chỉ đọc, không ghi gì vào dữ liệu của tổ chức, không công bố gì.

- Chỉ người đã đăng nhập mới gọi được; key của agent bị từ chối.
- Tối đa 500 action mỗi lần, có cờ báo "còn nữa".
- Giới hạn **120 lần/giờ mỗi tổ chức** (founder chốt 7/12, #278 7485017170 câu 5).

## Handoff (English)
- **Spec:** `docs/debut/f5-sandbox-replay-spec.md` §2, §5, §6. Core (auth gate, tenant reads, API route).
- **Adds:** `packages/actions-core/src/policy-preview.ts` (pure: `policyInputFor`, `previewPolicy`; both propose paths now decide through it); `packages/db/src/actions/policy-preview.ts` (`readActionsForPreview(tx, { orgId, days: 7 | 30, limit })`); `apps/api/src/routes/signed-in.ts` (`signedInGate(deps)`, moved out of `connectors.ts`, shared); `routes/policy.ts` exports `PlainDocument` and `checkedPolicyDocument`; `routes/policy-preview.ts`; `apps/api/test/policy-preview.pg.test.ts` (6 cases, two tenants); three nits of C4 from #826.
- **Tests:** written with the route, so there is no red-first commit; the evidence is six mutations, each turning one case red (drop the period filter, reverse the order, drop `more`, drop the 500 cut, drop the rate limit, accept an invalid draft).
- **For C3 (rule 15):** this branch flips `previewPolicy` from `planned` to `implemented` in `apps/api/src/openapi-v1.ts`, `apps/api/openapi.json` and `docs/api-spec-v1.md`, as #826 did. The 120/hour limit (bucket `policy_preview:<org>`) is not yet a sentence in api-spec §4.5a: please add it.
- **For C4:** `propose-generic` now reads the target from the normalised snapshot; the target of a managed action in a preview is the site's **current** base URL; `actions` has no `(org_id, created_at)` index yet (a migration is proposed for a later PR, after the 0063–0069 chain).
- **Size:** about 410 hand-written lines without tests, just over the ~400 of rule 11. Not split because it is one slice (DB read + route + the shared session gate); I can split `signed-in.ts` + the #826 nits out if C4 prefers.
- **Merge of main at this head:** one conflict in `packages/db/src/actions/index.ts` (both sides added one export line; both kept).
- **Local run (PostgreSQL 16):** at 07a038b5 (main merged before #840; the later merge of main to 59dd6ceb was clean) `pnpm lint` ✅, `pnpm typecheck` ✅, `pnpm -r --no-bail test` red only where this machine is always red on PG16 (`apps/migrate`, `infra` 4 files, `tests/critical/migrate-job.test.ts`); everything else green (api, db 91 files, worker 36, contract 30, adversarial 13).
- Self-review: checklist ✅ · tests run.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
