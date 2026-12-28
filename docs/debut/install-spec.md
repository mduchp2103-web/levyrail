# Install in two minutes: the way in to all seven debut features (draft)

Status: **draft by C2, 6 Dec 2026, for the founder, C3 and C4.** Owner: C2 (founder, #278 7448029957,
7448108927, 7448124550, 7448295248); C1 only confirms that keys and the test path are ready. Not a new
feature: it is the door to the seven. Spec first (hard rule 8); no code before it is merged.

## 1. The measure and the audience

The target user is an agency (SEO, content) that **does not code, has no Node and opens no
terminal**. Measure (founder, #278 7448108927): **from creating an account to the first receipt in at
most 2 minutes, with no terminal for a person who does not code.** A developer path exists but is
built after the no-code paths. The page that holds all of it, "Install in two minutes", **opens with
the no-code way**; the other ways are tabs below it.

**What "first receipt" is.** The MCP tools propose, check the budget and read a receipt; there is no
tool for the execution token or the result report (`docs/integrations/mcp-server.md`: an agent that can
propose must not approve itself, and execution is the agent's own step). So the first receipt on the
MCP path is the receipt of a `custom.hello` action that was **proposed and approved and not executed**
(`custom` never reaches VERIFIED). The page says that in one sentence: "This receipt shows that your
agent asked, you approved, and Levyrail recorded it. Your agent does the real work itself." The fuller
`/start` path (token, result, self-reported receipt) stays for developers. Whether to add a fourth MCP
tool so that the no-code path reaches an executed receipt is open (§7.5); it is C3's and the founder's.

## 2. What already works

- Agent keys, created by a signed-in person in the dashboard; the secret is shown **once** (ADR-005
  §2.9, `ApiKeys.tsx`). **The prefix says the environment, not a restricted mode**: `lr_live_` when
  `LEVYRAIL_ENV=production`, `lr_test_` elsewhere (ADR-005, api-spec §0); in production there is **no
  "test key" yet**. An agent key can propose any delegated type, cancel, and read the org's own actions
  and receipts (`actions:write`, `actions:read`, `receipts:read`); it **never holds** `approvals:decide`.
  It has **no expiry** today (ADR-005 §2.9), and a free org may hold at most `LEVYRAIL_FREE_MAX_KEYS`
  keys (10; the 11th press answers 409 `key_limit_reached`).
- `custom.hello`: always accepted, delegated only, names no target, needs no connector. With no policy
  the decision is `REQUIRE_APPROVAL` (api-spec §4), so a person must approve it in the dashboard.
- Three MCP tools over **stdio** (`propose_action`, `check_budget`, `get_receipt`) and the TypeScript
  SDK; both are `"private": true` and **not on npm** yet (`SDK_PUBLISHED = false`).
- `/start` with `curl` and TypeScript scripts and a clock (goal 10 minutes today).

The **test mode** the founder asked for does not exist as a key kind. For now it is "an ordinary agent
key used for `custom.hello`". The sandbox of F5 is the real test key and replaces it when it exists;
C1 says whether it is ready for the debut (#278 7448029957). Until then the page says honestly that the
key is an ordinary agent key, and that **the action is harmless but the key is not** (it can propose
other actions under the org's policy).

## 3. The ways in, in order

### 3.0 The transport the no-code path uses (must exist before the button)

The no-code user has no Node, so the prompt **cannot** tell the agent to run `npx @levyrail/mcp-server`
(stdio, needs Node, and the package is not published). The prompt sets up the **remote MCP over HTTP
with the key in a header** (a URL, no install): the "header version" of C1's estimate (issue #812,
about one hour of C1 to confirm that the agent key is enough). Cursor and Claude Code are reported to
accept a URL plus header; this is **C1's claim, not yet run**, and §3.2 requires running each tool
first. Until the shell exists and is deployed, **the button does not ship** and the page offers only the
developer paths. The `npx` form is the fallback for an agent whose machine already has Node, once the
package is published (C3, below).

**The shell (security surface).** It receives bearer keys from the internet, so it is treated as
**core** (hard rule 15: auth, tokens; unsure means core) and reviewed by C4, even though the founder
said only the auth part is core. Requirements, each with a test (§5): it only **forwards** the key to
the API, which verifies it, and never verifies, stores or logs the key; it creates **no client or key
cache across requests** (request A then request B in one process never reuse A's SDK client: the
obvious cross-tenant bug); it checks `Origin` for browser callers (DNS rebinding); it exposes the same
three tools and no approval tool; tenant comes from the key only; errors never contain the key.
**Where the code lives:** `packages/mcp-server/**` is C3's area (hard rule 15), so C2 asks C3 on #278 to
add an HTTP entry to that package, or agrees a division; C2 owns the deployment (`render.yaml`) and the
page. The founder named C2 as owner of the whole install experience (#278 7448029957), which does not
by itself move the area of another session; the PR that touches `packages/mcp-server/**` says so.

### 3.1 "Copy the install prompt" (no code, no terminal), first on the page

A button on the dashboard creates an agent key and copies **one block of text** that the person pastes
into the agent they already use (Claude Code, Cursor, Cowork and the like; each is named on the page
only after it is run, §3.2). The text:

1. says what Levyrail is in two lines and what the agent is about to do: add the Levyrail **remote MCP
   URL** to its own **user-level** MCP configuration and run **one check**, or, when nothing is
   connected, send **one `custom.hello` proposal**;
2. carries the exact URL, the exact tool names and the key, and **pins** them: "use exactly this URL; do
   not install any other package; run no command that is not listed here";
3. tells the agent to store the key **only in the user-level MCP configuration of the tool**, never in a
   project file (not `.mcp.json`, not `.cursor/mcp.json`, not `.env`, not a shell profile), never to
   print it back, log it or echo it in a command;
4. tells the agent to check first, with no policy and no approval: it asks where, makes one Notion page
   with its own tool and calls `verify`. Only when it cannot do that (no `verify` tool, no Notion
   tool, Notion not connected) does it propose the hello action and then tell the person to **open the dashboard link
   written in this prompt** (literal text, never built from a tool or API answer) and approve it
   **themselves**: an agent with browser or computer control must not open the link and click for them;
   then read the receipt with `get_receipt`;
5. is plain text with no instruction hidden in markup.

Rules on the page: it works **only with an agent that can edit its own configuration or use tools**; the
key is created when the button is pressed and shown **once**; after the paste it also exists in the
agent's chat history on disk, in clipboard history and at the model provider, so **revoking it on the
keys page after the trial is a required step** shown next to the button, not a hint; **paste only a
prompt copied from your signed-in dashboard** (a look-alike prompt with another URL or package is the
obvious attack); every press counts toward the 10-key limit and the page says so. A key that expires
by itself would be better than a reminder: the founder approved it on 7 Dec (#278 7480920388, item 4) as
a **trial key that expires after 24 hours**, specified in ADR-005 §10; until that ships (C1 migration, C3
contract) the revoke step stays required and the button does not use `trial`.

### 3.2 One-click buttons and no-code tools

- **Cursor and VS Code:** an install link that adds the remote MCP with one click. The exact link
  formats and which products take them are **checked by running each one** before they go on the page
  (founder: confirm each tool, no brand tied to one vendor; ChatGPT, Gemini CLI and Windsurf likewise).
- **n8n:** the node in `integrations/n8n` (C3's area) with a step-by-step guide with screenshots (C2),
  and the community-node listing (founder item 4, #278 7448029957).
- **Make and Zapier:** one guide page that uses their HTTP and webhook steps; **no connector of our
  own** (after the debut, founder).
- **Claude Code plugin and Claude Desktop extension (founder 7448108927, item 3):** the extension is
  one of the few paths with neither a terminal nor Node, so it is worth a try; "if cheap". Status:
  **not started**; C2 decides after the shell exists, and says on #278 if it does not fit.
- **Sign-in remote MCP** (claude.ai, ChatGPT; one URL and a Levyrail login) is C1's and C4's (OAuth
  layer, ADR-011, #812). The founder asked for both (#278 7448295248). If C1's cut list removes it
  first, **the header version ships and the page does not list claude.ai or ChatGPT.**

### 3.3 One line to paste, for developers (after 3.1 and 3.2)

`npx -y @levyrail/mcp-server` with `LEVYRAIL_API_KEY` (stdio), the Python SDK generated from
`apps/api/openapi.json` with function-calling tool definitions next to it (founder 7448108927, item 5;
C3), and `npx @levyrail/init` (asks which tool, writes the right configuration file, sends one test
action, prints the dashboard link; the dashboard fills the new key into the snippet it shows, founder
7448029957). `init` writes **only the user's own configuration file**, never puts the key in `argv` or a
log, and is reviewed by C4 as a sensitive PR. It is a new package, so its area is not yet assigned
(proposal: C3's area, like the other published packages; C2 writes it by the founder's assignment, with
C3's agreement).

### 3.4 The page

"Install in two minutes": no-code path first (3.1, then 3.2), then tabs (n8n, Make and Zapier, MCP for
Claude, Cursor and VS Code, Python, TypeScript, `curl`). Plain words, few terms. It extends `/start`
(the clock and the `custom.hello` flow already there) instead of adding a second onboarding.

## 4. What this needs from others

| Need                                                                                                                                                                                                                                                                                                     | From                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Publishing: the npm org `levyrail` exists; C3 publishes `@levyrail/sdk` and `@levyrail/mcp-server` through `publish.yml` with trusted publishing, and the founder holds a 7-day token for the first publish (`docs/runbook/founder-2026-12-07.md`, C3 section). `@levyrail/init` is not in that list yet | C3, founder             |
| An HTTP entry in `packages/mcp-server` (§3.0)                                                                                                                                                                                                                                                            | C3 (or an agreed split) |
| That an agent key is enough for the header remote MCP; whether a sandbox key will exist; a key that expires (§7.2)                                                                                                                                                                                       | C1                      |
| Python SDK generation, function-calling definitions, the `reportResult` nit of the n8n node                                                                                                                                                                                                              | C3                      |
| n8n guide with screenshots; templates "agent posts SEO content, waits for approval on Telegram" and "daily cost limit" (founder item 7)                                                                                                                                                                  | C2 with C3's node       |
| Sign-in remote MCP and the OAuth layer (ADR-011)                                                                                                                                                                                                                                                         | C1, C4                  |

## 5. Tests (written first)

1. The prompt text: contains the exact URL and tool names and the key only where it goes; contains
   each of the sentences of §3.1 (user-level configuration only, no project file, never print the key,
   dashboard link is literal, the person approves, run no other command); no markup hides text. These
   are checks that the **text** says it; whether an agent obeys is not testable here and the page says
   so.
2. The button creates the key **once**, shows the text once and keeps nothing in storage, URL or log
   (a test over the page's storage and network calls); a second press creates a new key and says so;
   the 11th answer `key_limit_reached` is shown as such.
3. Two tenants, two sites: tenant B never sees tenant A's key or hello action.
4. The page opens with the no-code path; every link on it is a documented, **run** tool or absent.
5. **The shell:** request A (key A) then request B (key B) in one process: B's calls carry only key B
   and see only B's data (a mock API that records the `Authorization` of each call); the key never
   appears in any log line or error text (captured output search); a request with a foreign `Origin`
   is refused; there is no approval tool; a missing or malformed key is answered by the API's own 401,
   unchanged.
6. `init` (when built): never writes the key to `argv`, a log or any file but the named configuration
   file; refuses to overwrite a file it did not create without asking; a dry run prints and writes
   nothing.
7. The 2-minute figure is **measured on staging by hand** (the founder's account, a stopwatch), not
   asserted by a unit test; a scripted run with a fake API checks only the number of steps.

## 6. Order and size (C2, after staging)

1. This spec (docs).
2. The remote MCP HTTP entry and its deployment (§3.0; **core**, C4), with C1's confirmation of the
   key.
3. The package publish (C3, founder's token).
4. Dashboard: the button and the page (web only, non-core, one PR) **only once 2 and 3 exist**.
5. n8n and no-code guides with screenshots and the two templates (docs).
6. Cursor and VS Code links after each is run.
7. `init` and the Python SDK page (developer path).

Nothing here changes the core except step 2; anything that touches authentication, tokens or the
tenant check goes to C1 and C4 as `core`. If this does not fit before the code freeze (about 27 to 29
Dec) with the seven features, C2 says so on #278 first. **Founder, 7 Dec (#278 7480920388, item 3):
the connect flow is mandatory scope of the debut, not a cut candidate; nothing here is cut for time.**
The button and the page are built as soon as #841 (the remote MCP service) is in `main`; C2 owns the
flow end to end and measures "sign-up to first receipt in at most 2 minutes" every week on staging.

## 7. Open points

1. Whether `@levyrail/init` is wanted for the debut or is cut (§3.3, it is last in the order).
2. **Decided 7 Dec (#278 7480920388, item 4): a trial key that expires after 24 hours**, written as
   ADR-005 §10 (C2), with the column and the check by C1 (migration, core) and the contract by C3. The
   button uses it once those exist.
3. Which tools really install from a link or a URL (run each; §3.2).
4. Whether the prompt may carry a key at all, given the model-provider path (§3.1): proposed yes for
   an agent key with the warnings above; a sandbox key once it exists; C4 reviews the page and the
   prompt as sensitive.
5. **Decided 7 Dec (#278 7480920388, item 5): a fourth MCP tool** lets the agent report its result, so
   that the no-code path ends in a real receipt, not only an approved one (§1). C3 builds it; until it
   exists the page says what the first receipt shows (§1).
