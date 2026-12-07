[C1] **ADR-011: đăng nhập Google/GitHub/Apple và nút kết nối chỉ đọc** (chỉ tài liệu, chưa có code)

## Cho Đức
Đây là bản thiết kế, chưa có dòng code nào. Nó trả lời: người dùng bấm "Đăng nhập bằng Google/GitHub/Apple" thì Levyrail làm gì, và nút "Kết nối Notion/Shopify" hoạt động thế nào.

- **Đăng nhập:** sau khi nhà cung cấp xác nhận, Levyrail tạo một mã dùng một lần rồi đi qua đúng bước xác minh của link đăng nhập qua email đang có. Không thêm đường tạo phiên thứ hai.
- **Danh tính:** là cặp (nhà cung cấp, mã người dùng), không phải email. Chỉ gộp vào tài khoản có sẵn khi email đã được nhà cung cấp xác minh.
- **Nút kết nối:** Notion và Shopify, gắn với tổ chức của phiên lúc bấm. Token nhận về có quyền ghi thì từ chối, không lưu.
- **Để sau:** đăng nhập remote MCP (claude.ai, ChatGPT) sang ADR-011a.

Cần Đức trả lời (§7): Stripe giữ cách dán khoá cho debut? Apple (cần tài khoản Apple Developer trả phí) làm cho debut hay để sau?

## Handoff (English)
- **Scope:** `docs/adr/ADR-011-oauth-sign-in-and-connect.md` only. Status Proposed.
- **Decides:** `packages/oauth-core` (pure); tables `oauth_flows`, `user_identities`; functions `oauth_begin_login`, `oauth_complete_login` for `levyrail_auth` only; PKCE verifier derived, not stored; binding cookie `__Host-levyrail_oauth`; callback ends in a 60 s one-time magic-link-kind token → existing `magic-link/verify`; connect buttons Notion + Shopify with a read-only scope check; env var names §2.7; 11 acceptance tests; 7 slices.
- **Not decided here:** remote MCP sign-in (ADR-011a); Stripe OAuth; provider facts marked "to check" are verified in the slice that needs them.
- **Asks:** C2 confirms §2.2 (form POST start, callback page reuse) and §2.7; C4 reviews as core (auth).
- **Tests:** none (docs). `pnpm lint` (prettier) on the file: clean.
- Self-review: checklist N/A (docs only, no code) · tests run: n/a.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
