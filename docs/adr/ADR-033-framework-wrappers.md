# ADR-033 — Framework wrappers: verify after every write tool, and no "done" without a receipt

- Status: **Proposed** on 23/12/2026; needs maintainer approval. §8 lists the points that need a
  maintainer decision. This is pre-debut must-have 2 (levyrail-ops #4, 7886360251).
- Date: 2026-12-23
- Ticket: pre-Product-Hunt item 2, framework wrappers · hard rules 2, 5, 6, 8, 10 and 16
- Depends on: **ADR-032** (verify only, #1845). Every wrapper calls `POST /v1/verifications` and
  nothing else, so this ADR adds no route, table or receipt field.
- Owner: C3 (the core module, the TS packages and the spec). The Python packages go to C3 or to the
  owner the coordinator names (7886360251 names "C3/C11"). The gate is C9 for this ADR and for each
  package PR, which is client code with no server change.

## 1. Context

Must-have 2 asks for wrappers "so agents call Levyrail automatically": OpenAI Agents SDK,
LangChain/LangGraph, Vercel AI SDK and Claude Agent SDK. Each verifies after every write tool call.
A "completion gate" also stops the agent from reporting done without a receipt.

Today an agent reaches Levyrail only by proposing first (MCP `propose_action`, the SDKs, n8n). No
framework integration exists. ADR-032 adds the one call these wrappers need.

## 2. Decision

### 2.1 One core, thin framework adapters

The logic lives once, in a framework-free **verify-after core**, in each language:

- TS: `@levyrail/sdk`, module `verify-after`, exported as `createVerifyAfter`;
- Python: `levyrail.verify_after`, in the base package (no new dependency).

Each framework package only connects the framework's own hooks to the core's three calls (§2.3).
It holds no verification logic of its own, so the four frameworks behave the same and are tested
once.

| Package (TS)                   | Package (Python)                                           | Framework hook it uses                                                                                       |
| ------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `@levyrail/openai-agents`      | `levyrail[openai-agents]` → `levyrail.openai_agents`       | the run hooks around each tool call, and an output guardrail for the gate                                    |
| `@levyrail/langchain`          | `levyrail[langchain]` → `levyrail.langchain`               | a callback handler on tool start and tool end; for LangGraph, a node placed before the end node for the gate |
| `@levyrail/ai-sdk` (Vercel AI) | none (the Vercel AI SDK is TS only)                        | a wrapper around each tool's `execute`, and a check on the final step for the gate                           |
| `@levyrail/claude-agent-sdk`   | `levyrail[claude-agent-sdk]` → `levyrail.claude_agent_sdk` | the SDK's hooks before and after a tool use, and its stop hook for the gate                                  |

- **Exact hook names.** Each package's PR names the exact hook it uses, with the framework's tested
  minimum version as a peer dependency (TS) or extra (Python). This ADR fixes the behaviour, not a
  framework's API, which changes faster than an ADR.
- **Licence and release.** Each package is Apache-2.0 like the other client libraries, with its row
  in `LICENSING.md`. It is built and tested in CI. Publishing to npm or PyPI is a later maintainer
  step (as ADR-024 §2.4). Its README says Levyrail is not affiliated with the framework's authors
  (rule 10).

### 2.2 The write-tool map

The wrapper verifies only the tools the developer maps. Nothing is guessed from a tool's name.

```ts
const verify = createVerifyAfter({
  apiKey: process.env.LEVYRAIL_API_KEY,
  tools: {
    create_notion_page: {
      type: "notion.create_page",
      expected: (args) => ({ parent: args.parent, title: args.title }),
      objectId: (_args, result) => result.id,
    },
  },
  unmapped: "allow",
  gate: "required",
});
```

- **`type`**: an ADR-032 verifiable type.
- **`expected(args, result)`**: builds ADR-032's `expected` from the tool's arguments and, where
  needed, its result. It must be a pure function: it calls nothing.
- **`objectId(args, result)`**: the provider's id, for types whose object rule is "id from the
  caller" (ADR-032 §3.2). It is omitted for the other rules.
- **`account`**: optional, a connector account id. It is never a credential.
- **`unmapped`**: what happens to a tool that is not in the map:
  - `allow` (the default): the tool runs unverified, and the gate (§2.4) does not count it;
  - `block`: the wrapper refuses to run a tool that is not in the map;
  - an explicit list of read-only tool names lets those run under `block`.
- **The key** comes from the developer's configuration (an environment variable in the examples),
  never from the model or a tool's arguments. The tenant comes from the key on the server
  (rule 2), so the wrapper sends no org, client or agent id.

### 2.3 The three calls of the core

1. **`before(call)`**, just before a mapped tool runs:
   - records `since` as the current time minus 2 seconds (so a provider that rounds down to the
     second still passes), with millisecond precision, UTC;
   - records the call's id: the framework's tool-call id where it has one, otherwise a random
     UUID.
   - It makes no network call.
2. **`after(call, result)`**, after the tool returned:
   - builds the ADR-032 body:
     - `type`, `expected`, `object.id` and `account` from the map;
     - `since` from `before`;
     - `tier: "lite"` and `wait: "sync"`;
     - `external.source`, the framework's value of ADR-032 §3.2 (`openai_agents`, `langchain`,
       `vercel_ai`, `claude_agent_sdk`);
     - `external.action_id`, the call's id;
     - `external.trace_id`, the framework's trace id when it exposes a W3C trace id, else absent;
   - sends it with `Idempotency-Key: lr-va-<sha256(run id ‖ call id)>`, so a retried verify of the
     same call is a replay, never a second verification;
   - returns the verdict, and appends it to the tool's result as the model sees it (§2.5).
   - A tool that threw is not verified: there is no claim to check. The gate counts it as not
     verified.
3. **`gate()`**, when the agent is about to finish (§2.4).

**Rule 5: the wrapper never runs a tool again.**

- It calls only `POST` and `GET /v1/verifications`, which are reads at the source (ADR-032 §4).
- A verify call that fails on the network is retried under the SDK's retry rule (spec §1.8) with
  the same `Idempotency-Key`.
- A `202` is followed by `GET /v1/verifications/{id}` until `done`, for at most 60 seconds. After
  that the verdict counts as `UNVERIFIABLE` for this run (it is not written anywhere as such).
- The tool itself is never called again, whatever the verdict.

### 2.4 The completion gate

At the end of a run, `gate()` checks every mapped tool call of that run:

- **It passes** when each one has the verdict `VERIFIED`. The gate then gives the agent the list of
  `verification_id`s, which the agent can quote in its answer.
- **It does not pass** when any call has another verdict, or has none. What follows depends on
  `gate`:
  - `required` (the default): the framework is told to continue the run, not end it. The model gets
    a message naming each unverified call and its verdict, and the instruction "do not report this
    as done; fix it or say it is not done". If the run reaches its limit (`maxGateRounds`, default
    2), it ends with an error `LevyrailGateError` that lists the same calls. It never ends with the
    model's "done".
  - `report`: the run ends as the model wrote it, and the gate's result is returned next to the
    output for the developer to show.
  - `off`: no gate.
