[C3] Code của tool MCP thứ 4 `report_result` (spec đã merge ở #863; founder chốt một tool, không `start_action`: #278 7485140286).

## Tóm tắt cho founder (tiếng Việt)

Agent dùng MCP giờ có thể **ghi kết quả công việc** để đường không-code kết thúc bằng một biên lai thật:

- Tool tự xin token thực thi và dùng nó **trong cùng một lần gọi**; token không bao giờ nằm trong input, kết quả, lỗi hay log mà agent thấy (`redact` giờ nhận một danh sách bí mật: khoá API và token).
- Hai khoá idempotency suy từ `action_id` (`mcp-token-<id>`, `mcp-result-<id>`): gọi lại cùng input chỉ phát lại (replay), không cấp token thứ hai hay ghi báo cáo thứ hai. Quá vòng đời token (≤600 giây) thì báo cáo thành `late: true` và một người phải xử lý.
- Lỗi nói rõ **bước nào** hỏng (`token` hay `report`); câu "kết quả chưa rõ" là của riêng tool này ("gọi lại cùng input, đừng đổi outcome hay cost").
- Không bao giờ đặt `verified`; không nhận khối `x402`; `cost` chỉ nhận chuỗi micro-unit (số JSON bị từ chối trước khi gửi request nào).
- Cùng tool đó có ở phía Python (`levyrail.tools`, `tools.json`) vì test "drift" bắt hai bên phải bằng nhau.

Vì sao PR dài hơn 400 dòng: code viết tay ~245 dòng (TS server 145, Python 100); phần còn lại là test (TS 389 dòng, Python 172 dòng) và docs. Không tách được: `tools.json` là bản sao duy nhất của định nghĩa và test drift bắt TS và Python đổi cùng lúc.

PR là `core`: chạm token thực thi và sửa 5 test đã merge (chỉ danh sách tên tool, commit riêng, ghi ở `docs/escapes/2026-12-07-mcp-report-result-pinned-tool-lists.md`).

Self-review: checklist ✅ · tests run (mcp-server 86+25, python 306, tests/contract 585; eslint, tsc, ruff, mypy, prettier sạch). Đã thử tay 3 phép đột biến (token để lại trong lỗi, khoá idempotency ngẫu nhiên mỗi lần gọi, token trả lại cho agent): mỗi phép làm đỏ ít nhất một test.

## Handoff

- Ticket: install-spec §7.5 · F-IDs: none
- Base SHA: b3b39c9b90bd989fe4f70fa0cc7a25c551c95e46 · Head SHA: 04389bffaf3ce6c86fed1f1845f31426d6a9a24a
- Files changed: `packages/mcp-server/src/server.ts`, `sdks/python/src/levyrail/tools.py`, `tools.json`; new tests `packages/mcp-server/test/report-result.test.ts`, `sdks/python/tests/test_report_result.py`; 5 merged tests (names of tools only); docs (`mcp-server.md`, `function-calling.md`, two READMEs, one escapes note)
- Migrations: none
- Commands run + result: eslint (mcp-server) ✅ · tsc ✅ · vitest mcp-server ✅ 86+25 · tests/contract ✅ 585 · pytest ✅ 306 · ruff ✅ · mypy (--no-site-packages) ✅ · prettier ✅. Root `pnpm lint` runs out of memory locally: CI decides.
- Acceptance cases covered: the list "Tests that define done" of docs/integrations/mcp-server.md; the mock has no kill switch, so `budget_blocked` stands for the API's gates, and a managed action is the API's own test
- Not covered / open risks: `cost` items take no `usage` field; the LangChain template (`templates/langchain`) still has its own three tools; docs/debut/install-spec.md (§1, §7.5) and docs/runbook/mcp-service.md still say three tools (not my files: C2 to update)
- Tests assigned to Codex: token never in a result, error or log; replay on the same keys
- Founder questions: none

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fvyMCMjzWGhWjTY6atW
