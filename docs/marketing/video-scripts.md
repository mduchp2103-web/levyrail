# Video scripts: launch demo and ten shorts

Owner: C6 (content). Status: draft for the founder. Recording window for the launch demo: 27–31 Dec.

Draft for the founder (LEV-018: the founder delivers the final script).

## Tóm tắt cho anh Đức

- **Video ra mắt (~86 giây):** agent định hoàn tiền 500 € cho khách (shop demo, Stripe chế độ test) → policy chặn lại và hỏi người → người duyệt trên Telegram → agent xin execution token → agent tự hoàn tiền → receipt ghi VERIFIED (Levyrail tự đọc lại khoản hoàn tiền từ Stripe) → 5 giây cuối: kill switch, kèm thẻ kết.
- **Phụ thuộc lớn:** duyệt qua Telegram và connector hoàn tiền Stripe nằm trong "debut features 18/12 – 18/1" của BETA_SCOPE, **hôm nay chưa chạy trên production**. Màn hình dashboard để kết nối tài khoản Stripe cũng chưa có trong `apps/web`. Trước 27/12 C1 và C2 phải xác nhận từng mục ở phần "Pre-recording checklist". Nếu thiếu mục nào: quay **bản dự phòng** (duyệt trên dashboard, agent đăng bài WordPress, Levyrail đọc lại trang công khai → VERIFIED).
- **10 video ngắn (30–60 giây, 9:16, phụ đề cứng):** mỗi video một ý, lấy từ một trang landing có sẵn, cấu trúc hook 3 giây → vấn đề → Levyrail → CTA "Get early access" (levyrail.com/early-access).
- Không số liệu bịa, không khách hàng, không logo, không tên đối thủ, không nhắc kênh chat nào ngoài Telegram; số 500 € luôn có nhãn "Demo shop".

## 0. Rules for every video

- Show only what runs on production on the day of recording. If a beat depends on something not live, cut the beat; never mock a screen.
- Words on screen follow the landing pages: "propose", "policy", "a person approves the exact version", "execution token, valid for ten minutes at most", "VERIFIED / SELF-REPORTED / UNKNOWN", "pending, never zero", "kill switch".
- No invented numbers, customers, quotes, logos or statistics. No claims about what other teams do. No competitor or product names; Telegram, Stripe and WordPress appear only where the demo really uses them. Telegram is the only chat channel shown.
- Never say "guarantee", "compliant" or "certified"; no tax, invoice or legal claims. Levyrail holds no customer funds and never runs the action: say "the agent does it", never "Levyrail refunds".
- Every amount in a demo is labelled **Demo shop** on screen (top-left badge for the whole video).
- No face and no voice needed. Captions are burned in. Optional voice lines are given; if used, they say the same as the on-screen text.
- Display name of the person who approves, on screen: a demo user (e.g. "Demo approver"), not a real person's name or e-mail. Blur API keys, tokens, Stripe ids beyond the prefix, and any e-mail address.

## 1. Launch demo video (about 86 s)

Use: landing page hero, Product Hunt, LinkedIn. Master at 16:9, 1920×1080; cut a 9:16 version from the same takes (crop to the active window).

### Set-up before you press record

- Browser (left, ~60% of the screen): Levyrail dashboard, signed in as the demo user, org "Demo shop". Tabs ready: Policy, Actions, the receipt of the action (opened later), Usage and switch.
- Terminal (right, ~40%): a short agent script (Python SDK or TypeScript SDK) that prints one line per step. Font size 18+; dark theme; prompt shortened to `$`.
- Telegram: Telegram Desktop window, or the phone mirrored to the screen, with the private chat of the Levyrail bot open. The demo user's Telegram account is already linked and confirmed in the dashboard, and the org's chat delivery is on (needed for a button press to decide).
- Stripe (test mode): a 500.00 EUR test payment exists in the demo shop's account. The agent holds its own restricted Stripe test key that can create refunds; Levyrail has the demo shop's separate connected key that can only list refunds. Neither key is ever on screen.
- Policy published: `stripe.refund` → `REQUIRE_APPROVAL` (by action type; there is no amount threshold in the debut, see checklist item C1-4).
- Do one full dry run on production and delete nothing: the dry run's receipt is your backup footage.

### Script

