[C3] Giới hạn tốc độ cho cổng HTTP của MCP (issue #844, phần 1 và 3; Điều phối 7485344186): một tenant gửi dồn, hoặc một đống key rác, không được làm tenant khác bị từ chối.

## Tóm tắt cho founder (tiếng Việt)

Mọi request của MCP tới API từ **một địa chỉ egress duy nhất**, nên bucket per-IP của API coi mọi người dùng MCP là một. PR này thêm giới hạn **ngay trong dịch vụ MCP**, trước khi tốn một lệnh gọi API:

- **Theo key** (SHA-256 của key, không lưu key): 120/phút. Tenant A chạm trần thì tenant B (key khác, cùng địa chỉ) vẫn được phục vụ.
- **Theo địa chỉ cho request không có key hoặc key sai dạng**: 30/phút (vốn đã là `401`).
- **Trần chung theo địa chỉ**: 600/phút, chặn việc xoay key rác. IPv6 gom theo /64.
- Vượt trần: `429` + `Retry-After`, không có key, hash hay địa chỉ trong câu trả lời. Bộ nhớ có chặn trên (LRU, mặc định 10000 mục mỗi bucket).
- Một request chỉ được đếm khi **mọi** bucket cho qua: bị trần địa chỉ từ chối thì không tốn lượt riêng của tenant, và ngược lại.
- Địa chỉ đọc đúng như API: phần tử thứ `LEVYRAIL_MCP_TRUSTED_PROXY_HOPS` tính từ **bên phải** của `X-Forwarded-For` (mặc định 0 = địa chỉ socket, bỏ qua header).

**Phụ thuộc, việc của C2 (không phải file của mình):** `render.yaml` phải đặt `LEVYRAIL_MCP_TRUSTED_PROXY_HOPS=1` cho `levyrail-mcp` (như API đang có `LEVYRAIL_TRUSTED_PROXY_HOPS`). Với mặc định 0 sau proxy của Render, mọi khách là một địa chỉ và các trần theo địa chỉ quá chặt (đóng, không phải mở). Cần xong **trước** khi MCP công bố cho người dùng. Nửa kia của #844 (bucket per-IP của API không gộp egress của MCP) cũng là của C2, PR này không đổi.

Self-review: checklist ✅ · independent subagent review (opus) at eaa271fe: 10 findings (0 blocking, 4 should-fix, 6 nit), all fixed or rejected at e36c9a81:

- fixed: bị trần địa chỉ từ chối vẫn tốn lượt riêng của key (đếm hai pha: nhìn hết rồi mới đếm); IPv6 một bucket mỗi /128 (gom /64); test rò rỉ không tìm hash của key; đồng hồ lùi giữ người gọi quá một cửa sổ; thiếu test "request ẩn danh bị từ chối không tốn trần địa chỉ" và "hops 0 bỏ qua header qua handler"; test rò rỉ phụ thuộc thứ tự; giá trị cấu hình rỗng và cửa sổ cố định (tới 2 lần ở mép) ghi vào spec.
- phụ thuộc, không sửa ở đây: `render.yaml` chưa đặt hops (C2, ghi ở trên).
- rejected: `/i` trên `lr_` của `KEY_SHAPE` (có từ trước; biến thể hoa/thường chỉ là key rác, bị trần địa chỉ chặn).
  Đã thử tay 5 phép đột biến (tin entry bên trái của X-Forwarded-For, một bucket chung cho mọi key, loại mục mới nhất thay vì cũ nhất, hops 0 tin header, đếm trước khi nhìn các bucket khác, không gom /64): mỗi phép làm đỏ ít nhất một test.

## Handoff

- Ticket: #844 (LEV-DEBUT install, parts 1 and 3) · F-IDs: none
- Base SHA: 12b97002 · Head SHA: e36c9a818c9ddd32f24682ea0ca727e3cfa197e8
- Files changed: `packages/mcp-server/src/rate-limit.ts` (new), `http.ts`, `http-main.ts`, `index.ts`; `test/rate-limit.test.ts` (new); `docs/integrations/mcp-server.md` (spec section, written first in its own commit)
- Migrations: none
- Commands run + result: eslint (mcp-server) ✅ · tsc ✅ · vitest mcp-server ✅ 89 (the 62 old ones unchanged) · prettier ✅. Root `pnpm lint` runs out of memory locally: CI decides.
- Acceptance cases covered: the tests listed in the spec section (A at limit and B served; two keys one address; rotating junk keys bounded; window restart; no key/hash/address in a 429; left XFF entries ignored; no address means key only; LRU; bad config)
- Not covered / open risks: per-process buckets (N instances = N times); the API's own per-IP bucket (C2); `render.yaml` hops (C2); unverified keys still cost one API call each until the address cap
- Tests assigned to Codex: tests/adversarial two tenants through the MCP at the limit
- Founder questions: none

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fvyMCMjzWGhWjTY6atW
