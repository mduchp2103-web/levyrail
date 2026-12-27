# Web-v3: the real app

The real app at `claude/web-v3` `e3789464`, after the second pass (#2596 and C5's items 1–5), with the fake API's gallery set: a workspace named Northwind Studio, sites with a public host, and three agents. The first round was at `8eb45072`. Light mode, first screen only, 2x. Dark mode, 768 px and the timings below were also checked.

Build flags: `VITE_LEVYRAIL_FAKE_API=1 VITE_LEVYRAIL_FAKE_SET=gallery VITE_ACTIVITY=1 VITE_VERIFIED_RATE=1`. "Agents" is the Verified rate page at `/agents`. The approval page is the first row of `/approvals`, at `/actions/<id>`.

| Page | 1440 px | 390 px |
| --- | --- | --- |
| Overview | [png](png/app/overview-1440.png) | [png](png/app/overview-390.png) |
| Activity | [png](png/app/activity-1440.png) | [png](png/app/activity-390.png) |
| Approval | [png](png/app/approval-1440.png) | [png](png/app/approval-390.png) |
| Agents (Verified rate) | [png](png/app/agents-1440.png) | [png](png/app/agents-390.png) |
| Budgets | [png](png/app/budgets-1440.png) | [png](png/app/budgets-390.png) |
| Wallets | [png](png/app/wallets-1440.png) | [png](png/app/wallets-390.png) |
| Connections | [png](png/app/connections-1440.png) | [png](png/app/connections-390.png) |

## End look, second pass

| Check | Result |
| --- | --- |
| A press answers | 4–7 ms on seven page changes |
| Blank frames | 0 |
| Sideways scroll | none at 1440, 768 or 390, light or dark |
| Lands at the top after a page change | yes |
| CLS ≤ 0.02 | yes on all seven pages, 0 to 0.009; Connections 0.000 on 30 of 30 loads |
| Phone Approve and Reject | above the tab bar and pressable, light and dark |

The first round's two findings are fixed: the tab bar (#2593) and the Connections CLS (`60dfcf76`). The Action card now leads with the site's name, and the ids are under "Technical details".

**Nits, for January:**
1. On the first visit, Verified rate and Connections show "Loading" text before the skeleton.
2. On a phone, the Activity filter tabs run past the edge ("Faile…"), with no sign that the row scrolls.
3. An action opened from Approvals highlights "Activity" in the menu.
