# Owner's service totals: the look (sample numbers)

A drawing for review before code. The numbers are sample numbers, and nothing here is product code.

- **Built from the dashboard's own parts:**
  - `StatCard` for the totals;
  - `v3-card`;
  - `v3-chip` for the 7, 30 and 90 day range;
  - `LineChart` and `VerdictBars` from `v3/charts.tsx`;
  - `v3-meter` for the funnel and the sources.
- **No new library and no new token.** Dark mode comes from `.lr-dark`.
- **Pictures:**
  - `png/owner-{light,dark}-{390,1280}.png`: a month of use;
  - `png/owner-early-*`: three accounts. It has whole numbers and no shares under 20, and "No errors yet" is written in words.
- **Script:** `scripts/mock.cjs` writes the HTML. It needs the built `apps/web` CSS beside it in `assets/`.
- axe (WCAG 2.1 AA) is clean at 390 and 1280, light and dark, with no sideways scroll.
