[C3] #856 · Hợp đồng x402: biên lai thêm `resource_query_sha256` (tuỳ chọn)

**Tóm tắt (tiếng Việt):** Theo ADR-009 §2.3a (đã ở main qua #857), tài nguyên x402 là origin + path; phần query không lưu nguyên văn mà chỉ lưu mã băm. PR này thêm trường tuỳ chọn `resource_query_sha256` vào biên lai x402 trong hợp đồng API, cập nhật đặc tả §4.14, sinh lại OpenAPI và SDK TS/Python. Trường là tuỳ chọn và có thể null, nên biên lai cũ vẫn hợp lệ (chỉ thêm, đúng luật đóng băng OpenAPI). Phần lưu và tính băm ở DB/route là của C1.

Self-review: checklist ✅ · tests run (tests/contract: 32 file, 588 test xanh; typecheck contracts xanh; OpenAPI sinh lại không lệch).

```
## Handoff
- Ticket: #856 (ADR-009 §2.3a)
- Change: `X402Receipt` gains `resource_query_sha256: Hash | null` (optional) after `resource`; spec §4.14 describes the query rule (accepted, stored only as SHA-256 of the raw query); regenerated apps/api/openapi.json, sdk-ts and apps/web generated types, sdks/python schemas.py.
- Compatibility: additive only; absent or null both valid.
- Tests: tests/contract/api-x402-query.test.ts (3: absent, null, hash ok; non-hash rejected).
- Not in this PR: computing/storing the hash (C1, db + x402-payment).
- Risks: none known; field is optional.
```

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fvyMCMjzWGhWjTY6atW
