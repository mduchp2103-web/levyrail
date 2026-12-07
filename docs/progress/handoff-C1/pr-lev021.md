[C1] **LEV-021 spec: cảnh báo "agent báo xong nhưng không thấy"** (chỉ tài liệu)

## Cho Đức
Bản mô tả ngắn trước khi code. Levyrail cảnh báo khi lần đọc lại độc lập kết luận "sai" trong khi action đã được báo thành công. "Không đọc được" (timeout, nhà cung cấp sập) không tính là sai. Mỗi action ghi một lần, gửi webhook ngay; Telegram/Slack/email đi cùng phần lõi của F2. Bản v1 không tự bật kill switch.

## Handoff (English)
- **Scope:** `docs/debut/f8-verification-mismatch-spec.md` only.
- **Decides:** mismatch = run concluding `FAILED` for an action `SUCCEEDED` with `claimed_by` `report` or `dispatch`; `UNKNOWN` never a mismatch; append-only `verification_mismatches` (unique `action_id`) written in `recordVerification`'s transaction; outbox event `action.verification_mismatch` (id `mismatch:<action id>`); additive receipt field `verification.mismatch` (C3's contract); `listVerificationMismatches`; 8 tests.
- **Split:** C1 migration + db + worker; C3 contract, message text, route.
- **Tests:** none (docs).
- Self-review: checklist N/A (docs only) · tests run: n/a.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
