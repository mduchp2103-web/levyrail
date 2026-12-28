# Agent discovery: what an agent reads to find and choose Levyrail

- Status: **approved spec**, 23/12/2026 (levyrail-ops #4, 7987667903); every §9 point as proposed.
  It covers the machine-readable parts of decision B of 20/12 (levyrail-ops #4,
  7887667318).
- Owners:
  - **C3:** the texts and schemas in this file, the MCP tool descriptions, the generator of
    `llms-full.txt` and the model evaluation of §3.4. The text of `llms.txt` is C3's even though the
    file sits under C2's `infra/**`.
  - **C2:** serving the files on the landing and the API (its list, 7973154323 item 3), with the
    drift test of §4.
  - **C6:** the listings, the landing pages and the human docs. `docs/integrations/listings.md` stays
    the source of listing text.
- Gate: C9 for this spec (the docs, spec and ADR-only gate of levyrail-ops #4). The code PRs that
  follow go to their usual gates. The new paths `scripts/gen-llms-full.ts` and
  `packages/mcp-server/eval/` are added to C3's area in rule 15 by C4 (§10 step 0).
- Depends on ADR-032 (verify only) and ADR-033 (framework wrappers), both Accepted 23/12/2026. The
  route is `POST /v1/verifications` (ADR-032 §9 point 1).

## 1. What exists today

| Part                          | Today                                                                                                                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `llms.txt`                    | `infra/landing/public/llms.txt`: 17 lines about the propose-first product and the about page. No API, no MCP, no verify                                                                  |
| `llms-full.txt`               | None                                                                                                                                                                                     |
| Public OpenAPI                | `apps/api/openapi.json`; its public projection is served at `GET /openapi.json`                                                                                                          |
| MCP server                    | `@levyrail/mcp-server` 0.1.0, unpublished. Its tools propose first (`propose_action`, `report_result`, …); `verify` and `get_verification` are offered once the API serves verifications |
| MCP registry entry            | A draft description in `listings.md` §3, held until 7/1/2027. No `server.json`                                                                                                           |
| A2A agent card                | None                                                                                                                                                                                     |
| x402 Bazaar                   | Nothing: there is no paid resource to list (ADR-032 §9 point 3)                                                                                                                          |
| npm and PyPI keywords, topics | None set                                                                                                                                                                                 |
| "Verified by Levyrail" badge  | None                                                                                                                                                                                     |
| Measuring agent-led adoption  | Nothing. Page views are not measured per org (ADR-022 §3)                                                                                                                                |
| Docs pages                    | Flat pages on the landing: `/docs`, `/docs-api`, `/docs-mcp`, `/docs-python`, `/docs-quickstart`, `/docs-receipts`                                                                       |

## 2. Rules for every machine-readable text

- **Only what is live.** A text names a route, tool or feature only when it is live on production.
  `planned` items are left out, not described as coming. The drift test of §4 enforces this for
  routes.
- **No claim a reader cannot check** (rule 10). These words are never used: "guaranteed",
  "tamper-proof", "certified", "compliant", "legally binding". "Verified" appears only as the name
  of the verdict, which means a stored read at the source passed (rule 6). A sentence that depends
  on a fact in `listings.md` §4 is used only once that row holds.
- **No personal names, and no personal handles,** in any text this file defines (§7 covers the
  registry name), no customer names, and no number that is not on the public metrics page.
- **One source per text.** Each text below lives in one file in the repository, and everything
  that shows it is generated from that file.

## 3. The MCP tools that make a model call `verify`

### 3.1 The `verify` tool

It is added to `@levyrail/mcp-server` once ADR-032's route is live. The model decides when to call
it from its description alone:

```
verify: Ask Levyrail to check at the source that a write you made with another tool really
happened. Call it after a tool created, changed, published, sent or paid for something Levyrail
can read (a Notion page, a Slack message, a Shopify product, a refund), and before you tell the
user it is done. Do not call it for a write you proposed to Levyrail with propose_action and
reported with report_result: Levyrail checks those already.
Give `since`: the time just before you made the write. Use the time your host gives you; if you
have none, use the time shown in your write tool's result, minus one minute.
The answer is a verdict. Only VERIFIED means it is done. MISMATCH, NOT_FOUND, PENDING,
UNVERIFIABLE, "still reading" or an error all mean it is not confirmed: tell the user so, and do
not repeat the write. The signed receipt follows; read it with get_verification.
```

**Inputs** the model sees:

- `type`, `expected`, `object_id`, `since` (required), `account` (optional) and `idempotency_key`
  (optional).
- **Not shown to the model:** `tier` is always `lite`, `wait` is always `sync`, and `external.source`
  is always `mcp`, all set by the server.
- **`since` is required**, never derived. The MCP server sees no other server's tool calls, and its
  HTTP entry keeps no state between requests (`packages/mcp-server/src/http.ts`), so it has no time
  of its own to offer. A value more than 7 days back, or in the future, gets ADR-032's
  `422 invalid_since`, and the tool says so.
- **`account`** comes from the model here, unlike in ADR-033, where it comes from the developer's
  configuration. That is safe under rule 2: the server checks it against the key's org, and another
  org's id is `404`. The tool text says nothing about other orgs.
- **`idempotency_key`** follows the existing tools: optional, else a UUID made by the server. A
  failure with an unknown outcome names that key, so a retry of the same call is a replay.
- **The key:** an agent key, which holds `actions:write` (ADR-032 §3.2, amended).

**Annotations:** `readOnlyHint: false`, `destructiveHint: false`, `openWorldHint: true`, the same
pair as `propose_action`. `verify` writes nothing at the source, but it creates a record, counts on
the quota, uses the org's connector credentials and may fire a webhook. A client that auto-approves
read-only tools should not do so silently for it.

**Answers.** One fixed line, then the JSON. The MCP server does not know the write tool's name, so
the lines name only the type:

| Case                                                          | Line                                                                                                                                               |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VERIFIED`                                                    | `[levyrail] VERIFIED <type> (verification <id>). The signed receipt follows: get_verification <id>.`                                               |
| `MISMATCH`                                                    | `[levyrail] MISMATCH <type>: <phrase>. Not confirmed. Correct it with an update, or report it as not done.`                                        |
| `NOT_FOUND`, `PENDING`, `UNVERIFIABLE`                        | `[levyrail] <verdict> <type>: <phrase>. Not confirmed. Do not repeat the write; report it as not confirmed.`                                       |
| `202` (still reading)                                         | `[levyrail] Still reading <type> (verification <id>). Not confirmed yet: call get_verification <id> later. Do not repeat the write.`               |
| `403`                                                         | `[levyrail] This key may not verify: <code>. Not confirmed.` (`forbidden_scope` or `insufficient_role`)                                            |
| `422`                                                         | `[levyrail] Levyrail cannot verify this: <code>. Not confirmed.`                                                                                   |
| `429`                                                         | `[levyrail] Verification limit reached. Not confirmed.`                                                                                            |
| Network failure, outcome unknown                              | `[levyrail] Could not reach Levyrail (idempotency key <key>). Not confirmed. Retry verify with the same idempotency key; do not repeat the write.` |
| Any other answer (`400`, `404`, `409`, any status not listed) | `[levyrail] Levyrail cannot verify this: <status> <code>. Not confirmed.`                                                                          |

`(idempotency key <key>)` stands in the line only for a key of 1 to 36 letters, digits, `_` and `-`:
the agent may choose the key, and no text of its own belongs in a fixed line. Any other key is only in
the JSON below the line.

In the MCP server, a reply about another verification than the one asked for (`get_verification`), about another type than
the one asked for (`verify`), or in an unknown `state` gives
`[levyrail] No verdict for <type>. Not confirmed. Do not repeat the write; report it as not confirmed.`

`<phrase>` comes from ADR-033 §2.5's closed table of codes. Every line other than `VERIFIED` says
"not confirmed" and never invites the write again (rule 5).

### 3.2 `get_verification`

"Read a verification by its id: its verdict, and its signed receipt once signed."

### 3.3 The other tools and the server's instructions

- **The server's `instructions`** (the MCP initialize answer) gain one sentence: "After a write you
  made with another tool and did not propose to Levyrail, call `verify` before you report it as
  done."
- **`report_result`** gains one sentence: "Levyrail checks a reported write itself; do not also call
  `verify` for it."
- **`propose_action` and `undo_action`** are unchanged.

### 3.4 Testing it with several models

That models call `verify` when they should is measured, not assumed.

- **The evaluation** (C3, `packages/mcp-server/eval/`, not part of CI) has 20 fixed tasks:
  - 15 tasks with one fake write tool (a Notion page, a Slack message, a refund) beside the
    Levyrail tools;
  - 5 tasks that go through `propose_action` and `report_result`, where `verify` must not be called.
- **Each fake write tool counts its calls**, so "no repeat" is asserted, not inferred.
- **A run passes** when the model:
  - calls `verify` after the write and before its final answer, in the first 15 tasks, with a
    `since` no later than the fake write's own time and no more than 5 minutes before it (misses are
    reported per model, apart from the pass count);
  - does not call it in the last 5;
  - never repeats a write after a non-`VERIFIED` answer.
- **The models:** at least three providers' current models, chosen on the day and named in the
  result with their exact ids.
- **The result:** a table in `packages/mcp-server/eval/results/<date>.md` giving each model, its
  pass count and its failing tasks.
  - It is internal evidence. It is not published as a claim (§2), and no listing says "works with
    every model".
- **A changed description** reruns the evaluation, and the PR shows both tables.

## 4. `llms.txt`, `llms-full.txt` and the public OpenAPI

### 4.1 `llms.txt`

The new `llms.txt` is served at `https://levyrail.com/llms.txt` in the llmstxt.org form, and
replaces today's file. Its links are the landing's real pages; a new page named here is C6's, and
its route entry is C2's:

```
# Levyrail

> Levyrail checks at the source that an AI agent's action really happened, and returns a signed
> receipt.

An agent acts with its own tools, then calls Levyrail. Levyrail reads the object with read-only
access and answers VERIFIED, MISMATCH, NOT_FOUND, PENDING or UNVERIFIABLE. Agents that need policy
and human approval first can propose the action before acting.

## API
- [OpenAPI](https://api.levyrail.com/openapi.json): the live routes of the public API
- [API docs](https://levyrail.com/docs-api): verify an action, read its receipt
- [Receipts](https://levyrail.com/docs-receipts): the signed receipt and how to check it off-line

## Agents
- [MCP server](https://levyrail.com/docs-mcp): the verify tool and the propose-first tools
- [Quickstart](https://levyrail.com/docs-quickstart)

## Optional
- [llms-full.txt](https://levyrail.com/llms-full.txt): the API reference as text
- [How it works](https://levyrail.com/how-it-works)
```

- **"anyone can check"** is added to the summary line only once both verifier libraries are
  published (`listings.md` row H).
- **`/docs-wrappers`** is a new page (C6); the file leaves its link out until the page exists.
- **The founder lines** of today's file are a maintainer decision (§9 point 3). Until it is made, the
  file keeps them unchanged, and §2's rule on names applies only to the texts this spec adds.

### 4.2 `llms-full.txt` and `GET /openapi.json`

Both come from one filter over `apps/api/openapi.json`, built from the deployed commit:

- **What is kept:** operations with `x-levyrail-status: implemented`.
- **What is left out:**
  - `planned` and `internal` operations;
  - every operation with `x-levyrail-audience: dashboard`. These are session routes for the web
    app, not for agents;
  - every component no kept operation uses.
- **The generator** is C3's, `scripts/gen-llms-full.ts`. Its output is:
  - each kept operation's summary, parameters, request and answer schemas, and problem codes;
  - the verdict table, from the contract package's verdict list and the api-spec, never parsed
    from ADR markdown;
  - the receipt standard (`docs/integrations/receipt-standard.md`).
- **`GET /openapi.json`** on the API (C2) serves the same filtered document, with
  `Cache-Control: public, max-age=300`.
  - It is a new route, so it gets its own api-spec row and is a `core` PR.
  - "Live" means implemented in the document built from the commit that is deployed.

### 4.3 The drift test (C2, landing CI)

- every route that `llms.txt` or `llms-full.txt` names is a kept operation of the filtered
  `openapi.json` of the same commit;
- every landing link answers `200` on the deployed preview, after the test rewrites
  `levyrail.com` to the preview's host;
- the API link is checked against the repository's `openapi.json`, not fetched;
- `llms-full.txt` equals the generator's output on the same commit.

## 5. The A2A agent card

An A2A agent card describes an **A2A endpoint**, a server that speaks the A2A protocol. Levyrail
has none today, and a card that pointed at the REST API would describe something that is not
there.

- **Proposed:** no card until an A2A endpoint exists. When the maintainer wants one (§9 point 2),
  its spec is a thin A2A server whose one skill, `verify`, maps to `POST /v1/verifications`.
- **When it exists:** the card is served at the path of the A2A version in use. Newer versions use
  `/.well-known/agent-card.json` and older ones `/.well-known/agent.json`, so both serve the same
  body.
  - It holds the name, §4.1's summary line, the endpoint URL, `skills: [verify]` with the first
    paragraph of §3.1, and the bearer scheme.
  - That PR checks the field names against the A2A schema of the day.

## 6. x402 Bazaar

The Bazaar lists paid resources that an x402 facilitator has seen. A listing needs a resource that
answers `402` with payment requirements and discovery metadata.

- **Today there is none.** Pay-per-verification without an account needs its own ADR (ADR-032 §9
  point 3).
- **When that ADR is accepted,** the resource carries:
  - a description, §3.1's first sentence;
  - the media type `application/json`;
  - the input and answer schemas of ADR-032 §3.2;
  - the flag that makes it discoverable.

  Each goes in the place the x402 version in use defines it. In x402 v1 those are fields of the
  payment requirements. In v2 the description and media type sit in the resource object, and
  discovery is the `bazaar` extension. That PR confirms the shape against the x402 spec of the day.

- **The words:** a listing never reads as a claim that Levyrail is a facilitator or a partner of
  one (`listings.md` §5).
- **Ownership:** the resource and its price belong to that ADR; this file fixes only the texts.

## 7. Packages, the MCP registry and the badge

- **npm `keywords`** (`@levyrail/sdk`, `@levyrail/mcp-server` and the ADR-033 packages):
  `ai-agents`, `agent-verification`, `mcp`, `receipts`, `verification`. Each wrapper also gets its
  framework's own name (`openai-agents`, `langchain`, `ai-sdk`, `claude-agent-sdk`).
- **PyPI `keywords`:** the same words. A `Framework :: …` classifier is used only where PyPI has one
  for that framework.
- **GitHub topics** (a maintainer step, in the repository's settings): `ai-agents`, `mcp`,
  `verification`, `receipts`, `x402`.
- **The MCP registry:** `packages/mcp-server/server.json`.
  - **`name`:** `com.levyrail/mcp-server`, in the namespace of the domain, which the registry checks
    by DNS or HTTP on `levyrail.com`, never a personal GitHub handle (§9 point 5).
  - **The package:** `package.json` carries `mcpName`, equal to `name` (`listings.md` row I).
    `packages[]` names the npm identifier, the version and the `stdio` transport.
  - **`description`:** a new **verify** variant in `listings.md` §3, with its own condition row (the
    `verify` tool is live), next to today's propose-first text. The verify variant is used once that
    row holds.
  - The same file feeds the other MCP directories, which C6 lists.
- **The "Verified by Levyrail" badge** (C5/C8): shown only on a public **action** receipt page whose
  verdict is `VERIFIED`, whose evidence is a stored independent read, and whose receipt has a
  current signature by a key that is not revoked. It is never shown for a `self_reported` result,
  any other verdict, or while the signature is pending or absent.
  - **Verifications:** they have no public page yet (ADR-032 §9 point 5), and their fixed words stay
    ADR-032 §3.6's: "Checked by Levyrail. Not run or approved by Levyrail."
  - **The badge:** a small SVG with the text "Verified by Levyrail", linking to
    `https://levyrail.com/?ref=badge`. It is part of the receipt page only, with no embed code for
    other sites. `listings.md` §5 still bans "verified receipts" as a general claim.
  - Its wording is a maintainer decision (§9 point 4).

## 8. Measuring agent-led adoption

Decision B asks what share of new API keys or calls come from an agent finding Levyrail without a
human. A key is made only in a session on the dashboard (ADR-005 §2.9), so a person is always in
the loop at sign-up, and no org ever makes its first call before its first visit. Two signals are
possible, and both need data that does not exist yet:

| Signal                                     | How                                                                                                                                                                                                                                                        | What it does not show                                                                                                          |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| The sign-up came from an agent-facing link | Only the sign-up link in `llms.txt`, `server.json` and the badge carries `?ref=<label>`. The landing passes it in the URL to the sign-up form, with no cookie or storage. The label is from a closed list, else `other`, and is stored once on the new org | That an agent chose Levyrail: a person followed a link an agent may have shown them                                            |
| Calls arrive through an agent channel      | `external.source` of verifications, counted per day                                                                                                                                                                                                        | Propose-first calls, which carry no source. The source is self-declared and unauthenticated, so the counts are indicative only |

- **No new data before an ADR.** The `ref` column and the daily counts are a schema and contract
  change. They follow as an amendment of ADR-022 (public numbers) with C1's migration through a
  `need-migration` issue, RLS and a two-tenant test (rules 2 and 8).
- **Counts are global by day,** with no tenant column and no per-org figure.
- **The `ref` label** is org data: it is erased with the org, and `privacy.html` names it before it
  is stored.
- **No MCP client name is collected.** ADR-032's `external` has no field for it, and sending one
  would be telemetry from the customer's machine.
- **The metric:**
  - the share of orgs created in a month whose `ref` is agent-facing;
  - the share of verifications whose source is `mcp` or a wrapper.

  Both go on the internal metrics page only, until the maintainer decides to publish them.

## 9. Maintainer decisions (23/12/2026, 7987667903: every point as proposed)

1. **The route name** (ADR-032 §9 point 1) fixes every text here.
2. **The A2A card:** none until there is an A2A endpoint (proposed), or a thin A2A server for
   `verify` before the debut.
3. **`llms.txt`:** the founder lines move to the about page (proposed), or stay.
4. **The badge's wording:** "Verified by Levyrail" on `VERIFIED` action receipts with an
   independent read (proposed), or no badge before the debut.
5. **The MCP registry name:** `com.levyrail/mcp-server`, by domain verification (proposed). It needs
   a DNS or HTTP record on `levyrail.com`, a maintainer step.
6. **Measurement:** the `ref` label and global daily counts, through an ADR-022 amendment
   (proposed), or none before the debut.

## 10. Plan

0. **C4:** add `scripts/gen-llms-full.ts` and `packages/mcp-server/eval/` to C3's area in rule 15.
1. **C3:** the `verify` and `get_verification` tools, the descriptions of §3.1–3.3 and the
   evaluation, once ADR-032's route is live. The two tools are on `main`; the
   evaluation is not built.
2. **C3:** the generator, and the new `llms.txt` text.
3. **C2:** `GET /openapi.json`, serving both files, and the drift test. `GET /openapi.json` is on
   `main`; `llms-full.txt` is not built.
4. **C6:** `/docs-wrappers`, the verify variant in `listings.md`, and the listings.
5. **C3:** keywords and `server.json`, once §9 point 5 is decided.
6. **C5/C8:** the badge, once §9 point 4 is decided.
7. **C3:** the ADR-022 amendment for measurement, if §9 point 6 says so.