- **Where a framework cannot continue a run** from its end hook, `required` raises
  `LevyrailGateError` at once. Each package's PR says which case applies.
- **What the gate never does:** it never changes the agent's text. It only stops or annotates.
- **A run with no mapped call** passes the gate, and says so: `verified: 0`.

### 2.5 What the model sees

After each mapped call the wrapper appends one line to the tool's result:

```
[levyrail] VERIFIED notion.create_page (verification 3f2c…). Receipt: <owner page URL>
[levyrail] MISMATCH notion.create_page: title differs at the source. Do not report this as done.
```

- **The wording is fixed in the core**, one template per verdict, so every framework says the same.
- **`VERIFIED` names the verification.** Every other verdict ends with "Do not report this as done."
- **The line holds no customer content:** only the type, the verdict, ADR-032's `code` in words,
  and the id.

### 2.6 Examples and the quickstart

Each package has one runnable example. It makes a Notion page with the framework's own tool, then
the wrapper verifies it. The example runs against the Levyrail mock and the fake provider in CI,
with no real key, and against production with the developer's own key and connector. Must-have 8's
quickstart links these examples.

## 3. Hard rules

- **Rule 2:** the key comes from configuration; the tenant comes from the key on the server. No
  tool argument or model output can name an org, a client, an agent or an account outside the map.
