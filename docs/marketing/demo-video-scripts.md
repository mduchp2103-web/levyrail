# Demo video scripts: connect an agent, and one verified WordPress publish

Status: draft, 15 Dec 2026. Videos are not being recorded yet; scripts due 19 Dec. Both scripts use
only features merged on `main` on 15 Dec 2026. Every beat names the file on `main` that backs it.
Replaces nothing: `docs/marketing/video-scripts.md` (launch demo with chat approval and a payment
connector) stays as it is, and this file depends on none of its debut features.

## Open before recording

Each must be checked on staging on the day; a "no" cuts the beat or the video as its cut notes say.

1. The staging dashboard is built with `VITE_MCP_URL`, so **Install** and **Copy install prompt**
   appear.
2. A real AI agent adds the remote MCP server from the pasted prompt. The 8 Dec staging record
   (`docs/progress/2026-12-08-mcp-evidence.md`) used direct protocol calls, not an agent.
3. The approver's display name shows as "Demo approver", or the no-name wording; never a real name.
4. A WordPress publish reaches VERIFIED on staging through `http_check` (e2e step 7 runs only with
   `E2E_VERIFY_URL`; no staging run found).
5. The demo WordPress host exists (`docs/runbook/wordpress-demo-host.md` has not been run on a real
   server).
6. The "pending, not 0" cost is visible before the check; otherwise the overlay only.
7. No caption gives a number of minutes to install until a measured time exists.
8. Receipt signing runs on staging with staging's own key (`docs/runbook/receipt-signing-keys.md`;
   never the production key), and the receipt shows a signature with a `kid`. Only then record the
   optional beat 79a of Script B.

## 0. Rules for both videos

- Record on staging (production sign-up is off in `render.yaml`, `LEVYRAIL_SIGNUPS_ENABLED=false`).
  Show only what runs there on the day. If a beat does not work on the day, cut it; never mock a
  screen and never edit a screenshot.
- Master 16:9 (1920×1080). 9:16 cut: crop to the active window, one window per shot, captions in the
  lower third. Captions burned in. No face and no voice needed; the optional voice line says the
  same as the on-screen text.
- Neutral English. No invented numbers, customers, quotes or logos. No names of AI agent products or
  competitors: say "an AI agent you already use". Hide the agent tool's own name and logo (crop or
  blur its title bar).
- Never say "guarantee", "compliant", "certified" or "read-only access". No tax, invoice or legal
  claim. Levyrail holds no customer funds and never runs the action: "the agent does it".
- The only approval channel shown is the dashboard. No chat approval.
- The person who approves is "Demo approver" (see set-up); never a real name or e-mail address.
- Blur: every API key and agent key (beyond the `lr_test_` prefix), execution tokens, the WordPress
  application password, e-mail addresses (the header line "Signed in as …"), cookie or CSRF values.
- Every demo object is labelled: workspace "Demo workspace", site "Demo site", post title starts
  with "Demo:". A badge "Demo data" sits top-left for the whole video.

## 1. Script A: "Connect an agent and approve its first action" (about 80 s)

**Purpose and use.** Shows the no-code way in: copy one prompt, the agent adds Levyrail itself, a
person approves. Used on the landing page next to `#start` ("Three steps to connect an agent",
`infra/landing/public/index.html`), and in onboarding posts.

**What it honestly shows.** The test action is `custom.hello`: it names no target and changes
nothing. Its receipt records that the agent asked and a person approved; it is not executed and
never reaches VERIFIED (`packages/actions-core/src/adapters/custom.ts`; `docs/debut/install-spec.md`
§1). Do not caption it as verified.

### Set-up before recording

- A staging account in its own workspace named "Demo workspace". Sign in with an account whose
  display name is "Demo approver" (a magic-link user with no name shows "an approver whose name is
  not on record" on the receipt, `apps/web/src/evidence.ts`; either is acceptable, a real name is
  not).
- Staging dashboard built with `VITE_MCP_URL`, so the header shows **Install**
  (`apps/web/src/App.tsx`; `docs/runbook/mcp-service.md` step 5).
- An AI agent you already use that can add a remote MCP server (URL plus header) to its own
  user-level settings. Start from a clean agent configuration with no Levyrail entry. Dark theme,
  font 18+.
