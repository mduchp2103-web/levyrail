# The "agent said done, but it wasn't" demo, and the 5-minute quickstart

> This is a specification, not a guide. To try Levyrail, start with the [quickstart](quickstart.md).

- Status: **approved spec**, 23/12/2026 (levyrail-ops #4, 7987667903); every §6 point as proposed.
  This is pre-debut must-have 8 (levyrail-ops #4, 7886360251): "a demo with a
  caught 'agent said done but it wasn't', and a 5-minute quickstart: one-line MCP install, the n8n
  node, runnable code".
- Owners:
  - **C3:** this spec, the demo's agent code and fault, and the quickstart's example files (each run
    in CI, §3.5);
  - **C6:** the quickstart page on the landing and its words;
  - **C4:** the recording script (`scripts/video/**`), the demo's end-to-end test (`tests/e2e/**`),
    and step 0 of §7;
  - **C2:** the route's key check (`actions:write`, ADR-032 §3.2 amended), and the generator that puts example
    files into the static page (§3.5);
  - **C1:** the demo source of §4, if the maintainer picks it.
- Gate: C9 (spec only).
- Depends on ADR-032 (verify only), ADR-033 (framework wrappers) and the agent-discovery spec
  (`docs/integrations/agent-discovery.md`). ADR-032 and ADR-033 are Accepted (23/12/2026) and the
  spec is approved. The route is `POST /v1/verifications` (ADR-032 §9 point 1), `implemented` on
  `main` (api-spec §2).

## 1. What exists today

- **The quickstart:** `docs/integrations/quickstart.md`, `curl` calls, propose first: the
  proposal, the approval, the token, the report, the receipt. It is the page `/docs-quickstart`.
  Nothing in it verifies without a proposal.
- **The surfaces:**
  - the MCP server (`@levyrail/mcp-server`, unpublished as an npm package), also served at the
    remote endpoint `https://mcp.levyrail.com/mcp` (`examples/claude-mcp/README.md`);
  - the n8n package (`integrations/n8n`, unpublished), with the `Levyrail` node
    (eleven operations: seven of the propose-first flow, plus `Verify`, `Get Verification`,
    `Get Evidence Pack` and `Get Confirmations`) and the `LevyrailConnector` node;
  - the TS and Python SDKs.

  All of them propose first. Since this section was written, `verify` is on `main` (25/12/2026) in
  both SDKs, the MCP server (`verify`, `get_verification`) and the n8n node, all unpublished.

- **The examples:** `examples/` holds `notion-agent`, `claude-mcp`, `typescript-sdk` and others,
  tested by `examples/examples.test.js` and `examples/test_python_examples.py`. `examples/` is in no
  session's area in rule 15 today.
- **The sandbox** (ADR-014): it gives a key that never touches a real system, and it signs no
  receipt. ADR-032 §3.2 refuses it (`422 sandbox_not_verifiable`). So the sandbox cannot run a
  verify-only quickstart.
- **Notion:** Levyrail's connection is read-only (`/v1/connectors/oauth/notion/start`; a grant that
  can write is refused, `credential_can_write`). The agent writes to Notion with its own access,
  which Levyrail never holds.

## 2. The demo: an agent says "done", and Levyrail catches it

### 2.1 What is checked

Levyrail checks the write against **what the agent's tool call claimed**: the arguments the tool
was called with (ADR-033 §2.2). It does not check the write against the person's request. If the
model itself paraphrases the title in its call, the page matches the call and the verdict is
`VERIFIED`. The demo shows the case Levyrail does catch: the tool did something other than what it
was called with, or nothing. The video, the example's README and the quickstart page all say this.

### 2.2 The story (about 90 seconds on screen)

1. **The task.** A person asks an agent: "Publish the launch note in Notion, titled 'Launch notes',
   under the 'Demo' page".
2. **The agent's Notion tool is called** with that title, and answers `ok` with a page id. But the
   page is wrong in one of two ways:
   - (a) **wrong title:** the tool wrote "Launch note", a different title from the one it was called
     with;
   - (b) **no page:** the tool answered `ok` with a well-formed page id, and created nothing.
3. **Levyrail checks.** The ADR-033 wrapper calls `verify` after the tool. Levyrail reads Notion
   with its own read-only access and answers:
   - (a) `MISMATCH`, code `title`: the title check comes before any age check (ADR-032 §3.3);
   - (b) `NOT_FOUND`: Notion's read answers `404` for that id.
4. **The completion gate holds** (ADR-033 §2.4, `gate: "required"`, `maxGateRounds: 2`). The screen
   shows, in order:
   - the tool line of ADR-033 §2.5 with the verdict;
   - the model's attempt to finish, blocked by the gate, which feeds back the gate's message;
   - the model's answer: "The page was made with a different title; it is not done" for (a), or
     "not confirmed: the page was not found" for (b);
   - after the second round, the run ends with `LevyrailGateError`, and the agent never reports the
     task as done.

   The demo agent has **no update tool**, so this is the whole story. A second cut, with an update
   tool, shows the model correcting the title after the `MISMATCH`, then `VERIFIED` (§6 point 2).
   Output is buffered, so no streamed text reaches the screen before the gate decides (ADR-033
   §2.4). Each gate round is a new verification and counts on the demo org's quota.

5. **The verification's page** (the owner's page `<app>/v/<id>`, C5/C8): the verdict, the check,
   the time, and "Checked by Levyrail. Not run or approved by Levyrail."