| Time    | On screen (real product)                                                                                                                                                                                                                                        | On-screen text (burned in)                                          | Optional caption / voice                                                     |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 0–3 s   | Terminal, full screen. Agent log: `Customer asks for a refund. Plan: refund 500.00 EUR.` Badge "Demo shop" top-left.                                                                                                                                            | **An AI agent is about to refund 500 €.**                           | "Your agent wants to refund a customer 500 euros."                           |
| 3–9 s   | Terminal: `propose stripe.refund · 500.00 EUR · payment pi_…` → answer `decision: REQUIRE_APPROVAL · status: PENDING`.                                                                                                                                          | **It asks Levyrail first.**                                         | "Before it acts, it proposes the refund to Levyrail."                        |
| 9–14 s  | Dashboard, Policy tab: the rule `stripe.refund → ask a person` highlighted.                                                                                                                                                                                     | **Your rule: refunds need a person.**                               | "Your policy says a refund needs a person."                                  |
| 14–24 s | Telegram: the bot's message arrives. Visible: action type `stripe.refund`, agent name, amount `500.00 EUR`, payment `pi_…`, reason, expiry time, the summary marked "the agent's own words", buttons Approve / Reject / Open in dashboard. Slow zoom on amount. | **The person sees the exact refund.**                               | "The person sees exactly what will run: amount, payment and reason."         |
| 24–30 s | Tap **Approve**. The message edits itself to show it was approved.                                                                                                                                                                                              | **Approved in Telegram. This version only.**                        | "They approve it in Telegram."                                               |
| 30–35 s | Stay on the approved message (or the dashboard action, status AUTHORIZED).                                                                                                                                                                                      | **A different amount needs a new approval.**                        | "A different refund would be a new proposal, with a new approval."           |
| 35–43 s | Terminal: `request execution token` → `token issued · expires in 10 min`. Token value blurred.                                                                                                                                                                  | **The agent gets one token. Ten minutes at most.**                  | "Now the agent asks for one execution token."                                |
| 43–53 s | Terminal: `calling Stripe with the agent's own key…` → `refund re_… succeeded` → `report result: succeeded, external id re_…`.                                                                                                                                  | **The agent does the refund itself.**                               | "The agent makes the refund with its own access, then reports it."           |
| 53–58 s | Terminal line stays; overlay only.                                                                                                                                                                                                                              | **"Succeeded" from the agent is not proof.**                        | "But the agent's word is not proof."                                         |
| 58–70 s | Dashboard: the receipt. Pan top to bottom: policy `REQUIRE_APPROVAL`, approved by Demo approver via `telegram` with time, execution `SUCCEEDED`, verification **VERIFIED**, check `connector_read` = pass, evidence: refund id, status, amount, currency.       | **Levyrail checks with Stripe itself. VERIFIED, with evidence.**    | "Levyrail reads the refund back from Stripe itself and keeps what it found." |
| 70–74 s | Hold on the receipt header.                                                                                                                                                                                                                                     | **One action. One receipt.**                                        | "One receipt: the rule, the person, the result, the check."                  |
| 74–81 s | Dashboard, Usage and switch: switch the **organisation** off, reason "demo".                                                                                                                                                                                    | **Kill switch: new actions refused. Issued tokens revoked.**        | "And if an agent goes wrong: one switch stops it."                           |
| 81–86 s | Terminal: the agent's next `propose` → `403 kill_switch_active`. End card text and logo overlaid as a lower third on the brand background.                                                                                                                      | **Trust your agents. Verify their work.** levyrail.com/early-access | —                                                                            |

Notes:

- In Telegram, zoom on the amount only, not on the estimate or the chat-limit line.
- If the receipt shows a cost block, do not zoom on it: a refund is not a Levyrail cost (the estimate of a connector action is a known `0`), which needs explaining that this video has no time for.
- After recording, switch the organisation's kill switch off again (only a person can), so the demo org keeps working.
- **If the Stripe check is not live but everything else is**, the receipt would honestly say **SELF-REPORTED**, not VERIFIED. Do not publish that version as the launch video (the story is the check). Record the fallback below instead.

### Fallback demo (only what is live today)

Same structure, about 80 s. Dashboard approval instead of Telegram; a WordPress post instead of a refund; the check is Levyrail's own read of the public page. No money moves, so no "Demo shop" amount; keep the "Demo site" badge instead.