- Wake the staging services first (open the dashboard and `/healthz` of the MCP service) so nothing
  sleeps on camera.
- Layout: browser left (~60%), agent right (~40%).
- After recording: revoke the key on **API keys** (`/keys`).

### Beats

| Time  | Screen (real product)                                                                                                                                                             | On-screen text                                            | Optional voice                                                |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------- |
| 0–4   | Dashboard, `/install`. Crop out the heading (its time is not measured yet) and the paragraph that names agent products.                                                           | **Connect an AI agent you already use.**                  | "Connect the agent you already use."                          |
| 4–10  | Click **Copy install prompt**; the status line "The install prompt is on your clipboard…" appears.                                                                                | **One button. A new agent key, made now.**                | "One button copies a prompt with a new agent key."            |
| 10–18 | Agent window: paste the prompt. Scroll slowly; the key line is blurred. Pause on "Do not open the link and do not click approve for me".                                          | **Plain text. You can read every line.**                  | "You paste it into your agent. Nothing in it is hidden."      |
| 18–28 | The agent adds a remote MCP server named `levyrail` to its own user-level settings and lists its tools.                                                                           | **The agent adds Levyrail to its own settings.**          | "The agent adds Levyrail to its own settings."                |
| 28–36 | The agent calls `propose_action` with type `custom.hello`, message "Hello from my agent". Answer shows decision `REQUIRE_APPROVAL`.                                               | **It proposes one harmless test action.**                 | "It proposes one test action that changes nothing."           |
| 36–42 | The agent's reply: open the dashboard link and approve it yourself.                                                                                                               | **The agent asks. It never approves.**                    | "The agent cannot approve. A person does."                    |
| 42–56 | Dashboard, **Approvals** (`/`): the pending `custom.hello`. Open it: proposed content, snapshot hash, Authorization `PENDING`. Click **Approve this version**; notice "Approved." | **You approve this exact version.**                       | "You approve this exact version, in the dashboard."           |
| 56–68 | Click **Receipt**: Authorization `AUTHORIZED`, "approve by Demo approver at …, on snapshot …"; Execution `NOT_STARTED`. Do not zoom on Verification or Cost.                      | **The receipt records: your agent asked, you said yes.**  | "The receipt records that your agent asked and you said yes." |
| 68–75 | Agent window: it calls `get_receipt` and summarises the receipt.                                                                                                                  | **Real actions are done by your agent, not by Levyrail.** | "From here, your agent does the real work itself."            |
| 75–80 | Dashboard, **API keys**: revoke the key. End card over the dashboard: Levyrail, levyrail.com.                                                                                     | **Done trying? Revoke the key.**                          | —                                                             |

### Feature check before recording

| Beat  | Backed by (on `main`)                                                                                                                                                 |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0–10  | `apps/web/src/Install.tsx` (heading, button, status line); `/install` route and **Install** link in `apps/web/src/App.tsx`, shown only when `VITE_MCP_URL` is set     |
| 10–18 | `apps/web/src/install-prompt.ts` (`installPrompt`: user-level settings only, "do not click approve for me")                                                           |
| 18–36 | `packages/mcp-server/src/http.ts`, `server.ts` (`propose_action`); service `levyrail-mcp` in `render.yaml`; staging run in `docs/progress/2026-12-08-mcp-evidence.md` |
| 36    | No approval tool in `packages/mcp-server/src/server.ts`; agent keys never hold `approvals:decide` (`docs/debut/install-spec.md` §2)                                   |
| 42–56 | `apps/web/src/ActionQueue.tsx`; `apps/web/src/ActionDetail.tsx` ("Approve this version" sends the shown `snapshot_hash`); `POST /v1/approvals/{id}/decision`          |
| 56–68 | `apps/web/src/Receipt.tsx`; `GET /v1/actions/{id}/receipt` (`apps/api/src/receipt-json.ts`)                                                                           |
| 68–75 | `get_receipt` in `packages/mcp-server/src/server.ts`                                                                                                                  |
| 75–80 | `apps/web/src/ApiKeys.tsx` (revoke)                                                                                                                                   |

### Cut if not true on the day

- **Install** link missing on staging (no `VITE_MCP_URL`): do not record this video; there is no
  other no-code screen to show.
