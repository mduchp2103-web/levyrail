# Dashboard v2 proposal

Pictures only. Nothing here changes product code. Each page is one HTML file built from today's design tokens (`apps/web/src/design/tokens.css`) and a shared mock sheet (`base.css`). Open the files in a browser, or look at the renders in `png/`. All data is sample data.

| File | What it shows |
| --- | --- |
| [parts.html](parts.html) | The ten shared parts every web-v3 page is built from, and the corrected chart list |
| [today.html](today.html) | The ten worst things on today's screens, a cropped picture of each, and which proposed page answers it |
| [overview-a.html](overview-a.html) | Overview, direction A, "the desk": what waits for you first, then what needs a look, then four numbers and the latest receipts |
| [overview-b.html](overview-b.html) | Overview, direction B, "the ledger": one stream of receipts by time, with a sticky summary column |
| [approval.html](approval.html) | The approval page: one sentence, four facts, the exact content, a decision bar bound to the version |
| [receipt.html](receipt.html) | One receipt: verdict with its evidence, cost in its four values, steps, sharing |
| [shell.html](shell.html) | Menu, client switcher, top bar, kill switch, phone tab bar and menu sheet, and the page change as a storyboard |

Each file has a desktop frame (1280) and a phone frame (390), with notes on what changes from today.

**Pick for launch: direction A.** B's stream would become the Receipts page. A moves the least code, because today's Overview already has these parts.

## Principles

1. **A press answers in the same frame.** Every link and button has a pressed look, and its data request starts on pointerdown.
2. **No blank frame, no jump.** The old page stays until the new one is ready. Kept data draws a revisit at once. A first visit shows a skeleton at the final sizes, only after 150 ms.
3. **Say the decision, not the ids.** Money is written as money with thousands grouping. The host comes before the id, and the agent's name before its key. The end of an offer is given as an absolute UTC time.
4. **A verdict comes with its evidence.** The page says Verified only when an independent read is stored; otherwise it says Observed, Self-reported or Outcome unknown, with the reason.
5. **Cost is never a false 0.** Estimated, reserved, metered and reconciled stay apart. Anything pending says "pending" and shows how much is held.
6. **No one-tap irreversible act.** Approve, Pause and Make public each ask once, in place.
7. **Colour is never alone.** Each status colour comes with its word.

## What makes today's dashboard feel slow

Measured on 26/12 on a local development build of `apps/web` with the in-memory fake API (`VITE_LEVYRAIL_FAKE_API=1`), in Chromium. Where marked, a 200 ms delay was added to each fake request to stand in for the network, and the CPU was slowed 4x to stand in for a mid-range phone. The development build runs React StrictMode, which doubles some requests; the counts below say which numbers are from before that doubling.

Cost: **XS** is under an hour, **S** half a day, **M** one to two days, **L** more.

| # | What | Measured | Fix | Cost |
| --- | --- | --- | --- | --- |
| 1 | **The splash waits for a fixed 1.4 s** (`DRAWN_MS = 1400` in `src/splash.ts`), even when the page is ready | Page painted under the splash at 219 ms (desktop) and 646 ms (phone, 4x CPU). The splash starts fading at 1,432 ms and is gone at 1,565 ms. **0.9 to 1.35 s lost** on the first open of each session | Hide the splash once the first page has painted. Keep a short floor (about 300 ms), so it does not flash | XS. `test/splash-paint.test.tsx` pins today's timing, so changing it needs a rule 9 OK |
| 2 | **No kept data between pages.** Every page change, a revisit included, shows "Loading" for one full round trip | With a 200 ms delay: "Loading" shows for 190–210 ms on every change. Content arrives after the click at: /approvals +315 ms, /policies +269, /budgets +260, /reports +293, /overview +308 (in two waves) | One shared cache keyed by workspace and client: show the kept copy, then refresh it (shell.html) | M |
| 3 | **The data request starts late** | The first request leaves 50–100 ms after the click | Start the request on hover and on pointerdown | S, after #2 |
| 4 | **The Overview loads in two waves, 17 requests** | 17 distinct requests (34 under StrictMode). 7 of them are one-per-day `/v1/agents/verified-rate` calls. A second wave (`/v1/api-keys`, `/v1/chat/identities`, `/v1/policy`, `/v1/actions?limit=1`) starts only after the first returns. With a 200 ms delay, content is complete at 637 ms | Start both waves together: S. One ranged verified-rate call: M, and it is an API change, so it needs an ADR first | S + M |
| 5 | **A press shows nothing** | Nav links do not change style within 500 ms of pointerdown | Add a pressed style to nav links, tabs and buttons | XS |
| 6 | **A page change re-renders the whole app** | With instant data, content shows 72–137 ms after a click at 1x CPU, and 160–340 ms at 4x CPU | Keep the shell out of the route's re-render and memo the page tree | S–M |
| 7 | **One 580 kB script before anything shows** | Main chunk 580 kB (180 kB gzip), plus 78 kB CSS. `react-dom`, the TypeScript SDK and `qrcode-generator` are all eager; only the policy templates page is lazy. On load at 4x CPU: one long task of 127 ms | Load each route lazily and prefetch it on hover (needs #3). Load the QR code only on the page that shows it | S–M |
| 8 | Layout shift | CLS 0 on every page measured, except phone /connections at 0.062 | Reserve the height of the late-arriving block on /connections | XS |

There were no blank frames: on a page change, the old page stays until "Loading" replaces it.

**Order, for the most effect per hour:** 1 and 5 (an hour, felt on every open and every press), then 2 with 3 (the change that removes "Loading" on revisits), then 4's first half, 6 and 7. 4's ranged call waits for its ADR.

## Renders

`png/` holds a full-page render of each file and one render of each frame.
