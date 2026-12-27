# Web-v3: the real app

The real app at `claude/web-v3` `8eb45072`, after #2587, with the fake API. Light mode, first screen only, 2x. Dark mode, 768 px and the timings below were also checked.

Build flags: `VITE_LEVYRAIL_FAKE_API=1 VITE_ACTIVITY=1 VITE_VERIFIED_RATE=1`. "Agents" is the Verified rate page at `/agents`. The approval page is the first row of `/approvals`, at `/actions/<id>`.

| Page | 1440 px | 390 px |
| --- | --- | --- |
| Overview | [png](png/app/overview-1440.png) | [png](png/app/overview-390.png) |
| Activity | [png](png/app/activity-1440.png) | [png](png/app/activity-390.png) |
| Approval | [png](png/app/approval-1440.png) | [png](png/app/approval-390.png) |
| Agents (Verified rate) | [png](png/app/agents-1440.png) | [png](png/app/agents-390.png) |
| Budgets | [png](png/app/budgets-1440.png) | [png](png/app/budgets-390.png) |
| Wallets | [png](png/app/wallets-1440.png) | [png](png/app/wallets-390.png) |
| Connections | [png](png/app/connections-1440.png) | [png](png/app/connections-390.png) |

## End look

| Check | Result |
| --- | --- |
| A press answers | 7–9 ms on seven page changes |
| Blank frames | 0 |
| "Loading" on a revisit | none |
| Sideways scroll | none at 1440, 768 or 390, light or dark |
| Lands at the top after a page change | yes |
| CLS ≤ 0.02 | yes on six pages, 0 to 0.006. **No on Connections**: 0.058 to 0.102 on about two loads in three, at every width, light and dark |

**Findings**

1. **Phone approval page:** on the first screen, the tab bar (787–844 px) covers Reject and Approve (782–826 px). They can only be pressed after scrolling to the end. The sticky decision bar needs to sit above the tab bar.
2. **Connections CLS:** the Mailchimp card mounts only when the list is ready (`Connectors.tsx` about line 383). It pushes the WordPress note and "Connected accounts" down. Draw the card from the first paint, disabled until ready, or reserve its height.
3. **Approval page:** the Action card still leads with the site id and the full 64-character snapshot hash. This is the #2587 nit, for the next piece.
