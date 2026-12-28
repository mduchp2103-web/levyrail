# Round 6: real browsers

Checks of the dashboard and the landing page in a real browser (Chromium through Playwright):

- keyboard only;
- the screen-reader view (accessibility tree, landmarks, headings, live text);
- 200% and 400% zoom, and 200% text size;
- narrow phones (320 and 360 px);
- two tabs;
- the back button;
- offline.

Local stack only. Every third party is replaced by a stand-in.

## The stack

- **Database:** PostgreSQL 16 with every migration of `main`. Three login roles:
  - one in `levyrail_app` (`DATABASE_URL`);
  - one in `levyrail_auth` only (`DATABASE_URL_AUTH`);
  - one in `levyrail_worker`, not used here.
- **API:** `apps/api` started with `tsx src/main.ts`, `LEVYRAIL_ENV=development`, port 8787.
  - Sign-in: `LEVYRAIL_EMAIL_PROVIDER=console` (the link is read from the API's output) and `LEVYRAIL_HUMAN_CHECK=fake`.
  - Pepper, session secret, IP hash key, PII key and token key: fresh random values, never written down.
  - Only the sign-in limits are raised (`LEVYRAIL_RL_MAGIC_IP_PER_HOUR`, `LEVYRAIL_RL_VERIFY_IP_PER_HOUR`). The 60-per-minute session limit keeps its default.
- **Dashboard:** the production build of `apps/web` (no fake data). `scripts/serve.cjs` serves it on port 5199 with the rewrites of `render.yaml`: `/v1/*`, `/public/*` and the receipt-keys path go to the API, everything else to `index.html`.
- **Turnstile:** answered in the browser by a stand-in script (`scripts/lib.cjs`), because the API runs the fake human check.
- **Data:** `scripts/seed.cjs` makes an agent key through the session, then proposes `custom.*` actions, which wait for a person.
- **axe-core 4.14:** loaded from a local copy. Nothing is added to the repository's dependencies.

## The scripts

Run them from a folder that holds `r6/` (state files, logs).

| Script                              | What it checks                                                                                                                                     |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `axe.cjs`                           | axe-core, WCAG 2.2 A/AA plus best practice: 16 pages, 1280 light and 390 dark                                                                      |
| `kbd.cjs`                           | Each Tab stop: name, focus mark, whether it is hidden or covered                                                                                   |
| `kflow.cjs`                         | Approve and reject by keyboard; where the focus goes; live text                                                                                    |
| `sr.cjs`                            | Page title, language, landmarks and headings                                                                                                       |
| `reflow.cjs`                        | Sideways scroll, elements outside the screen, and how much the fixed bars cover, at 640×360, 320×256, 320×568 and 360×640 (`text`: 200% text size) |
| `rate.cjs`, `rate2.cjs`, `reqs.cjs` | Requests per page, and approving from the Overview at a person's pace                                                                              |
| `tabs.cjs`, `tabs2.cjs`             | Two tabs: a decision in each, sign-out, another person signing in                                                                                  |
| `back.cjs`                          | A filter kept across Back; Back after sign-out                                                                                                     |
| `offline.cjs`                       | A page change offline; Approve offline; Approve whose answer is lost                                                                               |
| `dialogs.cjs`, `menu.cjs`           | The command palette and the phone menu: trap, Escape, return of the focus                                                                          |
| `land.cjs`                          | Landing: axe, focus marks, 320 reflow and 200% text, on every page                                                                                 |

The findings are on the private tracker. The pictures are in `png/`.

## Round 7: rights that change while a page is open

Findings: ops #2 8134266939. `PGHOST`, `PGUSER` and `PGPASSWORD` come from the caller's environment;
`R7_ORG` and `R7_USER` name the signed-in person's org and user.

| Script       | What it does                                                                                                               |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `r7.cjs`     | `node r7.cjs <role\|session\|lock\|pause> <action id>`: changes a right while an action page is open, then presses Approve |
| `pause.cjs`  | Reads the "Pause all agents" dialog                                                                                        |
| `resume.cjs` | Resumes the agents after a run                                                                                             |
| `pub.cjs`    | The public receipt `/r/<id>` and its 404, signed out: axe, landmarks, headings, sideways scroll                            |
| `vt3.cjs`    | Measures how long a landing page change lasts (`pagereveal` to `viewTransition.finished`)                                  |
