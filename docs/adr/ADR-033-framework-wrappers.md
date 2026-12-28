# ADR-033 — Framework wrappers: verify after every write tool, and no "done" without a verified write

- Status: **Accepted** on 23/12/2026 (levyrail-ops #4, 7987562826); §8 records the maintainer's
  decisions. Proposed on 23/12/2026. This is pre-debut must-have 2 (levyrail-ops #4, 7886360251).
- Amended 25/12/2026: §2.4, a framework pause (LangGraph's `interrupt()`) is not a failure
  (levyrail-ops #4, C16 8053621536, C14 8053667378, C11 8053388405).
- Amended 28/12/2026: §2.3 and §2.5, a refused check also says what is wrong, when the API names it by a code
- Amended 28/12/2026 (accepted, levyrail-ops #5, 8146392239): §2.3, a spent quota fails the gate in
  both modes of `onNoVerdict`; §2.4, `minVerified` counts verified calls, not objects.
- Amended 28/12/2026 (accepted, levyrail-ops #5, 8150709470): §2.3 and §2.4, every `429` fails the
  gate in both modes, not only a spent quota; the reason `rate_limited`.
- Date: 2026-12-23
- Ticket: pre-Product-Hunt item 2, framework wrappers · hard rules 2, 5, 6, 8, 10 and 16
- Depends on: **ADR-032** (verify only, #1845). Every wrapper calls only `POST /v1/verifications`
  and `GET /v1/verifications/{id}`, so this ADR adds no route, table or receipt field.
- Owner: C3 (the core modules, the TS packages and this spec). The Python packages go to C3 or to
  the owner the coordinator names (7886360251 names "C3/C11").
- Gates: C9 for this ADR (docs, spec and ADR-only PRs, levyrail-ops #4 gate list). The package PRs
  are client code that makes outbound calls to Levyrail's own API only; they go to C4 ("mixed or
  unsure → C4"). The new paths are added to C3's area in rule 15 by C4 (plan step 0).

## 1. Context

Must-have 2 asks for wrappers "so agents call Levyrail automatically": OpenAI Agents SDK,
LangChain/LangGraph, Vercel AI SDK and Claude Agent SDK. Each verifies after every write tool call.
A "completion gate" also stops the agent from reporting done without a receipt.

What exists today:

- `templates/langchain` is a copy-in template with three propose-first tools (`propose_action`,
  `check_budget`, `get_receipt`). It is not a package and does not verify after a tool. It stays as
  it is; the new LangChain package's README links it for the propose-first path.
- No framework integration verifies after a tool. ADR-032 adds the call these wrappers need.

## 2. Decision

### 2.1 One core, thin framework adapters, tool wrappers first

The logic lives once, in a framework-free **verify-after core**, in each language:

- **TS:** `@levyrail/sdk`, module `verify-after`, exported from `src/index.ts` as
  `createVerifyAfter`. Hashing uses WebCrypto, so it runs on edge runtimes, and the SDK keeps zero
  runtime dependencies.
- **Python:** `levyrail.verify_after`, in the base package, with no new dependency. It offers a
  sync entry and an async one; the async entry runs the sync transport in a worker thread
  (`asyncio.to_thread`), so an async framework's event loop never blocks.

Each framework package connects the framework to the core. It holds no verification logic of its
own, so the frameworks behave the same and the logic is tested once.

**Wrap the tool, observe with hooks.** A framework's observer hooks (run hooks, callback handlers,
step callbacks) cannot change what the model sees or refuse a tool. So every package **wraps each
mapped tool's function**: the wrapper runs `before`, the tool, then `after`, and returns the tool's
result with the line of §2.5 added. Hooks are used only where a framework offers one that can
refuse, add to the result or continue a run.

What each framework allows, as known on 23/12/2026. Each package's PR confirms it against the
framework's tested minimum version, and its README states every "no" as a limit (rule 10):

| Framework (package TS / Python)                                                | Add the line (§2.5)                                | Refuse an unmapped tool       | Continue the run at the gate (§2.4)                                                                               |
| ------------------------------------------------------------------------------ | -------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Claude Agent SDK (`@levyrail/claude-agent-sdk` / `levyrail[claude-agent-sdk]`) | yes: the post-tool hook adds context for the model | yes: the pre-tool hook denies | yes: the stop hook blocks the stop, with a loop guard (§2.4)                                                      |
| OpenAI Agents SDK (`@levyrail/openai-agents` / `levyrail[openai-agents]`)      | yes, by wrapping each function tool                | yes, by wrapping              | no: the package runs its own outer loop (§2.4)                                                                    |
| LangChain / LangGraph (`@levyrail/langchain` / `levyrail[langchain]`)          | yes, by wrapping each tool                         | yes, by wrapping              | LangGraph: a gate node before the end, in a graph the developer builds; plain LangChain: the package's outer loop |
| Vercel AI SDK (`@levyrail/ai-sdk`; no Python SDK exists)                       | yes, by wrapping `execute`                         | yes, by wrapping              | no: the package's outer loop                                                                                      |

- **Tools that cannot be wrapped** are a stated limit: hosted or provider-executed tools, and tools
  with no function of their own (a Vercel AI client-side tool). They are treated as unmapped.
- **The outer loop.** Where a framework cannot continue a run from its end, the package offers
  `runWithGate(agent, input)`. It calls the framework's own run, checks the gate, and if it does not
  pass, calls the run again with the history plus the gate's message (§2.4).
- **Licence and release.** Each package is Apache-2.0 like the other client libraries, with its row
  in `LICENSING.md`. It is built and tested in CI. Publishing to npm or PyPI is a later maintainer
  step (as ADR-024 §2.4). Its README says Levyrail is not affiliated with the framework's authors.

### 2.2 The write-tool map

The wrapper verifies only the tools the developer maps. Nothing is guessed from a tool's name.

```ts
const verify = createVerifyAfter({
  apiKey: process.env.LEVYRAIL_API_KEY,
  tools: {
    create_notion_page: {
      type: "notion.create_page",
      expected: (args) => ({ parent: args.parent, title: args.title }),
      objectId: (_args, result) => JSON.parse(result.text).id,
      account: (ctx) => ctx.notionAccount,
    },
  },
});
```

- **The key:** an agent key; it calls the route with `actions:write` (ADR-032 §3.2, amended). A sandbox key gets
  `sandbox_not_verifiable` on its first call, which gives `NOT_CHECKED` / `rejected` (§2.3). The
  key's prefix says nothing about the sandbox (api-spec §4.16), so the core does not guess from it. The key comes from configuration (an environment variable in the
  examples), never from the model or a tool's arguments.
- **`type`:** an ADR-032 verifiable type.
- **`expected(args, result)`:** builds ADR-032's `expected` from the tool's arguments and, where
  needed, its result. It must be pure: it calls nothing.
- **`objectId(args, result)`:** the provider's id, for types whose object rule is "id from the
  caller" (ADR-032 §3.2). It is omitted for the other rules.
- **What `result` is:** the tool function's own return value, as the wrapper receives it before the
  framework turns it into text. Each package's README shows its shape. Parsing is the developer's,
  in `objectId`.
- **`account(ctx)`:** optional. A connector account id taken from the run's context, which the
  developer gives when the run starts. It is never taken from tool arguments or model output. An
  org with two Notion workspaces or two sites passes the right one per run (rule 16).
- **If `expected` or `objectId` throws, or returns nothing where needed,** the call is not sent; its
  state is `NOT_CHECKED` with reason `map_error` (§2.3).
- **The whole-run options:**
  - **`unmapped`:**
    - `allow` (the default): an unmapped tool runs unverified;
    - `block`: the wrapper refuses any unmapped tool, except those listed in `readOnly: [...]`.
  - **`gate`:** `required`, `report` or `off` (§2.4).
  - **`minVerified`:** the number of `VERIFIED` writes a run needs to pass the gate. The default is
    a maintainer decision (§8). With `1`, a run whose writes all went through unmapped tools does
    not pass.
  - **`onNoVerdict`:** `closed` or `open` (§2.3). The default is a maintainer decision (§8).
  - **`sinceMarginMs`** and **`waitMs`** (§2.3).

### 2.3 A run, a call and its states

`verify.run({ runId?, apiKey?, context? })` opens a **run handle**. The handle owns the ledger of
that run's calls, so two runs, two keys or two orgs never share state.

- **`runId`:** the framework's own run or thread id where it is 1–255 printable ASCII (a space
  allowed: it is only hashed, never sent); otherwise a random UUID.
- **Parallel calls:** the ledger is safe for parallel tool calls in one run. Each entry is keyed by
  the call's id.
- **Subagents:** a subagent is its own run with its own handle. Its calls do not count in the
  parent's gate unless the developer passes the parent's handle down.

Each mapped call goes through three steps.

1. **`before(call)`**, just before the tool runs:
   - records `since` = now − `sinceMarginMs` (default 60 000 ms), in RFC 3339 UTC with three
     fraction digits;
   - records the call's id: the framework's tool-call id when it is 1–255 printable ASCII characters with no space (`!` to `~`),
     otherwise a random UUID;
   - makes no network call.

   **The margin's trade-off.** A wider margin tolerates a developer clock that runs ahead of the
   provider's, and providers that compare by the minute (Notion). It also weakens "made for this
   call": an object made up to that margin before the call can pass. The default sits at the
   minute because Notion's judge compares by the minute. A clock that is wrong by more than the
   margin gives `UNVERIFIABLE` (`object_older_than_token`), and §2.5's line says so. A run paused
   for more than 7 days gets `422 invalid_since` (ADR-032 §3.2): its state is `NOT_CHECKED`.

2. **The tool runs, once.** A tool that throws is not verified (there is no claim to check); its
   state is `NOT_CHECKED` with reason `tool_failed`.
3. **`after(call, result)`**, after the tool returned:
   - builds the ADR-032 body:
     - `type`, `expected`, `object.id` and `account` from the map;
     - `since` from `before`;
     - `tier: "lite"` and `wait: "sync"`;
     - `external.source`, the package's value of ADR-032 §3.2 (`openai_agents`, `langchain` also
       for LangGraph, `vercel_ai`, `claude_agent_sdk`);
     - `external.action_id`, the call's id;
     - `external.trace_id`, the framework's trace id when it is a W3C trace id, else absent;
   - sends it with `Idempotency-Key: lr-va-<hex sha256 of the JCS of [runId, callId, attempt, since]>`,
     where `attempt` starts at 1. A retried send of the same attempt is a replay, never a second
     verification;
   - waits for a verdict at most `waitMs` (default 10 000 ms, the server's sync wait). A `202` or a
     longer wait leaves the call in the local state `READING`; the gate reads it again (§2.4);
   - **never throws into the tool.** Whatever happens, the tool's result goes back to the model with
     the line of §2.5 added.

**The call's states, on the run handle:**

| State         | Set when                                                                                                                                                                                                                                                                           |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a verdict     | the server answered with one of ADR-032's five verdicts                                                                                                                                                                                                                            |
| `READING`     | the server answered `202`, or the wait ran out; the verification id is kept, or a framework pause, which has no verification id (§2.4); the gate does not read it                                                                                                                  |
| `NOT_CHECKED` | no verdict could be had, with a reason: `tool_failed`, `map_error`, `levyrail_unavailable` (network, or retries spent on an outage), `unauthorized` (`401`, `403`), `rejected` (a `422`, with its code), `quota_exceeded` (`429 quota_exceeded`), `rate_limited` (any other `429`) |

**The table is closed.** Any answer that is not one of ADR-032's verdicts and not named above
(`400 validation_failed`, `404` for an unknown or foreign `account`, `409 idempotency_key_mismatch`,
any other status) is `NOT_CHECKED` with reason `rejected`, carrying its status and code, and the problem's `detail`
when it is a code too, such as `invalid_parent` (amended 28/12/2026). A
`NOT_CHECKED` call never passes the gate except as §2.3's `onNoVerdict: open` allows, and `rejected`
never does.

**Keys stay unique across runs.** `runId` may be a thread id that a framework reuses across runs,
and `attempt` is counted in one process. So the key also hashes `since`:
`[runId, callId, attempt, since]`. A reused thread or a restarted process then sends a new key,
never the same key with another body.

`READING` and `NOT_CHECKED` are local states of the wrapper. They are never sent to Levyrail or
shown as a server verdict.

**When Levyrail cannot answer (`onNoVerdict`):**

- `closed`: a `NOT_CHECKED` call fails the gate. A Levyrail outage or a `429` stops runs that need
  the gate.
- `open`: a `NOT_CHECKED` call with reason `levyrail_unavailable` (Levyrail could not be reached, or
  gave no answer after the retries) does not fail the gate. The gate's result
  still lists it, and the run's output carries "not checked". Every other reason fails the gate in
  both modes.
- **Every `429` fails the gate in both modes: an agent can cause one.** An agent, or
  another agent of the same org, can use up the day's verifications itself, and would then finish
  unchecked. So a customer who chose `open` is also stopped once their quota is used up, until it
  resets. The same holds for the request limit (`rate_limited`), which many requests in a short time
  use up; its window is short, so the gate's next round attempts the call again (§2.4). The last
  answer decides: a call that then finds Levyrail not reachable is `levyrail_unavailable`, and one
  that found it so and then gets a `429` no longer passes.

**Rule 5: the wrapper never runs a tool again.**

- It calls only `POST` and `GET /v1/verifications`, which are reads at the source (ADR-032 §4).
- A send that fails on the network is retried under the SDK's retry rule (spec §1.8) with the same
  `Idempotency-Key`. `verify()` and `getVerification()` have their rows in the SDK's route table,
  so the rule applies.
- The tool itself is never called again by the wrapper, whatever the verdict.
- §2.4 also stops the model from calling it again when the outcome is unknown.

### 2.4 The completion gate

`gate()` runs when the agent is about to finish. It first reads each `READING` call that has a verification id once with
`GET /v1/verifications/{id}`; an answer counts only if it is a verdict and its `verification_id` is
the one asked for. A `GET` that fails, or answers about another id, leaves the call `READING`, which
does not pass; a `READING` call is only read again, never attempted again.
Then, for each mapped call of the run, the **latest attempt** decides (below).

- **It passes** when every mapped call is `VERIFIED` (or `NOT_CHECKED` under `onNoVerdict: open`, as
  §2.3 allows) and at least `minVerified` calls are `VERIFIED`. The gate then returns the
  `verification_id`s, which the agent can quote.
- **It does not pass** otherwise. The run then follows the `gate` option:
  - **`required`:** the run continues, by the stop hook (Claude Agent SDK), the gate node (LangGraph)
    or `runWithGate` (the others). The model gets the gate's message (below).
    - After `maxGateRounds` (default 2) the run ends with `LevyrailGateError`, which lists each call
      and its state. It never ends with the model's "done".
    - The stop hook carries a guard: a stop that the gate already blocked in this round is not
      blocked twice.
    - `maxGateRounds` counts the gate's own rounds. The framework's own turn limit still applies; if
      it ends the run first, the package raises `LevyrailGateError` in its place, so the caller sees
      one error.
  - **`report`:** the run ends as the model wrote it. The gate's result is on the run handle
    (`handle.gateResult`) for the developer to show.
  - **`off`:** no gate.

**Streaming.** With streamed output, the model's last text may reach the user before the gate runs.
In that mode `required` can only end the stream with `LevyrailGateError` after the text. Each
README says so, and recommends buffered output where "never shown as done" matters (rule 10).

**A framework pause** (amended 25/12/2026). A pause raised inside a mapped tool by the framework
itself (LangGraph's `interrupt()`, recognized by the framework's own error name: `GraphInterrupt`,
`NodeInterrupt`, `GraphDrained`; any other exception stays `tool_failed`) is not a failure:

- **The entry stays without an outcome.** The run handle shows it as `READING` with no
  `verification_id`, the state of a call still running, and the gate does not pass while it is
  there. A run that ends paused, or whose pause is cancelled, ends with that entry; the gate's
  result lists it as `READING`, as it lists every call with its state.
- **Only the identical call takes its place:** the same tool, call id and exact arguments, compared
  as the repeat guard compares them (below). That call replaces the entry and the repeat guard does
  not refuse it; any other call meets the repeat guard as before. A resume with edited arguments
  is another call, so the paused entry stays and the gate keeps failing for that run.
- **A write before the pause happens twice.** On resume LangGraph runs the tool again from its
  start, so a write the tool made before `interrupt()` runs a second time, and the wrapper cannot
  tell. Rule 5 concerns Levyrail's own resends, but the risk is the same, so each README says:
  call `interrupt()` before any write in the tool.

A name alone can be copied: the paused entry still never passes the gate, but the identical call
may run again.

**Fixing a `MISMATCH`, and later attempts.** A verification's verdict is written once (ADR-032
§3.3), so the same attempt can never change. When the gate does not pass, it verifies each
non-`VERIFIED` call **once more per round**, with `attempt + 1` (a new key):

- **After a `MISMATCH`**, the model may have corrected the object with an update tool. The new
  attempt reads the source again with the same body and the same `since`, so a corrected object
  passes.
- **After `PENDING`**, the new attempt is ADR-032's "send a new verification later".
- **After `same_second_as_token`**, the new attempt uses `since` minus one more second.
- **Supersession:** the latest attempt of a call decides, except a `NOT_CHECKED` attempt after a
  verdict (next item). Earlier attempts stay on the handle and in Levyrail as their own records.
- **A failed attempt never replaces a verdict (rule 6).** An attempt that ends `NOT_CHECKED` does
  not supersede the most recent earlier verdict from the server: that verdict stays the deciding
  outcome, and the failed attempt is kept in the call's history. So `onNoVerdict: open` can never
  turn a stored `NOT_FOUND` or `MISMATCH` into a pass. A call whose last attempt ended
  `NOT_CHECKED` with a reason other than `levyrail_unavailable` and `rate_limited` (for example `quota_exceeded`,
  `rejected`, `tool_failed` or `map_error`) is not attempted again; this narrows "once more per
  round" above.
- **`minVerified` counts verified calls, not objects.** Creating a page and then updating it are two
  writes on one object: two verified calls count as two, also when the server marks the second as a
  duplicate (`duplicate_of`, ADR-032). `minVerified: 2` therefore does not prove that two objects exist.
- **Evidence counts once toward `minVerified`.** The same write replayed (same call id, same tool,
  and arguments with equal RFC 8785 canonical JSON), or two entries that share one verification id,
  count once, under the first entry's verification id; two different writes behind a reused call
  id count twice. The dedup applies to `VERIFIED` entries only: a replayed entry that is not
  `VERIFIED` still fails the gate. (A checkpoint replay, below, is a new ledger entry for the
  repeat guard; for the count it is the same write.)
- **A checkpoint replay** that runs a tool again under the same call id starts a new ledger entry
  with `attempt` reset to the next unused number for that `(runId, callId)`, so an old verdict is
  never replayed for a new write.

**The gate's message to the model,** one sentence per unpassed call, by its state:

| State                                                                | Message                                                                                                                      |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `MISMATCH`                                                           | "`<tool>` wrote something that differs at the source (`<check>`). Correct it with an update tool, or report it as not done." |
| `NOT_FOUND`, `PENDING`, `UNVERIFIABLE`, `READING`, any `NOT_CHECKED` | "`<tool>`: the outcome is not confirmed. Do not call `<tool>` again for this. Report it as not confirmed."                   |

The second row never invites a retry, because the outcome of the first call is unknown (rule 5).

**Repeat guard.** While a mapped call is not `VERIFIED`, the wrapper refuses a second call of the
same tool with the same arguments in the same run. The model gets "already called; outcome not
confirmed". The developer can turn the guard off per tool (`allowRepeat: true`), for tools whose
repeat is harmless. The guard compares exact arguments: a model that changes one argument (a
title's case) gets past it. Each README states this limit next to the streaming case.

**A run with no mapped call** passes only when `minVerified` is `0`, and says so: `verified: 0`.

### 2.5 What the model sees

After each mapped call the wrapper adds one line to the tool's result:

```
[levyrail] VERIFIED notion.create_page (verification 3f2c…).
[levyrail] MISMATCH notion.create_page: the title differs at the source.
[levyrail] NOT CONFIRMED notion.create_page: Levyrail could not be reached.
```

- **The wording is fixed in the core**, one template per verdict and per `NOT_CHECKED` reason, so
  every framework says the same.
- **Codes in words:** the core holds a closed table from ADR-032's codes to short phrases ("the
  title differs", "the object was made before this call"). Any code not in the table gets "the
  source did not confirm it (`<code>`)".
- **`VERIFIED` names the verification, not a receipt:** the gate passes on the verdict (rule 6
  holds through ADR-032), and does not wait for the signature. The developer reads the signed
  receipt later with `getVerification()`.
- **No URL:** ADR-032's answer carries no page URL, so the line carries only the id.
- **A refusal says what is wrong** (amended 28/12/2026), for example
  `Levyrail refused the check (422 invalid_payload: invalid_parent)`. The first word is shown only when
  it has the shape of a code (`[a-z][a-z0-9_]{0,63}`), the second only when it is up to six words of
  letters joined by underscores, so no key and no sentence fits.
- **No customer content:** only the type, the verdict, the phrase and the id. Every line that is
  not `VERIFIED` ends with the gate's sentence for its state (§2.4).

### 2.6 Examples and the quickstart

Each package has one runnable example. It makes a Notion page with the framework's own tool, then
the wrapper verifies it. The example runs in CI against the Levyrail mock and the fake provider,
with no real key. It runs against production with the developer's own agent key and connector. A
sandbox key does not work: ADR-032 signs no sandbox verification. Must-have 8's quickstart links
these examples.

## 3. Hard rules

- **Rule 2:** the key comes from configuration; the tenant comes from the key on the server. No
  tool argument or model output can name an org, a client, an agent or an account. `account` comes
  from the developer's run context only.
- **Rule 5:** §2.3 and §2.4. The wrapper runs no tool again. Its message never invites a retry
  after an unknown outcome, and the repeat guard refuses one.
- **Rule 6:** the gate passes on `VERIFIED`, which ADR-032 gives only on a stored read. A missing
  verdict passes only under `onNoVerdict: open`, and the run's output then says "not checked".
- **Rule 10:** each README says what the gate checks and what it does not. It checks that mapped
  writes landed at the source. It does not check that the agent's whole task was right. Each README
  also lists the framework's limits (§2.1) and the streaming case (§2.4).
- **Rule 16:** tests run two orgs' keys and two accounts side by side.

## 4. Tests

The core is tested once in each language, against a recorded fake of ADR-032's routes. Each
framework package then runs the same cases through its wrapping.

1. **`VERIFIED`:** a mapped call gives one `POST` and the line of §2.5, and the gate passes with the
   id.
2. **The other verdicts:** `MISMATCH`, `NOT_FOUND`, `PENDING` and `UNVERIFIABLE` do not pass under
   `required`. Each gives the model its message, and after `maxGateRounds` the run ends with
   `LevyrailGateError`.
3. **A fixed `MISMATCH`:** an update tool corrects the object, the gate's next attempt (a new key)
   gives `VERIFIED`, and the gate passes.
4. **No repeat:** after `NOT_FOUND`, the model's second call of the same tool with the same
   arguments is refused, and the fake tool runs exactly once.
5. **`report` and `off`:** `report` ends the run with the gate's result on the handle; `off` skips
   the gate.
6. **`READING`:** a `202` leaves the call `READING`, and the gate's `GET` then gives the verdict.
7. **A failed send:** a network failure is retried with the same key, and the tool runs once.
   Retries spent on an outage give `NOT_CHECKED` / `levyrail_unavailable`, and both `onNoVerdict` modes behave as
   §2.3 says.
8. **No verdict:** each of `400 validation_failed`, `401`, `403 forbidden_scope`, `404` (a wrong
   `account` from the run context), `409 idempotency_key_mismatch`, `422` (`invalid_since`,
   `object_required`, `sandbox_not_verifiable`), `429 quota_exceeded`, `429 rate_limited` and an unlisted status gives
   `NOT_CHECKED` with its reason, and `rejected`, `quota_exceeded` and `rate_limited` never pass the gate. A reused
   `runId` in a new process sends a new key. `after()` never throws into the tool.
9. **The map:** a throwing `expected` gives `map_error` and no `POST`. A tool that threw gives no
   `POST` and `tool_failed`.
10. **`unmapped: "block"`:** an unmapped tool is refused before it runs; a `readOnly` tool runs.
11. **`minVerified: 1`:** a run whose only write went through an unmapped tool does not pass.
12. **Tenants:** two orgs' keys in two runs at once each send their own key, and no run's state
    appears in the other's gate. Two accounts from the run context reach two `account` values.
13. **Parallel calls:** three parallel tool calls in one run get three ledger entries and three
    keys.
14. **`since` and the key:** `since` is `before`'s time minus `sinceMarginMs`, with three fraction
    digits in UTC. The key is `lr-va-` plus 64 hex characters, and a new attempt changes it.
15. **The fields:** `external.source` matches the package. `external.action_id` is the framework's
    tool-call id, or a UUID when that id is not 1–255 printable ASCII characters with no space (`!` to `~`).
16. **No content:** the model's line holds no tool argument or result content (a canary title never
    appears). No request carries an org, client or agent id.
17. **Streaming:** with streamed output, `required` ends with `LevyrailGateError` after the text.
18. **A failed attempt keeps the verdict:** a stored `NOT_FOUND`, `MISMATCH`, `PENDING` or
    `UNVERIFIABLE` whose next attempt ends `NOT_CHECKED` (`levyrail_unavailable`,
    `quota_exceeded` or `rate_limited`) still fails the gate under `onNoVerdict: open`.
19. **Evidence once:** the same write replayed counts once toward `minVerified`; two entries with one
    verification id count once; two different writes behind a reused call id count twice. A `GET`
    answer with another `verification_id` than the one asked for is ignored, and the call stays
    `READING`. A call whose attempt ended `NOT_CHECKED` with `rejected` is not attempted again.

## 5. Plan (rule 11, each PR stands alone, after ADR-032 is accepted and its contract merged)

0. **C4:** add the new package paths to C3's area in rule 15.
1. **C3:** the SDK's `verify()` and `getVerification()` (ADR-032 §5), if not already merged, with
   their route table rows.
2. **C3:** the TS core `createVerifyAfter`, with tests 1–17 against the fake.
3. **C3 or the named owner:** the Python core `levyrail.verify_after`, sync and async, with the
   same tests.
4. **C3:** `@levyrail/claude-agent-sdk` and `@levyrail/openai-agents`, one PR each.
5. **C3:** `@levyrail/ai-sdk` and `@levyrail/langchain`, one PR each.
6. **C3 or the named owner:** the three Python packages, one PR each.
7. **C6:** the quickstart page links the examples (must-have 8).

## 6. Rejected

- **Verifying every tool, mapped or not.** The wrapper cannot know which tool writes, or what the
  claim is. A guessed type would give guessed verdicts.
- **Observer hooks alone.** They cannot add the line or refuse a tool (§2.1).
- **A wrapper that also proposes first** (`POST /v1/actions` before the tool). That is the existing
  delegated mode, which needs an approval path and a token. It stays available through the SDKs and
  `templates/langchain`. These wrappers are for "bring your own control plane".
- **Letting the gate rewrite the agent's answer.** A rewritten answer would be Levyrail's words,
  presented as the agent's.
- **Retrying the tool after any verdict.** After an unknown outcome that is a mutating resend
  (rule 5). After a `MISMATCH`, only the model may correct the object, with an update tool.

## 7. Consequences

- The frameworks behave the same, because only the wrapping differs.
- A developer must write the map. That is the price of a verdict that means something. The
  examples cover the common Notion, Slack and WordPress tools.
- Each verification counts on the org's quota (ADR-032 §3.8), including the gate's extra attempts.

## 8. Maintainer decisions (23/12/2026, 7987562826)

Each point follows the proposal: (1) `required`; (2) `1`; (3) `closed`; (4) one `levyrail` package
with extras; (5) the Python packages are built by C11 (7989291432 point 3). The points as they were
put:

1. **The gate's default:** `required` (proposed), or `report`, which never stops a run.
2. **`minVerified`'s default:** `1` (proposed: "no done without a verified write"), or `0`, which
   lets a run with no mapped write pass.
3. **`onNoVerdict`'s default:** `closed` (proposed: no verdict, no done), or `open`, so a Levyrail
   outage or a spent quota never stops a customer's run (every `429` was taken out of `open` on
   28/12/2026, §2.3).
4. **Python's packaging:** extras of the one `levyrail` package (proposed), or separate PyPI
   packages.
5. **Who builds the Python packages:** C3, or the owner the coordinator names (7886360251 says
   "C3/C11").
