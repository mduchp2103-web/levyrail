[C1] **ADR-011 lát 1: `packages/oauth-core`** (phần thuần của đăng nhập Google/GitHub và nút kết nối)

## Cho Đức
Viên gạch đầu tiên của "Đăng nhập bằng Google/GitHub": một gói thuần, chưa nối vào đâu, chưa có nút nào trên web. Nó làm các việc dễ sai nhất và đã được test riêng: tạo mã chống giả mạo cho mỗi lần đăng nhập, kiểm chữ ký của Google, chỉ nhận email mà nhà cung cấp xác nhận đã xác minh, kiểm chữ ký callback của Shopify. Không gọi mạng thật, không đụng database.

## Handoff (English)
- **Spec:** ADR-011 §2.1, §2.2 steps 2–3, §2.5 (Shopify), §5 test 1 (accepted, #852). Core (auth).
- **Adds** `packages/oauth-core` (about 330 lines of source, no dependency, `node:crypto` only; one line in `pnpm-lock.yaml`):
  - `secrets.ts`: `newState` (32 random bytes; only the SHA-256 is for the database), `sameToken` (constant time), `pkceVerifier` / `flowNonce` = HMAC of the state with a server secret under two labels (nothing stored), `pkceChallenge` (S256);
  - `providers.ts`: Google and GitHub descriptions, `authorizeUrl` (always `state` + S256; nonce for OpenID);
  - `exchange.ts`: `exchangeCode`, `readIdentity` (Google: verified ID token; GitHub: numeric id + the address that is primary **and** verified; the public profile address is never used);
  - `id-token.ts`: RS256 only, key by `kid` from the JWKS, `iss`, `aud` (+ `azp` for a list), `exp`, `iat`, `nonce`; `email` only when `email_verified === true`;
  - `shopify.ts`: `isShopifyShop`, `verifyShopifyHmac`;
  - `errors.ts`: closed failure codes; the provider's text is never carried.
- **Tests:** 16 cases in 2 files; written with the code (no red-first commit). Evidence: 22 source mutations, each red (list in `mutoc.py` of the session; one survivor led to a stronger case).
- **To check against the provider in the slice that calls it (ADR-011 §7.4), not proven here:** GitHub honours PKCE; Shopify signs the decoded values; the injected `fetch` must bound time and size and follow no redirect (slice 3 passes the bounded one).
- **Not here:** tables, functions, routes, config (slices 2–3, after the 0063–0069 chain).
- **Local run:** package `tsc`, `eslint`, `vitest --coverage` (98.7 % statements) ✅; full suite: at 6cd9438a `pnpm lint` ✅, `pnpm typecheck` ✅, `pnpm -r --no-bail test` red only where this machine is always red on PG16 (`apps/migrate` 7 files, `infra` 4 files, `tests/critical/migrate-job.test.ts`).
- Self-review: checklist ✅ · tests run.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01DL7fw1zu3vBgwB4QcPgdGL