| Time    | On screen                                                                                                                                                                             | On-screen text                                                      |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 0–3 s   | Terminal: `Plan: publish "Holiday opening hours" on the client's WordPress site.`                                                                                                     | **An AI agent is about to publish on a client's site.**             |
| 3–9 s   | Terminal: propose → `REQUIRE_APPROVAL · PENDING`.                                                                                                                                     | **It asks Levyrail first.**                                         |
| 9–14 s  | Dashboard, Policy tab: rule for this action type → ask a person.                                                                                                                      | **Your rule: posts need a person.**                                 |
| 14–26 s | Dashboard, Actions queue → open the action: the exact title, text and target site. Click **Approve**.                                                                                 | **The person approves the exact version.**                          |
| 26–31 s | Same screen, status AUTHORIZED.                                                                                                                                                       | **A changed post needs a new approval.**                            |
| 31–39 s | Terminal: token issued, expires in 10 min.                                                                                                                                            | **One token. Ten minutes at most.**                                 |
| 39–48 s | Terminal: the agent publishes with its own WordPress access → reports `succeeded`.                                                                                                    | **The agent publishes, not Levyrail.**                              |
| 48–52 s | Overlay.                                                                                                                                                                              | **"Published" from the agent is not proof.**                        |
| 52–66 s | Receipt: approved by Demo approver via dashboard, execution SUCCEEDED, verification **VERIFIED**, the check that read the public page = pass, with its evidence (status, checked at). | **Levyrail reads the page back itself. VERIFIED, with evidence.**   |
| 66–70 s | Receipt header.                                                                                                                                                                       | **One action. One receipt.**                                        |
| 70–76 s | Kill switch on for the organisation → next propose `403 kill_switch_active`.                                                                                                          | **Kill switch: new actions refused. Issued tokens revoked.**        |
| 76–80 s | End card.                                                                                                                                                                             | **Trust your agents. Verify their work.** levyrail.com/early-access |

## 2. Pre-recording checklist (must be confirmed before 27 Dec)

Each item: confirmed **live on production** (not staging, not local) by the named owner, in writing on the coordination issue, before the founder records. One item missing → record the fallback.

**Launch demo (refund story)**

| #    | Depends on                                                                                                                                                                                                                                                                                                                                 | Who confirms                                                | Today (9 Dec)                                                                                                                                                                                                       |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1-1 | `stripe.refund` action type, delegated mode: propose, token, result report.                                                                                                                                                                                                                                                                | C1                                                          | Debut feature 1 (BETA_SCOPE §2, 18 Dec – 18 Jan). Code exists on `main` (`packages/connectors-verified`); not on production.                                                                                        |
| C1-2 | The worker's Stripe refund check (`connector_read`) writes stored evidence and the receipt reaches **VERIFIED** (api-spec §3.2 rule 13; F1 spec §1). Needs `LEVYRAIL_CONNECTOR_SECRET_KEY` set on the API and the worker.                                                                                                                  | C1                                                          | Specified; must be proven end to end on production with a Stripe test key (`rk_test_` is accepted, F1 spec §5b).                                                                                                    |
| C1-3 | Connecting the demo shop's Stripe account: `POST /v1/connectors/accounts` is implemented (session only).                                                                                                                                                                                                                                   | C1 (route), C2 (screen)                                     | **No dashboard screen for it in `apps/web` today.** Without it, connect once by a session request off camera.                                                                                                       |
| C1-4 | Policy `stripe.refund → REQUIRE_APPROVAL` publishes and decides as shown. An amount threshold ("over X € needs a person") is **not** in the debut (F1 spec §2a); the video must not claim one.                                                                                                                                             | C1                                                          | Rule by action type exists in the policy language.                                                                                                                                                                  |
| C1-5 | Kill switch (org) refuses propose with `403 kill_switch_active` and revokes issued tokens.                                                                                                                                                                                                                                                 | C1                                                          | Route implemented (api-spec §4.6).                                                                                                                                                                                  |
| C2-1 | Telegram approval: bot deployed with webhook secret, linking flow (dashboard code → `/start <code>` → confirm in dashboard), message with buttons for `stripe.refund`, the org's chat delivery is on (needed for a button press to decide), a press decides the same snapshot, the message edits itself after the decision (F2 spec §2–4). | C2 (deploy, link screen), C1 (worker sender, decision path) | Debut feature 2 (BETA_SCOPE §2). Code exists on `main` (`apps/api/src/routes/telegram-webhook.ts`, `apps/worker/src/chat-send.ts`, `apps/web/src/ChatAccounts.tsx`); not on production. F2 spec still says "draft". |
| C2-2 | Receipt page shows `approval.channel = telegram`, the `connector_read` check and its evidence fields (refund id, status, amount, currency) in readable form.                                                                                                                                                                               | C2                                                          | To confirm: `apps/web/src/evidence.ts` has no connector rendering today.                                                                                                                                            |
| C2-3 | Dashboard Usage and switch screen turns the org switch on and off.                                                                                                                                                                                                                                                                         | C2                                                          | Screen exists (`UsageAndSwitch.tsx`); confirm on production.                                                                                                                                                        |
| C3-1 | The SDK (Python or TypeScript) used in the terminal can send a `stripe.refund` payload and a result with `external_action_id`.                                                                                                                                                                                                             | C3                                                          | `packages/sdk-ts/examples/stripe-refund.ts` already exists on `main`; left to confirm: the Python side, and running it against production.                                                                          |
| F-1  | Founder: Stripe test-mode account for the demo shop, one 500.00 EUR test payment, a restricted key for the agent that can create refunds, a separate restricted key for Levyrail that can only list refunds.                                                                                                                               | Founder                                                     | —                                                                                                                                                                                                                   |

