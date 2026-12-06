# Install in two minutes: the way in to all seven debut features (draft)

Status: **draft by C2, 6 Dec 2026, for the founder and C4.** Owner: C2 (founder, #278 7448029957,
7448108927, 7448124550, 7448295248). C1 only confirms that keys and the test path are ready. Not a
new feature: it is the door to the seven. Spec first (hard rule 8); no code before it is merged.

## 1. The measure and the audience

The target user is an agency (SEO, content) that **does not code, has no Node and opens no
terminal**. Measure (founder, #278 7448108927): **from creating an account to the first receipt in at
most 2 minutes, with no terminal for a person who does not code.** A developer path exists but is
built after the no-code paths. The page that holds all of it, "Install in two minutes", **opens with
the no-code way**; the other ways are tabs below it.

## 2. What already works (so the first receipt needs nothing new)

- Agent keys, created by a signed-in person in the dashboard; the secret is shown **once** (ADR-005
  §2.9, `ApiKeys.tsx`). **The prefix says the environment, not a restricted mode**: `lr_live_` when
  `LEVYRAIL_ENV=production`, `lr_test_` elsewhere (ADR-005, api-spec §0); so in production there is
  **no "test key" yet**: every key is `lr_live_`.
- `custom.hello`: an action type that is always accepted and names no target, so a first proposal
  touches nothing outside Levyrail (`Onboarding.tsx`, `/start`). It needs no connector.
- Three MCP tools over stdio (`propose_action`, `check_budget`, `get_receipt`; no approval tool, so an
  agent cannot approve itself) and the TypeScript SDK; both **private, not on npm** today
  (`SDK_PUBLISHED = false` in `QuickstartTs.tsx`).
- `/start` with `curl` and TypeScript scripts and a clock (goal 10 minutes today).

The **test mode** the founder asked for does not exist as a key kind. For now it is "an ordinary agent
key used only for `custom.hello`", which is harmless because that action names no target. The sandbox
of F5 (a safe key that replays real policy without side effects) is the real test key and replaces it
when it exists; this spec works with either, and C1 says whether F5's key is ready for the debut
(#278 7448029957, 7448108927). Until then the page says honestly that the key is an ordinary one.

## 3. The four ways in, in order

### 3.1 "Copy the install prompt" (no code, no terminal), first

A button on the dashboard copies **one block of text** that the person pastes into the agent they
already use (Claude Code, Cursor, Cowork and the like). The text:

1. says what Levyrail is in two lines, and what the agent is about to do: add the Levyrail MCP server
   to its own configuration and send **one `custom.hello` proposal**;
2. carries a **new agent key** (a sandbox key when F5 has one) and the API URL, and tells the agent to put the key in the tool's
   configuration or an environment variable, **never to print it back, log it or write it in a file
   that is committed**;
3. tells the agent to propose the hello action, then tell the person to **open the dashboard link to
   approve it** (the agent cannot), and to read the receipt with `get_receipt` afterwards;
4. is plain text with no instruction hidden in markup.

Rules: the page says in one sentence that this works **only with an agent that can edit files or use
tools**; the key is created when the button is pressed and is **shown once** (the copied text is the
only place it appears; it is not stored by the page, not in the URL, not in a log, hard rule 10);
the key is an **agent** key (it can propose and read, never approve, so an agent cannot approve
itself) with a short expiry if the API offers one, and the page tells the person to revoke it on the
keys page after the trial. Honest limit, stated on the page: the key passes through the agent's model
provider; use the sandbox key when it exists, and a longer-lived key is made on the keys page, not
in the prompt.

### 3.2 One-click buttons and no-code tools

- **Cursor and VS Code:** an install link that adds the MCP server with one click. The exact link
  formats and which products take them are **checked by running each one** before they go on the
  page (founder: confirm each tool really works before naming it; no brand is tied to one vendor).
- **n8n:** the existing node in `integrations/n8n`, with a step-by-step guide with screenshots, and
  the listing in the community nodes (founder item 4 of #278 7448029957).
- **Make and Zapier:** one guide page that uses their HTTP and webhook steps; **no connector of our
  own** (after the debut, founder).
- **Remote MCP (one URL):** the founder decided (#278 7448295248) that a small remote MCP is part of
  the debut. Two versions (C1's estimate, issue #812): the **header version** (URL and the agent key
  in a header; Cursor and Claude Code take it) is almost free for the core and its HTTP shell is
  C2's; the **sign-in version** (claude.ai, ChatGPT) needs an OAuth server and is C1's and C4's. This
  spec covers only the shell and the page text; the shell is a stateless HTTP transport over the
  same three tools, tenant from the key, no approval tool, no new rule.

### 3.3 One line to paste, for developers

After 3.1 and 3.2: the Python SDK generated from `apps/api/openapi.json`; `npx -y @levyrail/mcp-server`
with `LEVYRAIL_API_KEY`; and `npx @levyrail/init` (asks which tool, writes the right configuration
file, sends one test action, prints the dashboard link). `init` writes **only the user's own
configuration file**, never puts the key in `argv` or a log, and is reviewed by C4 as a sensitive PR
(founder, #278 7448029957).

### 3.4 The page

"Install in two minutes": no-code path first (3.1, then 3.2), then tabs (n8n, Make and Zapier, MCP for
Claude, Cursor and VS Code, Python, TypeScript, `curl`). Plain words, few terms. It extends `/start`
(the clock and the `custom.hello` flow already there) instead of adding a second onboarding.

## 4. What this needs from others

| Need                                                                                                                                  | From              |
| ------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| npm organisation `levyrail` and a publish token; **the package names** are for C2 to propose (below)                                  | founder           |
| Whether a sandbox key will exist, and that an agent key reaches `custom.hello` end to end                                             | C1 (confirm)      |
| n8n guide with screenshots, templates: "agent posts SEO content, waits for approval on Telegram", "daily cost limit" (founder item 7) | C2 with C3's node |
| Python SDK generation, `reportResult` nit of the n8n node                                                                             | C3                |
| Remote MCP: sign-in version and the OAuth layer (ADR-011)                                                                             | C1, C4            |

**Package names (proposal, to be confirmed against npm before publishing):** `@levyrail/sdk` (already
the name in the code), `@levyrail/mcp-server`, `@levyrail/init`. The org name `levyrail` must be free
on npm; the founder checks and holds the token (staging extras).

## 5. Tests (written first)

1. The prompt text: contains the API URL and the key placeholder pattern only where the key goes;
   contains the instruction not to print or commit the key; contains no markup that hides text.
2. The button creates the key **once**, shows the text once and keeps nothing in storage, URL or log
   (a test over the page's storage and network calls); a second press creates a new key and says so.
3. Two tenants: tenant B never sees tenant A's key or the hello action.
4. The page opens with the no-code path; every link on it is either a documented, verified tool or
   absent (no claim for a tool that was not run).
5. `init` (when built): never writes the key to `argv`, a log or any file but the named configuration
   file; refuses to overwrite a file it did not create without asking; a dry run prints and writes
   nothing.
6. Timing: a scripted run (fake API, no real terminal) from "account created" to "receipt read" using
   the prompt path measures the steps; the 2-minute figure is **measured on staging by hand** on the
   day (the founder's), not asserted by a unit test.

## 6. Order and size (C2, after staging)

1. This spec (docs). 2. Dashboard: the button and the page (web only, non-core, one PR; the key
   creation route exists). 3. n8n and no-code guides with screenshots and the two templates (docs).
2. Cursor and VS Code links after each is run. 5. Remote MCP HTTP shell (C1 confirms the key; the shell
   is non-core, the authentication stays the existing key check). 6. Package publish (founder's token).
3. `init` and the Python SDK page (developer path). Nothing here changes the core; anything that
   touches authentication, tokens or the tenant check goes to C1 and C4 as `core`. If this does not fit
   before the code freeze (about 27 to 29 Dec) with the seven features, C2 says so on #278 first and
   the founder cuts (#278 7448124550).

## 7. Open points

1. The package names and the npm organisation (founder, §4).
2. Whether a sandbox key (F5) will exist for the debut, and whether a short-lived agent key needs a
   small API change (C1); until then the prompt carries an ordinary agent key.
3. Which tools really install from a link or a URL (run each; §3.2).
4. Whether the prompt may contain a key at all, given the model-provider path (§3.1): proposed yes
   for an agent key with the sentence on the page and a revoke hint, a sandbox key once it exists; C4
   reviews it as sensitive.
