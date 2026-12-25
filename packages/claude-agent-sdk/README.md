# @levyrail/claude-agent-sdk

Levyrail's verify-after (ADR-033) for the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk):
after each write tool you map, Levyrail reads the source with your org's read-only connector and
answers a verdict, and the run does not end as done without a verified write.

Levyrail is not affiliated with Anthropic. The hooks' types are checked in CI against
`@anthropic-ai/claude-agent-sdk` 0.3.358; runs with the real SDK are checked by hand, with a fake
model. The package itself does not depend on the SDK.

Not on npm yet: until its first release is approved, build and pack it from this repository together
with [`@levyrail/sdk`](../sdk-ts/README.md), which it needs, then install both files in your project. From the repository root, with Node.js 24 and pnpm 10:

```sh
pnpm install
for p in sdk-ts claude-agent-sdk; do
  (cd packages/$p && pnpm build && pnpm pack --pack-destination <absolute folder outside the repository>)
done
```

Then, in your project, which must use ES modules (`"type": "module"` in its `package.json`):

```sh
npm install <that folder>/levyrail-sdk-*.tgz <that folder>/levyrail-claude-agent-sdk-*.tgz
```

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";
import { levyrailHooks } from "@levyrail/claude-agent-sdk";

const levyrail = levyrailHooks({
  apiKey: process.env.LEVYRAIL_API_KEY!, // from your configuration, never from the model
  tools: {
    mcp__notion__create_page: {
      type: "notion.create_page",
      expected: (args) => ({ parent: (args as any).parent, title: (args as any).title }),
      objectId: (_args, result) => readPageId(result), // below
    },
  },
});

for await (const message of query({ prompt, options: { hooks: levyrail.hooks } })) {
  // ...
}
const gate = await levyrail.finish(); // throws LevyrailGateError if the required gate did not pass
```

`result` is the hook's `tool_response`, which is **not** the tool's `CallToolResult`. For an MCP tool
it is the result's content array, or a JSON string when the tool returns `structuredContent`. For a
tool that answers `{"id": "…"}` as its text or its structured content:

```ts
function readPageId(result: unknown): string {
  const text = typeof result === "string" ? result : (result as { text: string }[])[0].text;
  return JSON.parse(text).id;
}
```

A map that throws gives `map_error`: the write is not sent, and the gate does not pass.

`finish()` is part of the contract: call it after the messages end. It runs the gate over every
call of the run, so a turn limit that ends the run before `Stop`, or a write after a passed stop,
cannot end it as done. One handle is one query: open a new one for the next.

## What each hook does

- **`PreToolUse`:** records the call. An unmapped tool under `unmapped: "block"`, or the same call
  again while it is not verified (the repeat guard), is denied before it runs.
- **`PostToolUse`:** one verification; the model gets one line, such as
  `[levyrail] VERIFIED notion.create_page (verification 3f2c…).`
- **`PostToolUseFailure`:** a tool that failed is not verified (`tool_failed`); nothing is sent.
- **`PermissionDenied`:** a call the SDK reports as denied never ran; it ends as `tool_failed`. The
  SDK does not report every denial (see Limits).
- **`Stop`:** the completion gate. Under `gate: "required"` (the default) a stop that does not pass
  is blocked with the gate's message, once per gate round; after `maxGateRounds` (default 2) the
  stop goes through and `finish()` throws `LevyrailGateError`. `report` never blocks; `off` has no
  gate.

If you have hooks of your own, put both in the event's list: `[...levyrail.hooks.Stop, ...yours]`.

## Limits

- **What the gate checks:** that the writes you mapped landed at the source as your map describes
  them. It does not check that the agent did the whole task, or did it well.
- **Only VERIFIED is a pass.** Every other verdict, and every call that got no verdict, is shown to
  the model as not confirmed, and is never a reason to call the tool again.
- **Streaming:** the model's last text can reach the user before the `Stop` hook runs. Where "never
  shown as done" matters, show the text only after `finish()`.
- **The repeat guard compares exact arguments.** A model that changes one argument (a title's case)
  gets past it.
- **Tools that cannot be wrapped:** a tool your hooks never see (a hosted tool, or one run outside
  the SDK) is unmapped.
- **Subagents:** each subagent's calls are its own run (`subagentRuns`); they are verified and the
  model is told the verdict, but no gate runs for them and they do not count in the main gate. Gate
  them yourself if a subagent's write must be verified (`run.gate()` on each).
- **A denied call** (by your permissions, or by another `PreToolUse` hook, since hooks run side by
  side) fails the gate, and the same call again is refused as a repeat. With 0.3.358 a denial by
  `canUseTool` or in `dontAsk` mode fires no `PermissionDenied` hook, so the call has no outcome and
  `finish()` lists it as `READING`, not as `tool_failed`.
- **`updatedInput`:** another hook that rewrites a tool's input is not seen; `expected` is built
  from the input the SDK reported.
- **A hook that fails:** with `unmapped: "block"`, a failing `PreToolUse` hook blocks the tool
  (`onFailure: "block"`, which needs a Claude Code version that supports it); otherwise the SDK goes
  on, and a mapped tool whose end is then seen counts as not confirmed. A long gate can outlast a
  hook's timeout; `finish()` still runs the gate.
- **Several user turns in one `query()`** (streaming input): `Stop` fires after each turn, and
  `maxGateRounds` counts for the whole handle. Once it is spent, a later turn's stop is not blocked,
  whatever that turn wrote; only `finish()` at the end throws. For a gate per turn, open one query
  and one handle per turn.
- **The run options** (`runId`, `apiKey`, `context`) are read once, when you make the handle.
  `context` is not copied: give each handle its own object, and do not change it during the run.
- **A resumed session** is a new handle with an empty ledger.
- **Nothing is guessed from a tool's name:** only the tools you map are verified.