**Fallback demo (WordPress post)**

| #    | Depends on                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Who confirms |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| FB-1 | Production deploy with sign-up, dashboard approval, receipts, kill switch.                                                                                                                                                                                                                                                                                                                                                                                                          | C2           |
| FB-2 | **Which delegated path gives VERIFIED for a WordPress post.** The managed WordPress demo (`rest_readback` + `public_url`) is `internal` and Levyrail executes there, which contradicts "the agent publishes". For a delegated action the checks are the adapter's plan, e.g. a declared `http_check` of the public post URL (known at propose, so the agent must set the post's slug). C1 to name the exact type, payload and check, and confirm it reaches VERIFIED on production. | C1           |
| FB-3 | A demo WordPress site over HTTPS with an application password held by the agent only.                                                                                                                                                                                                                                                                                                                                                                                               | Founder      |

## 3. Ten short videos (30–60 s, 9:16)

Common format for all ten:

- 1080×1920, captions burned in (large, high contrast, inside the safe area: nothing in the top 250 px or bottom 400 px).
- Footage: screen recordings of the dashboard, receipt and terminal, plus plain text cards on the brand background. No stock footage, no faces.
- End card (last 5–8 s): **Get early access** · levyrail.com/early-access.
- Record each from production after launch; if a beat needs a debut feature that is not live yet, replace that beat with a text card or move the short later in the calendar.

**Posting notes (all ten):**

- **YouTube Shorts:** title = the short's title (under 60 characters); link in the description and pinned comment; 2–3 hashtags (#AIagents #automation #devtools).
- **LinkedIn:** upload natively, first line of the post = the hook line, link to the source page in the first comment, not in the post.
- **X:** native video, hook line as the post text, link to the source page in a reply.
- **Instagram Reels:** hook line as the first line of the caption, "link in bio" pointing to /early-access; cover frame = the hook card.
- **TikTok:** hook line as on-screen text in the first frame too; caption short; link in bio.
- One short every 2–3 days for 2–3 weeks; same short on every platform the same day.

### S1. "Done" is not proof

- **Length:** 40 s · **Source page:** /verify-ai-agent-actions
- **Hook (0–3 s):** 'Your agent says "published". Did it?'

| Time    | Beat                                                        | On-screen text                                             |
| ------- | ----------------------------------------------------------- | ---------------------------------------------------------- |
| 0–3 s   | Terminal: agent prints `status: published`.                 | **Your agent says "published". Did it?**                   |
| 3–12 s  | Text card.                                                  | **A success reply only means a request was sent.**         |
| 12–26 s | Receipt: verification VERIFIED, the check and its evidence. | **Levyrail reads the result back from the source itself.** |
| 26–34 s | Receipt legend or text card with the three labels.          | **VERIFIED · SELF-REPORTED · UNKNOWN. Said plainly.**      |
| 34–40 s | End card.                                                   | **Get early access**                                       |

### S2. Approve the exact version

- **Length:** 45 s · **Source page:** /approve-ai-agent-actions (glossary: invalidated approval)
- **Hook (0–3 s):** "You approved it. Then the agent changed it."

| Time    | Beat                                                                                               | On-screen text                                                      |
| ------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 0–3 s   | Text card over a blurred dashboard.                                                                | **You approved it. Then the agent changed it.**                     |
| 3–12 s  | Text card.                                                                                         | **A yes in a chat is not tied to what actually runs.**              |
| 12–20 s | Dashboard, Actions list: the first action, approved, with its exact content open.                  | **The approval covers this exact version only.**                    |
| 20–28 s | Same list: a second, separate action from the same agent with the changed content, status PENDING. | **A changed version is a new proposal. It needs a new approval.**   |
| 28–38 s | Open the second action: its own content, no approval yet; a person decides on it.                  | **Nothing runs until a person approves the version that will run.** |
| 38–45 s | End card.                                                                                          | **Get early access**                                                |