- The agent refuses or fails to add the remote MCP, or stores the key in a project file: stop; do
  not record a workaround.
- The tools list shows more tools than the prompt names (`main` has six: `propose_action`,
  `check_budget`, `get_receipt`, `get_action`, `list_actions`, `report_result`; the prompt names
  three): fine to show, but do not caption a number of tools.
- Never caption this receipt as VERIFIED or as "executed".

## 2. Script B: "One real WordPress publish, verified" (about 85 s)

**Purpose and use.** The core story: approve the exact version, the agent publishes with its own
access, Levyrail reads the live page itself. Used on the landing `#how` section, the WordPress pages
(`infra/landing/public/ai-agents-wordpress.html`, `guide-ai-agent-wordpress.html`) and social posts.

**Mode shown: delegated** (the only mode customers get, `docs/BETA_SCOPE.md` §1.3). The agent sends
a `http.request` action: method `POST`, the site's posts endpoint as `url`, a `summary` with the
post title, `body_sha256` of the body it will send, and `verification` = `http_check` of the post's
planned public address with `expect.status` 200 and `body_contains` the title (`docs/api-spec-v1.md`
§4.11, `docs/lev-013/spec.md` §4–§5). Managed `cms.publish_post` (Levyrail publishes) is internal
only and is **not** shown.

**No INVALIDATED beat.** In delegated mode the snapshot cannot change after the proposal: a
different post is a new proposal with a new hash and a new approval (`docs/api-spec-v1.md`
§4.1–§4.2). The only delegated path to `INVALIDATED` is an x402 wallet limit change (§4.14), which
is not this video. Say "a changed post needs a new approval", never "editing invalidates the
approval".

### Set-up before recording

- Same staging account and "Demo workspace" as Script A; approver "Demo approver". Policy: the
  sample workspace's rule that asks a person for `http.request` (decision `REQUIRE_APPROVAL`).
- A demo WordPress site over HTTPS with pretty permalinks, so the post's public address has no query
  string (for example `/demo-holiday-opening-hours/`). The agent has its own Author user and
  application password, kept in an environment variable, never on screen
  (`docs/runbook/wordpress-demo-host.md`).
- The agent: a short demo agent script in a terminal that calls the REST API as `/start` does
  (propose, execution token, publish with its own WordPress access, report). Font 18+, prompt
  shortened to `$`. It prints one line per step and never prints a key or token value.
- Declared estimate: a small demo figure, captioned "Demo estimate". Do not zoom on amounts.
- Do one full dry run and keep its receipt as backup footage. Delete the demo posts after recording.

### Beats

| Time  | Screen (real product)                                                                                                                                                                                                | On-screen text                                                    | Optional voice                                                   |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------- |
| 0–4   | Terminal: `Plan: publish "Demo: Holiday opening hours" on Demo site.`                                                                                                                                                | **An AI agent is about to publish on a client's site.**           | "Your agent wants to publish a post."                            |
| 4–10  | Terminal: `propose http.request` → `decision: REQUIRE_APPROVAL · authorization: PENDING`.                                                                                                                            | **It asks Levyrail first.**                                       | "Before it acts, it proposes the post to Levyrail."              |
| 10–15 | Dashboard, **Policy** (`/policy`): the rule for `http.request`, "REQUIRE_APPROVAL: a person decides".                                                                                                                | **Your rule: posts need a person.**                               | "Your policy says a person decides."                             |
| 15–28 | **Approvals** → open the action: target host and URL, proposed content (summary with the title, body hash, the page to check and the expected title), snapshot hash. Click **Approve this version**.                 | **A person approves this exact version.**                         | "A person approves exactly this post, on this site."             |
| 28–33 | Same screen: Authorization `AUTHORIZED`.                                                                                                                                                                             | **A changed post needs a new approval.**                          | "A different post would be a new proposal, with a new approval." |
| 33–40 | Terminal: `request execution token` → `token issued · expires <time>` (value never printed).                                                                                                                         | **One token, for this action only. Ten minutes at most.**         | "The agent asks for one execution token."                        |
| 40–48 | Terminal: `publishing with the agent's own WordPress access…` → `published` → `report result: succeeded`.                                                                                                            | **The agent publishes, not Levyrail.**                            | "The agent publishes with its own access, then reports."         |
| 48–52 | Receipt before the check (if caught): Cost shows "pending", not 0. Otherwise overlay only.                                                                                                                           | **"Published" from the agent is not proof. Pending is not 0.**    | "But the agent's word is not proof."                             |
| 52–68 | Receipt (`/actions/{id}/receipt`): approved by Demo approver on snapshot …, Execution `SUCCEEDED`, Verification **VERIFIED**, `http_check: pass at …`, evidence: url, `http_status` 200, checks true.                | **Levyrail reads the live page itself. VERIFIED, with evidence.** | "Levyrail reads the public page itself and keeps the evidence."  |
| 68–74 | Browser: the live post on Demo site, title visible.                                                                                                                                                                  | **The page the check read.**                                      | —                                                                |
| 74–79 | Receipt header: type, action id, snapshot hash.                                                                                                                                                                      | **One action. One receipt.**                                      | "One receipt: the rule, the person, the result, the check."      |
| 79a   | Optional, only with open item 8: the receipt's signature line (`kid`, "Signed by Levyrail"), then the verify-offline control if the Receipt page has it, showing `valid`.                                            | **Signed. Anyone can check it, without us.**                      | "The receipt is signed. Anyone can check it, without asking us." |
| 79–85 | Optional: **Usage and kill switch** (`/usage`), type a short reason ("Demo") and press **Switch on: refuse new proposals and tokens** → terminal: next propose `403 kill_switch_active`. Switch off after. End card. | **Kill switch: new actions refused.**                             | "And one switch stops new actions."                              |