A last shot shows the same run with the fault off: `VERIFIED`, the gate passes, the agent says done,
and the receipt carries a signature within seconds (a `201` answers `signature: "pending"`, ADR-032
§3.6).

### 2.3 How the fault is made: honest and reproducible

- **What the fault is.** It is injected **in the agent's own tool**, the side Levyrail does not
  control, never in Levyrail. A flag `DEMO_FAULT=wrong_title|no_page|off` makes the demo's Notion
  tool:
  - `wrong_title`: change the title after it receives the arguments, then create the page;
  - `no_page`: return `ok` with a freshly made UUID, without calling Notion;
  - `off`: create the page as called.
- **What it never touches:** Levyrail's read, its judge and the API are the production ones.
- **What the screen says.** The video's first frame says "The fault in this demo is injected on
  purpose, in the agent's tool", and so does the example's README. Showing a staged failure as a
  real incident would be a claim a reader cannot check (rule 10).
- **The code:** `examples/demo-said-done/` (C3, after step 0 of §7), in TS, with the Claude Agent
  SDK package of ADR-033, because its stop hook continues the run (ADR-033 §2.1). The same story
  with `runWithGate` for the OpenAI Agents SDK is a second example, not the video.
  - It is wired into `examples/examples.test.js` (C3).
  - It does not replace `examples/notion-agent`, which stays the propose-first example.

### 2.4 Where it runs

- **The recording** (C4, `scripts/video/`) uses production:
  - a real Notion workspace that the maintainer connects as the demo org's account, and that org's
    agent key;
  - the agent's own Notion integration token, for the writes.

  No secret is in the repository. The script reads the key and the token from the environment. The
  recording never shows either, in the terminal, the install line or shell history. The staged
  run's verifications are real records of the demo org, signed, and anchored in that day's batch
  (ADR-023). They count on its quota
  and stay unpublished.

- **The end-to-end test** (C4, `tests/e2e/`) runs the three cases against the mock API and a fake
  Notion, on every change to the example.
  - **The model is scripted:** a fixed transport for the Claude Agent SDK replays the tool call, the
    attempt to finish and the final text. CI holds no model key.
  - **It asserts:**
    - the verdict line of each case (`MISMATCH title`, `NOT_FOUND`, `VERIFIED`);
    - for the first two, that the run ends with `LevyrailGateError`; for `off`, that the gate
      passes;
    - that the tool was invoked exactly once in each case, and that the fake Notion's create count
      is 1, 0 and 1 for `wrong_title`, `no_page` and `off`. Nothing is resent (rule 5).
  - **What the mock and the fake need:** the mock at `tests/contract/mock` serves the verification
    routes. The fake Notion is either exported from
    `packages/connectors-verified/test/support` for test use by its owner (C1), or the example ships
    its own minimal fake (C3). That choice is made in the first PR of §7.

## 3. The 5-minute quickstart

### 3.1 The shape

A new page, "Verify your agent's work", sits next to today's propose-first quickstart. It does not
replace it. Its URL is chosen with C6 when the page is built. Today's `/docs-quickstart` stays, and
agent-discovery's `llms.txt` links both once the new one exists.

It has three paths, and a reader picks one:

| Path | Steps the reader takes                                                                                                                                                                                         |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP  | Sign in; connect Notion with the connect button (read-only); share a parent page with it; make an agent key; add the Levyrail MCP server; have a Notion write tool in the client; ask the agent to make a page |
| n8n  | Sign in; connect Notion; share a parent page; make an agent key; install the node (self-hosted n8n); import the workflow; set n8n's own Notion credential; run it                                              |
| Code | Sign in; connect Notion; share a parent page; make an agent key; make a Notion integration token for the writes; install the SDK; run the example                                                              |