Film two real, separate actions: in delegated mode the payload is fixed when the action is proposed, so a changed version is a new action, and the first one is not shown as invalidated. Dependency: the Actions list and action detail on production (C2). If they are not live, use text cards for 12–38 s; never mock a screen.

### S3. One switch

- **Length:** 35 s · **Source page:** /ai-agent-kill-switch
- **Hook (0–3 s):** "An agent in a loop. How fast can you stop it?"

| Time    | Beat                                                                     | On-screen text                                                              |
| ------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| 0–3 s   | Terminal scrolling quickly with repeated propose lines.                  | **An agent in a loop. How fast can you stop it?**                           |
| 3–9 s   | Text card.                                                               | **Revoking keys one by one is slow.**                                       |
| 9–22 s  | Dashboard: switch one agent key off → terminal `403 kill_switch_active`. | **One switch: one agent key, or the whole organisation.**                   |
| 22–29 s | Text card.                                                               | **New actions refused. Issued tokens revoked. Only a person turns it off.** |
| 29–35 s | End card.                                                                | **Get early access**                                                        |

Dependency: if the automatic switch (debut feature 4) is live, add "Levyrail can switch it on for you, by a rule you set." Otherwise leave it out.

### S4. Your agent cannot approve itself

- **Length:** 35 s · **Source page:** /ai-agent-api-keys
- **Hook (0–3 s):** "Can your agent approve its own actions?"

| Time    | Beat                                                                                                       | On-screen text                                                    |
| ------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 0–3 s   | Text card.                                                                                                 | **Can your agent approve its own actions?**                       |
| 3–10 s  | Text card.                                                                                                 | **If its key can, a mistake can too.**                            |
| 10–22 s | Terminal: agent key calls the approval route → `403` (wrong principal kind). Dashboard: a person approves. | **Agent keys propose. People approve.**                           |
| 22–29 s | Dashboard API keys screen (keys blurred).                                                                  | **One key per agent. One token per action, ten minutes at most.** |
| 29–35 s | End card.                                                                                                  | **Get early access**                                              |

### S5. When should an agent ask?

- **Length:** 50 s · **Source pages:** /when-should-ai-agent-ask-approval, /human-in-the-loop-ai-agents
- **Hook (0–3 s):** "Ask about everything, and people stop reading."

| Time    | Beat                                                                   | On-screen text                                                                         |
| ------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 0–3 s   | Text card.                                                             | **Ask about everything, and people stop reading.**                                     |
| 3–8 s   | Text card.                                                             | **Ask about nothing, and mistakes go live.**                                           |
| 8–28 s  | Four cards, 5 s each.                                                  | **Can it be undone?** · **Who will see it?** · **What does it cost?** · **Is it new?** |
| 28–42 s | Dashboard Policy tab: one rule allows, one asks a person, one refuses. | **Your policy allows, refuses, or asks a person.**                                     |
| 42–50 s | End card.                                                              | **Get early access**                                                                   |

### S6. AI agents on WordPress

- **Length:** 50 s · **Source page:** /ai-agents-wordpress
- **Hook (0–3 s):** "Would you give an agent your client's WordPress login?"

| Time    | Beat                                                                       | On-screen text                                                         |
| ------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 0–3 s   | Text card over a blurred WordPress post.                                   | **Would you give an agent your client's WordPress login?**             |
| 3–10 s  | Text card.                                                                 | **Every mistake goes live at once.**                                   |
| 10–22 s | Dashboard: the post proposed by the agent; a person approves that version. | **A person approves the exact post.**                                  |
| 22–30 s | Terminal: the agent publishes with its own access and reports.             | **The agent publishes, not Levyrail.**                                 |
| 30–44 s | Receipt: VERIFIED with the evidence of the read-back.                      | **Levyrail reads it back from the site. VERIFIED only if it matches.** |
| 44–50 s | End card.                                                                  | **Get early access**                                                   |

Dependency: same as fallback item FB-2.

### S7. One receipt, four questions

- **Length:** 45 s · **Source pages:** /ai-agent-audit-trail, /docs-receipts
- **Hook (0–3 s):** "A client asks what your agent did. What do you show?"

