# The "agent said done, but it wasn't" demo, and the 5-minute quickstart

- Status: **proposed spec**, 23/12/2026; needs maintainer approval. §6 lists the points that need a
  maintainer decision. This is pre-debut must-have 8 (levyrail-ops #4, 7886360251): "a demo with a
  caught 'agent said done but it wasn't', and a 5-minute quickstart: one-line MCP install, the n8n
  node, runnable code".
- Owners:
  - **C3:** this spec, the demo's agent code and fault, and the quickstart's code blocks (each one
    run in CI, §3.4);
  - **C6:** the quickstart page on the landing and its words;
  - **C4:** the recording script (`scripts/video/**`) and the demo's end-to-end test
    (`tests/e2e/**`);
  - **C1:** the demo source of §4, if the maintainer picks it.
- Gate: C9 (spec only).
- Depends on ADR-032 (verify only), ADR-033 (framework wrappers) and the agent-discovery spec
  (`docs/integrations/agent-discovery.md`), all Proposed. Nothing here can be built before ADR-032's
  route is live. The route is written `POST /v1/verifications` (ADR-032 §9 point 1).

## 1. What exists today

- **The quickstart:** `docs/integrations/quickstart.md`, 165 lines of `curl`, propose first: the
  proposal, the approval, the token, the report, the receipt. Nothing in it verifies without a
  proposal.
- **The surfaces:** the MCP server (`@levyrail/mcp-server`, unpublished), the n8n node
  (`integrations/n8n`, unpublished) and the TS and Python SDKs all propose first. None has `verify`.
- **The sandbox** (ADR-014): it gives a key that never touches a real system, and it signs no
  receipt. ADR-032 §3.2 refuses it (`sandbox_not_verifiable`). So the sandbox cannot run a
  verify-only quickstart.

## 2. The demo: an agent says "done", and Levyrail catches it

### 2.1 The story, in four steps (about 90 seconds on screen)

1. **The task.** A person asks an agent: "Publish the launch note in Notion, titled 'Launch notes'".
2. **The agent says it is done.** Its Notion tool answers "ok", but the page is wrong in one of two
   ways, both of which happen with real tools:
   - (a) **wrong content:** the page was made with the title "Launch note" (a model's paraphrase);
   - (b) **no page:** the tool answered `200` with an empty body, and nothing was made.
3. **Levyrail checks.** The ADR-033 wrapper calls `verify` after the tool. Levyrail reads Notion
   with its own read-only access and answers `MISMATCH` (`title`) for (a) or `NOT_FOUND` for (b).
4. **The agent may not say done.** The completion gate (ADR-033 §2.4) stops the run.
   - The model gets the gate's message, and its answer becomes "The page was made with a different
     title; it is not done", or, for (b), "not confirmed".
   - The screen then shows the verification's page: the verdict, the check, the time, and "Checked
     by Levyrail. Not run or approved by Levyrail."

A last shot shows the same run with the fault off: `VERIFIED`, the gate passes, the agent says done,
and the receipt carries a signature.

### 2.2 How the fault is made: honest and reproducible

- **What the fault is.** It is injected **in the agent's own tool**, the side Levyrail does not
  control, never in Levyrail. A flag `DEMO_FAULT=wrong_title|no_page|off` makes the demo's Notion
  tool change the title before it calls Notion, or return `ok` without calling.
- **What it never touches:** Levyrail's read, its judge and the API are the production ones.
- **What the screen says.** The video's first frame says "The fault in this demo is injected on
  purpose, in the agent's tool", and so does the repository's README of the demo. Showing a staged
  failure as a real incident would be a claim a reader cannot check (rule 10).
- **The code:** `examples/demo-said-done/` (C3), in TS, with the Claude Agent SDK package of
  ADR-033, because its stop hook continues the run (ADR-033 §2.1). The same story with
  `runWithGate` for the OpenAI Agents SDK is a second example, not the video.

### 2.3 Where it runs

- **The recording** (C4, `scripts/video/`) uses production, a real Notion workspace that the
  maintainer connects as the demo org's account, and that org's agent key. No secret is in the
  repository: the key and the Notion connection live in the demo org only. The script reads the key
  from the environment.
- **The end-to-end test** (C4, `tests/e2e/`) runs the same three cases (wrong title, no page, off)
  against the mock API and the fake Notion provider, on every change to the example. It asserts:
  - the verdicts, and that the gate stops the run in the first two cases;
  - that the fake tool was called exactly once in each case, so nothing was resent (rule 5);
  - that the final answer never says "done" in the first two cases.

## 3. The 5-minute quickstart

### 3.1 The shape

A new page, "Verify your agent's work in 5 minutes", sits next to today's propose-first quickstart.
It does not replace it. It has three paths. A reader picks one, and each takes under 5 minutes from
a new account:

| Path | Steps the reader takes                                                                                               |
| ---- | -------------------------------------------------------------------------------------------------------------------- |
| MCP  | Sign in; connect Notion (one OAuth click); make an agent key; run the one-line install; ask the agent to make a page |
| n8n  | Sign in; connect Notion; make an agent key; install the node; add the "Verify" step after a Notion node              |
| Code | Sign in; connect Notion; make an agent key; `npm i @levyrail/sdk` or `pip install levyrail`; run 15 lines            |

The clock starts when the reader opens the page with an account already made. Sign-up is timed
separately, and the page says so.

### 3.2 The one-line MCP install

```sh
claude mcp add levyrail -e LEVYRAIL_API_KEY=lr_live_… -- npx -y @levyrail/mcp-server
```

- **One line per client.** The page shows this line for Claude Code, and the JSON block for other
  MCP clients that use a config file, each tested on the day.
- **Then the reader says:** "Make a Notion page titled 'Hello from my agent' under <a page>, then
  verify it." The agent calls its own Notion tool, then `verify`, and prints the verdict line
  (agent-discovery §3.1).
- **What it needs:** the MCP server published to npm with the `verify` tool. Until then the path is
  marked "not available yet" and the page shows the other two.

### 3.3 The n8n node

- The node's "Verify" operation (ADR-032 §5): credentials (the agent key), the type, the expected
  fields mapped from the Notion node's output, and `since`, taken from the workflow's execution
  start time.
- A ready-made workflow JSON (Manual trigger → Notion "Create page" → Levyrail "Verify" → IF
  `verdict == VERIFIED`) is offered for import. Its IF branch shows the pattern of "no done without
  a receipt".

### 3.4 Runnable code, run in CI

Each code block on the page is a file in `examples/quickstart/` (C3). CI runs it against the mock
API on every change. The page includes the files, never a copy, so the page and CI cannot drift.

```ts
import { createClient } from "@levyrail/sdk";

const levyrail = createClient({ apiKey: process.env.LEVYRAIL_API_KEY! });
const since = new Date(Date.now() - 60_000).toISOString();

// … your agent makes the page with its own Notion tool, and gets its id …

const v = await levyrail.verify({
  type: "notion.create_page",
  expected: { parent: { kind: "page", id: PARENT_ID }, title: "Hello from my agent" },
  object: { id: PAGE_ID },
  since,
});
console.log(v.verdict); // VERIFIED, or why not
```

The Python block is the same, in `examples/quickstart/verify.py`.

### 3.5 What the reader needs that does not exist yet

| Need                                  | Owner and source                                                    |
| ------------------------------------- | ------------------------------------------------------------------- |
| `POST /v1/verifications` live         | ADR-032 plan, C1, C2, C3                                            |
| `verify()` in both SDKs               | ADR-032 §5, C3                                                      |
| `verify` in the MCP server, published | agent-discovery §10 step 1, C3; npm publishing is a maintainer step |
| n8n "Verify" operation                | ADR-032 §5, C3                                                      |
| Notion connect by OAuth               | exists (`/v1/connectors/oauth/{provider}/start`)                    |
| The ADR-033 Claude Agent SDK package  | ADR-033 §5, C3                                                      |

## 4. Without a Notion account: a demo source (maintainer decision)

A reader with no Notion account cannot finish the quickstart, and the sandbox cannot verify
(§1). There are two options:

- **(a) Bring your own Notion** (proposed for the debut). This needs no new code. The page says
  so first.
- **(b) A demo source run by Levyrail.** A small "demo notes" service that the agent writes to with
  a demo token, and that Levyrail reads like any provider (C1: an adapter `demo.create_note` and its read).
  - Its receipts say `demo` on the page and the receipt, are never public, and never count on the
    quota.
  - This adds a provider and an adapter, so it needs its own short ADR if chosen.

## 5. Hard rules

- **Rule 2:** every example takes the key from the environment, never from code or the model. No
  example names an org or account id from model output.
- **Rule 5:** the demo's fault never resends. The end-to-end test counts the tool's calls.
- **Rule 6:** the demo shows `VERIFIED` only from Levyrail's own read.
- **Rule 10:** the injected fault is stated on screen and in the README. The quickstart's timing is
  stated as measured, with sign-up timed separately. No claim of "works with every agent".
- **Secrets:** no key in the repository. The recording reads it from the environment, and the demo
  org holds the Notion connection.

## 6. Needs maintainer decision

1. **The demo source:** bring your own Notion for the debut (proposed), or a Levyrail-run demo
   source (§4 b) with its own ADR.
2. **The demo's agent:** the Claude Agent SDK package (proposed, its stop hook continues the run), or
   another framework.
3. **The demo org and its Notion workspace** for the recording: a maintainer step (connect, make the
   key, keep both out of the repository).
4. **Publishing** `@levyrail/mcp-server` and the n8n node before the debut: a maintainer step, which
   the MCP and n8n paths need.

## 7. Plan (after ADR-032's route is live)

1. **C3:** `examples/quickstart/` (TS and Python) with CI against the mock; the n8n workflow JSON.
2. **C3:** `examples/demo-said-done/` with the three fault modes.
3. **C4:** the end-to-end test of §2.3, then the recording script.
4. **C6:** the quickstart page, which includes the example files.
5. **Maintainer:** the demo org, its Notion connection and key; npm publishing.