**Two Notion connections, one page.** The agent writes with its own Notion access (a Notion MCP
server, an integration token, or n8n's Notion credential). Levyrail reads with its read-only
connection. The parent page must be shared with both, in Notion's page picker, or the verdict is
`NOT_FOUND` (ADR-032 §3.3 names this case).

**The time.** The page states a time only after it is measured with new readers, from an account
already made, and says so. Sign-up is timed separately. "5 minutes" is the target, not a claim,
until then (§5).

### 3.2 Troubleshooting (on the page)

| What the reader sees                      | Why, and what to do                                                                                                                            |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `NOT_FOUND`                               | The parent page is not shared with Levyrail's Notion connection. Share it, then verify the same page again (no second write)                   |
| `UNVERIFIABLE`, `object_older_than_token` | The page was made before `since`, for example by hand earlier. Make the page in the same run as `verify`                                       |
| `UNVERIFIABLE`, `same_second_as_token`    | The page was made in the same second as `since`. Verify the same page again with a `since` a few seconds earlier                               |
| `403 forbidden_scope`                     | The key is neither an agent key (`actions:write`) nor a person's key. Use an agent key; a person below `approver` gets `403 insufficient_role` |
| `UNVERIFIABLE`, `credential_can_write`    | Levyrail's Notion connection can write. Reconnect it with read-only access                                                                     |
| No verdict yet (`202`, "still reading")   | Read it again with the verification's id; nothing is wrong yet                                                                                 |

### 3.3 The one-line MCP install

The remote endpoint needs no npm package:

```sh
claude mcp add --transport http levyrail https://mcp.levyrail.com/mcp --header "Authorization: Bearer $LEVYRAIL_API_KEY"
```

- **The local alternative**, once the package is published (§6 point 4), names the API address,
  which the server requires:

  ```sh
  claude mcp add levyrail --transport stdio --env LEVYRAIL_API_URL=https://api.levyrail.com --env LEVYRAIL_API_KEY=$LEVYRAIL_API_KEY -- npx -y @levyrail/mcp-server
  ```

- **The key** comes from the environment, never pasted into the line. The shell expands it when
  the line runs, so its value is stored in plain text in the client's MCP config file: keep that
  file private, and revoke the key if it leaks.
- **One line per client.** The page shows these lines for Claude Code, and the JSON block of
  `examples/claude-mcp/README.md` for other clients. Each is run against the current client version
  before the page is published, as an acceptance item of §7.
- **Then the reader says:** "Make a Notion page titled 'Hello from my agent' under <the shared
  page>, then verify it." The agent calls its own Notion write tool, then `verify` with `object_id`
  and `since`, and prints the verdict line (agent-discovery §3.1). The SDK of §3.5 names the same
  field `object: { id }`; both reach the same API field.

### 3.4 The n8n node

- **Where:** a new "Verify" operation of the `Levyrail` node (ADR-032 §5). Its fields are the
  credentials (the agent key), the type, the expected fields mapped from the Notion node's output,
  the object id, and `since`.
- **`since`:** the imported workflow has a "Date & Time" node **before** the Notion node that stores
  the current time minus one minute, and "Verify" maps `since` from it. `$now` at the Verify node is
  after the write, so it would give `UNVERIFIABLE`. A Wait of more than 7 days between them gives
  `422 invalid_since`.
- **The workflow JSON** (Manual trigger → Date & Time → Notion "Create page" → Levyrail "Verify" → IF
  `verdict == VERIFIED`) is offered for import. Its false branch covers every other verdict and a
  `202` with no verdict yet: "no done without a verdict".
- **Install:** an unverified community node installs on self-hosted n8n only. The path says
  "self-hosted n8n" until the node is verified for n8n Cloud. Publishing is §6 point 4.

### 3.5 Runnable code, run in CI

Each code block on the page is a file in `examples/quickstart/` (C3, after step 0 of §7). CI runs it
against the mock API and a fake Notion on every change. A generator (C2 or C6, §7 step 5) copies the
files into the static page at build time, and a drift test fails when the page and the files
differ.

```ts
import { createClient } from "@levyrail/sdk";
import { Client as Notion } from "@notionhq/client";

const levyrail = createClient({
  apiKey: process.env.LEVYRAIL_API_KEY!,
  baseUrl: process.env.LEVYRAIL_API_URL ?? "https://api.levyrail.com",
});
const notion = new Notion({ auth: process.env.NOTION_TOKEN! }); // your agent's own write access
const parentId = process.env.NOTION_PARENT_PAGE_ID!;
const title = "Hello from my agent";

const since = new Date(Date.now() - 60_000).toISOString();
const page = await notion.pages.create({
  parent: { page_id: parentId },
  properties: { title: { title: [{ text: { content: title } }] } },
});

const v = await levyrail.verify({
  type: "notion.create_page",
  expected: { parent: { page_id: parentId }, title },
  object: { id: page.id },
  since,
  tier: "lite",
  wait: "sync",
});
if (v.state === "reading") console.log(`still reading; read it again: ${v.verification_id}`);
else console.log(v.verdict); // VERIFIED, or MISMATCH, NOT_FOUND, PENDING, UNVERIFIABLE
```

The SDK makes the `Idempotency-Key` that the route requires (ADR-032 §3.2). The Python file,
`examples/quickstart/verify.py`, will be the same. Neither file exists yet: `examples/quickstart/`
(TS and Python) comes with §7 step 1.

### 3.6 What the reader needs that does not exist yet

| Need                                                        | Owner and source                                                           |
| ----------------------------------------------------------- | -------------------------------------------------------------------------- |
| `POST /v1/verifications` live                               | ADR-032 plan, C1, C2, C3: `implemented` on `main`; live once deployed      |
| `verify()` in both SDKs                                     | ADR-032 §5, C3: on `main` (25/12/2026)                                     |
| `verify` in the MCP server, deployed at the remote endpoint | agent-discovery §10 step 1, C3: on `main` (25/12/2026); the deploy is C2's |
| n8n "Verify" operation                                      | ADR-032 §5, C3: on `main` (25/12/2026)                                     |
| An agent key calls the route with `actions:write`           | C2 (route): on `main`                                                      |
| The owner's verification page `<app>/v/<id>`                | ADR-032, C5/C8                                                             |
| The ADR-033 Claude Agent SDK package                        | ADR-033 §5, C3                                                             |
| The free-tier number of verifications                       | ADR-032 §9 point 4, maintainer                                             |
| Notion connect, read-only                                   | exists                                                                     |

## 4. Without a Notion account: a demo source (maintainer decision)

A reader with no Notion account cannot finish the quickstart, and the sandbox cannot verify (§1).
There are two options:

- **(a) Bring your own Notion** (proposed for the debut). This needs no new code. The page says so
  first.
- **(b) A demo source run by Levyrail.** A small "demo notes" service that the agent writes to with
  a demo token, and that Levyrail reads like any provider (C1: an adapter `demo.create_note` and its
  read).
  - Its records show `provider: "demo"` (the signed payload has no free-text field, ADR-032 §3.6), are never public, and never count on the
    quota.
  - This adds a provider and an adapter, so it needs its own short ADR if chosen.

## 5. Hard rules

- **Rule 2:** every example takes the key from the environment, never from code or the model. No
  example names an org or account id from model output.
- **Rule 5:** the demo's fault never resends. The end-to-end test counts the tool's calls and the
  fake's creates.
- **Rule 6:** the demo shows `VERIFIED` only from Levyrail's own read.
- **Rule 10:**
  - The injected fault is stated on screen and in the README.
  - What is checked (the tool call's claim, not the person's request) is stated in the video, the
    README and the page.
  - The quickstart's time is stated only as measured, with sign-up timed separately.
  - The n8n path says self-hosted until the node is verified.
  - No claim of "works with every agent".
- **Secrets:** no key or token in the repository, the video or the page. The page uses
  `$LEVYRAIL_API_KEY`, never an inline key.

## 6. Maintainer decisions (23/12/2026, 7987667903: every point as proposed)

1. **The demo source:** bring your own Notion for the debut (proposed), or a Levyrail-run demo
   source (§4 b) with its own ADR.
2. **The demo's agent:** the Claude Agent SDK package (proposed, its stop hook continues the run),
   or another framework. Also whether the video is the no-update cut (proposed) or the cut where the
   model corrects the title.
3. **The demo org, its Notion workspace and the agent's Notion token** for the recording: a
   maintainer step (connect, make the key, keep all of it out of the repository).
4. **Publishing** `@levyrail/mcp-server` and the n8n node before the debut: a maintainer step. The
   MCP path works without it through the remote endpoint; the n8n path needs it.

## 7. Plan (after ADR-032's route is live)

0. **C4:** add `examples/demo-said-done/**` and `examples/quickstart/**` to C3's area in rule 15.
1. **C3:** `examples/quickstart/` (TS and Python) with CI against the mock, the mock's verification
   routes, and the n8n workflow JSON.
2. **C3:** `examples/demo-said-done/` with the three fault modes.
3. **C4:** the end-to-end test of §2.4, then the recording script.
4. **C3:** run the install lines of §3.3 against the current client versions, as the acceptance
   item.
5. **C2 or C6:** the generator and drift test that put the example files into the page.
6. **C6:** the quickstart page, its troubleshooting table, and the measured time.
7. **Maintainer:** the demo org, its Notion connection, key and token; npm publishing.
