# @levyrail/claude-agent-sdk

Levyrail's verify-after (ADR-033) for the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk):
after each write tool you map, Levyrail reads the source with your org's read-only connector and
answers a verdict, and the run does not end as done without a verified write.

Levyrail is not affiliated with Anthropic. Tested with `@anthropic-ai/claude-agent-sdk` 0.3.358.

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";
import { levyrailHooks } from "@levyrail/claude-agent-sdk";

const levyrail = levyrailHooks({
  apiKey: process.env.LEVYRAIL_API_KEY, // from your configuration, never from the model
  tools: {
    mcp__notion__create_page: {
      type: "notion.create_page",
      expected: (args) => ({ parent: (args as any).parent, title: (args as any).title }),
      objectId: (_args, result) => (result as any).id,
    },
  },
});

for await (const message of query({ prompt, options: { hooks: levyrail.hooks } })) {
  // ...
}
const gate = await levyrail.finish(); // throws LevyrailGateError if the required gate did not pass
```

`finish()` is part of the contract: call it after the messages end. A turn limit can end the run
before the `Stop` hook runs; `finish()` runs the gate then.

## What each hook does

- **`PreToolUse`:** records the call. An unmapped tool under `unmapped: "block"`, or the same call
  again while it is not verified (the repeat guard), is denied before it runs.
- **`PostToolUse`:** one verification; the model gets one line, such as
  `[levyrail] VERIFIED notion.create_page (verification 3f2c…).`
- **`PostToolUseFailure`:** a tool that failed is not verified (`tool_failed`); nothing is sent.
- **`Stop`:** the completion gate. Under `gate: "required"` (the default) a stop that does not pass
  is blocked with the gate's message, once per gate round; after `maxGateRounds` (default 2) the
  stop goes through and `finish()` throws `LevyrailGateError`. `report` never blocks; `off` has no
  gate.

If you have hooks of your own, put both in the event's list: `[...levyrail.hooks.Stop, ...yours]`.

## Limits

- **Only VERIFIED is a pass.** Every other verdict, and every call that got no verdict, is shown to
  the model as not confirmed, and is never a reason to call the tool again.
- **Streaming:** the model's last text can reach the user before the `Stop` hook runs. Where "never
  shown as done" matters, show the text only after `finish()`.
- **The repeat guard compares exact arguments.** A model that changes one argument (a title's case)
  gets past it.
- **Tools that cannot be wrapped:** a tool your hooks never see (a hosted tool, or one run outside
  the SDK) is unmapped.
- **Subagents:** each subagent's calls are its own run (`subagentRuns`); they are verified, but do
  not count in the main run's gate.
- **A denied permission:** a call your permissions deny after `PreToolUse` stays recorded with no
  verdict, and the gate does not pass on it.
- **Nothing is guessed from a tool's name:** only the tools you map are verified.