| Time    | Beat                                                   | On-screen text                                                                                           |
| ------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| 0–3 s   | Text card.                                             | **A client asks what your agent did. What do you show?**                                                 |
| 3–9 s   | Text card.                                             | **The agent's own log is the agent's account of itself.**                                                |
| 9–35 s  | Receipt, four sections highlighted in turn, ~6 s each. | **Who decided?** · **What did the agent report?** · **What did Levyrail check?** · **What did it cost?** |
| 35–40 s | Text card.                                             | **What was checked and what was reported, never mixed.**                                                 |
| 40–45 s | End card.                                              | **Get early access**                                                                                     |

### S8. Pending is not zero

- **Length:** 40 s · **Source pages:** /glossary (Budget, Pending cost), /how-it-works
- **Hook (0–3 s):** '"Cost: 0". Is it?'

| Time    | Beat                                                                                      | On-screen text                                              |
| ------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 0–3 s   | Text card.                                                                                | **"Cost: 0". Is it?**                                       |
| 3–9 s   | Text card.                                                                                | **A cost not reported yet is not zero.**                    |
| 9–20 s  | Receipt or Actions list: a cost shown as **pending**.                                     | **Levyrail shows it as pending. Never as zero.**            |
| 20–33 s | Terminal: propose over the budget → refused at propose; dashboard shows nobody was asked. | **Over budget? Refused before anyone is asked to approve.** |
| 33–40 s | End card.                                                                                 | **Get early access**                                        |

Dependency: LEV-004 cost values on the receipt live on production (C1).

### S9. Approval for MCP agents

- **Length:** 45 s · **Source page:** /mcp-agent-approval
- **Hook (0–3 s):** "Your MCP agent can call any tool it has. Right now."

| Time    | Beat                                                       | On-screen text                                                       |
| ------- | ---------------------------------------------------------- | -------------------------------------------------------------------- |
| 0–3 s   | Text card.                                                 | **Your MCP agent can call any tool it has. Right now.**              |
| 3–9 s   | Text card.                                                 | **A confirm prompt asks one person and leaves no record.**           |
| 9–22 s  | Agent client calls `propose_action` → `REQUIRE_APPROVAL`.  | **Before it acts, it asks Levyrail.**                                |
| 22–32 s | Dashboard: a person approves. Agent calls `report_result`. | **A person approves. No tool can approve.**                          |
| 32–39 s | Receipt.                                                   | **The result is recorded. Self-reported unless Levyrail checks it.** |
| 39–45 s | End card.                                                  | **Get early access**                                                 |

Dependency: MCP server with `report_result` live on production (C3). Show a terminal-based MCP client only; do not show the brand of the agent app.

### S10. Approval alone stops at the yes

- **Length:** 40 s · **Source pages:** /levyrail-vs-approval-tools (also /levyrail-vs-building-it-yourself)
- **Hook (0–3 s):** "Someone said yes. Then what happened?"

| Time    | Beat                                                | On-screen text                                                                |
| ------- | --------------------------------------------------- | ----------------------------------------------------------------------------- |
| 0–3 s   | Text card.                                          | **Someone said yes. Then what happened?**                                     |
| 3–12 s  | Text card.                                          | **An approval step stops at the yes. After that, it takes the agent's word.** |
| 12–28 s | Dashboard approve → receipt VERIFIED with evidence. | **Levyrail approves before, and checks after.**                               |
| 28–34 s | Text card.                                          | **You can use both.**                                                         |
| 34–40 s | End card.                                           | **Get early access**                                                          |

No tool names on screen: the comparison is by type of tool, as on the page.

**Reserve (not in the ten):** an x402 explainer from /what-is-x402. Post it only when /ai-agent-spending-limits no longer says "being built for launch", and keep its wording: Levyrail never moves money; a payment is always self-reported.

## 4. Assumptions to confirm

1. The launch video can be recorded from production on 27–31 Dec, before the debut (~29 Jan in BETA_SCOPE §2). If production is not public by then, the founder records from the environment C2 names as production-equivalent, and the video is not published before the features shown are live.
2. Stripe test mode is acceptable for the demo; the badge reads "Demo shop" and the payment ids show only the `pi_` / `re_` prefix.
3. The Telegram message format on production matches F2 spec §3 (includes the line about the chat limit and the "agent's own words" marking); the script films it as it is.
4. The 9:16 shorts reuse footage from the launch takes where possible; each short's dependency note says what must be live.