- **Rule 5:** §2.3. No tool is run again, and the only calls the wrapper makes are verifications.
- **Rule 6:** the gate passes only on `VERIFIED`, which ADR-032 gives only on a stored read.
  `PENDING`, `NOT_FOUND`, `MISMATCH` and `UNVERIFIABLE` never pass, and neither does a missing
  verdict.
- **Rule 10:** each README says what the gate checks and what it does not: it checks that mapped
  writes landed at the source, not that the agent's whole task was right.
- **Rule 16:** the tests run two orgs' keys side by side.

## 4. Tests

The core is tested once, in each language, against a recorded fake of ADR-032's route. Each
framework package then runs the same cases through its hooks.

1. A mapped call that the fake marks `VERIFIED`: one `POST`, the line of §2.5, and the gate passes
   with the id.
2. `MISMATCH`, `NOT_FOUND`, `PENDING` and `UNVERIFIABLE`: the gate does not pass under `required`.
   The model gets the message. After `maxGateRounds` the run ends with `LevyrailGateError`.
3. `gate: "report"` ends the run and returns the gate's result. `gate: "off"` skips it.
4. A `202`: the wrapper reads with `GET` until `done`. A read that never ends counts as
   `UNVERIFIABLE` after 60 seconds.
5. A verify call that fails on the network: it is retried with the same `Idempotency-Key`, and the
   tool runs exactly once (counted by the fake tool).
6. A tool that threw: no `POST`, and the gate counts it as not verified.
7. `unmapped: "block"`: an unmapped tool is refused before it runs, and a listed read-only tool runs.
8. Two orgs' keys in two runs at once: each `POST` carries its own key. No run's verdict appears in
   the other's gate.
9. `since` is `before`'s time minus 2 seconds, with three fraction digits, UTC.
10. `external.source` matches the package. `external.action_id` is the framework's tool-call id.
11. The model's line holds no tool argument or result content (a canary title never appears).
12. No package sends an org, client or agent id in any request.

## 5. Plan (rule 11, each PR stands alone, after ADR-032 is accepted and its contract merged)

1. **C3:** the TS core `createVerifyAfter` in `@levyrail/sdk`, with tests 1–12 against the fake,
   and the SDK's `verify()` and `getVerification()` from ADR-032 §5 if not already merged.
2. **C3:** the Python core `levyrail.verify_after`, the same tests.
3. **C3:** `@levyrail/claude-agent-sdk` and `@levyrail/openai-agents`, one PR each.
4. **C3:** `@levyrail/ai-sdk` and `@levyrail/langchain`, one PR each.
5. **C3 or the named owner:** the three Python packages, one PR each.
6. **C6:** the quickstart page links the examples (must-have 8).

## 6. Rejected

- **Verifying every tool, mapped or not.** The wrapper cannot know which tool writes, or what the
  claim is. A guessed type would give guessed verdicts.
- **A wrapper that also proposes first** (`POST /v1/actions` before the tool). That is the existing
  delegated mode, which needs an approval path and a token. It stays available through the SDKs.
  These wrappers are for "bring your own control plane".
- **Letting the gate rewrite the agent's answer.** A rewritten answer would be Levyrail's words,
  presented as the agent's.
- **Retrying the tool after `MISMATCH`.** That is a mutating resend whose outcome is unknown
  (rule 5).

## 7. Consequences

- Four frameworks behave the same, because only the hook wiring differs.
- A developer must write the map. That is the price of a verdict that means something. The
  examples cover the common Notion, Slack and WordPress tools.

## 8. Needs maintainer decision

1. **The gate's default:** `required` (proposed), or `report`, which never stops a run.
2. **Python's packaging:** extras of the one `levyrail` package (proposed), or separate PyPI
   packages.
3. **Who builds the Python packages:** C3, or the owner the coordinator names (7886360251 says
   "C3/C11").
