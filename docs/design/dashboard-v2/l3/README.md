# L3: lag and stutter (audit round 5)

Measured at `65bd17a0` (the 28/12 release candidate), on a local stack only, with no third party.

## How to run it again

1. `git worktree add <dir> 65bd17a0`, then `pnpm install --offline --frozen-lockfile`.
2. `git apply docs/design/dashboard-v2/l3/harness.patch` in that worktree. The patch is a scratch harness and must never be merged. It does three things:
   - lets the fake API run in a **production** build (`VITE_L3_PROD=1`);
   - grows the gallery set to `VITE_L3_ACTIONS` actions and `VITE_L3_AGENTS` agents;
   - delays every fake API answer by `VITE_L3_DELAY_MS`.
3. Build the app:
   `VITE_L3_PROD=1 VITE_L3_ACTIONS=1000 VITE_L3_AGENTS=50 VITE_L3_DELAY_MS=300 VITE_ACTIVITY=1 VITE_VERIFIED_RATE=1 VITE_LEVYRAIL_FAKE_API=1 VITE_LEVYRAIL_FAKE_SET=gallery npx vite build --outDir <out>`
   (in `apps/web`). Then `gzip -k -9` the `.js`, `.css` and `.html` files, so that they are served compressed, as in production.
4. `npx vite preview --outDir <out> --port <port>`, then run:
   - `node l3.cjs <port> 3` for cold loads, page changes, approve, back, load more and scroll;
   - `node l3rep.cjs <port> 8 4` for the stuck Overview (L3-F1).
5. For the landing page, serve a copy of `infra/landing/public` (gzipped the same way), then run `node l3land.cjs <port> 3`.

The phone is 390×844, touch, with **CPU 4x** and **slow 4G**: 562.5 ms latency, 1.47 Mbit/s down, 675 kbit/s up.

**What this cannot show:**
- The CPU is this machine's divided by 4, not a real phone.
- The fake API answers in-process, so the real JSON's network bytes and parse cost are missing.
- The API lag is the same for every call, with no jitter.

`readcache-fix.patch` is the change checked for L3-F1. It is a proposal for the owner, not a merged fix.