### Feature check before recording

| Beat  | Backed by (on `main`)                                                                                                                                                                                         |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 4–10  | `POST /v1/actions` (`apps/api/src/routes/actions.ts`); `http.request` adapter `packages/actions-core/src/adapters/http-request.ts`; sample policy asks a person (`tests/e2e/journey.test.ts`, step 3)         |
| 10–15 | `apps/web/src/PolicyScreen.tsx`                                                                                                                                                                               |
| 15–33 | `apps/web/src/ActionDetail.tsx` (generic target host and URL, proposed content, snapshot hash, "Approve this version"); `POST /v1/approvals/{id}/decision`                                                    |
| 33–40 | `POST /v1/actions/{id}/execution-token` (`apps/api/src/routes/execution-token.ts`; one token per action, TTL at most 600 s, api-spec §4.2)                                                                    |
| 40–48 | `POST /v1/actions/{id}/result` (`apps/api/src/routes/execution-result.ts`)                                                                                                                                    |
| 48–52 | `apps/web/src/CostTable.tsx` ("pending", never 0)                                                                                                                                                             |
| 52–68 | `http_check` in `apps/worker/src/verify/http-check.ts` and `verify/run.ts`; VERIFIED only with passing stored evidence (`apps/web/src/evidence.ts`, `Receipt.tsx`); e2e step 7 in `tests/e2e/journey.test.ts` |
| 79–85 | `apps/web/src/UsageAndSwitch.tsx`; `apps/api/src/routes/kill-switch.ts`; staging run in `docs/progress/2026-12-08-mcp-evidence.md` §2                                                                         |

### Cut if not true on the day

- No demo WordPress site reachable from staging: do not record; there is no substitute screen.
- Receipt says UNKNOWN (page not read, title not found, slow cache) instead of VERIFIED: that is the
  honest answer. Do not publish that take as this video; fix the site and record again. Never
  caption a take VERIFIED unless the receipt says so with a passing `http_check` row.
- Pending cost not caught on screen: cut beat 48–52 to the overlay "'Published' from the agent is
  not proof." Never show a pending cost as 0.
- Kill switch beat fails or is slow: end at 79 s on the receipt.
- Beat 79a: no signature on the receipt (`unsigned_reason` set, or signing off on staging): cut the
  beat. Never caption a take "signed" unless the receipt shows a signature, and never say "verified"
  for the signature: signed is not verified (`docs/integrations/receipt-standard.md` §1). If the
  verify-offline control is not on the Receipt page that day, show the signature line only. No
  anchoring caption until anchoring runs (`docs/marketing/differentiators.md` A1).
- Optional public receipt link (`apps/web/src/PublicLink.tsx`, `apps/api/src/public-receipt.ts`):
  add only if it works on staging that day.
