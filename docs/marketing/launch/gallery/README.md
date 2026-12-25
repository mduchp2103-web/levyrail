# Product Hunt gallery

Captured from the dashboard with the gallery sample set (`VITE_LEVYRAIL_FAKE_API=1
VITE_LEVYRAIL_FAKE_SET=gallery`, dev only). Every value is sample data, and each caption says so.
Each image is 2540×1520 on the page background, with the card captured at 3× and 760–872 CSS px
wide, centred, with one 2px accent outline and no device frame. The dev notice, the account line
and ids are hidden; no text is changed. Thumbnail: 480×480.

Visual OK for the set (images 0, 1, 3–7). Image 2 is posted only once the approvals row baseline
fix (#2261) is on main, or after a recapture from the release build. Recapture image 3 when the
action page's own cards and plain words are on main.

| Order     | File            | Outline           | Caption                                                                                                                |
| --------- | --------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| thumbnail | 0-thumbnail.png | VERIFIED          | (none)                                                                                                                 |
| 1st       | 3-approve.png   | Snapshot hash     | A person approves this exact version before the agent acts. Sample data.                                               |
| 2nd       | 1-verified.png  | VERIFIED          | Verified means Levyrail read the result back from the source itself. Sample data.                                      |
| 3rd       | 2-approvals.png | Pending           | Actions that need a person wait here until someone approves them. Sample data.                                         |
| 4th       | 4-receipt.png   | the Steps card    | One receipt per action: what was approved, what ran and what was checked. Sample data.                                 |
| 5th       | 6-budget.png    | Held amount       | The cost is held against the budget before the action runs. A pending cost is never shown as zero. Sample data.        |
| 6th       | 5-unknown.png   | Execution UNKNOWN | When Levyrail cannot tell what happened, it says so and asks you. It never repeats the action on its own. Sample data. |
| 7th       | 7-report.png    | Metered card      | A month of your agents' work in one report. Sample data.                                                               |

Conditions on the day:

- 4th: add "signed" only if signed receipts are live on production.
- 7th: say "per client" only if the agency report is on main.
