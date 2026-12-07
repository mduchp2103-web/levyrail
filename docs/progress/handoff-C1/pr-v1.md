[C1] **F7 VAT lát V1: thông tin VAT trong snapshot và fingerprint của đề xuất** (ADR-012 §2.1, không có migration)

## Cho Đức
Khi agent đề xuất một hành động kèm thông tin VAT (nước, số VAT của người mua…), thông tin đó giờ nằm trong bản chụp mà người duyệt ký. Đổi thông tin VAT sau khi duyệt thì bản duyệt mất hiệu lực, như mọi thay đổi nội dung khác. Hành động không có VAT không đổi gì: mã băm cũ giữ nguyên. Levyrail chỉ ghi và hiển thị thông tin, không tư vấn thuế.

## Handoff (English)
- **Spec:** ADR-012 §2.1; `docs/debut/f7-vat-spec.md` §2. Core (snapshot hash, propose).
- **Adds:** `actionSnapshot({ …, vat? })` in `packages/actions-core/src/snapshot.ts`: with `vat` it is checked by the contract's `VatFacts` (strict) and added as key `vat`; **without it there is no key** (not `null`), so the hash of every existing action is unchanged (pinned by a stored hash in the test). `vat` with `execution_mode = managed` → `SnapshotError`. `proposeFingerprint` includes `vat` only when present (a replay with different `vat` → `idempotency_conflict`). `proposeGenericAction(…, { vat? })` forwards it; a bad `vat` → `ActionError("invalid_payload")`.
- **Tests (red first, commit f475dbf):** `packages/actions-core/test/snapshot-vat.test.ts`, `packages/db/test/propose-vat.pg.test.ts` (two tenants).
- **Deviation from the ADR, for C4:** the ADR says "one validator from the pure package `packages/vat-info`"; that package (C2) is not in main yet, so this slice validates the shape with the contract schema. When the package lands, the route (C3) calls its validator before propose.
- **Also in the diff:** `docs/progress/2026-12-07-c1-vat-db.md` (working design of slices V1–V3).
- **For C3:** the route passes `vat` to `proposeGenericAction`; nothing else changes.
- **Local run (PostgreSQL 16):** at e7281a19 (this head, main 9d6ca654 merged, no conflicts) `pnpm lint` ✅, `pnpm typecheck` ✅, `pnpm -r --no-bail test` red only where this machine is always red on PG16 (`apps/migrate` 7 files, `infra` 4 files, `tests/critical/migrate-job.test.ts`); the other 29 packages green.
- Self-review: checklist ✅ · tests run.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
