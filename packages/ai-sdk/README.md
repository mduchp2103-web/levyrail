# @levyrail/ai-sdk

Levyrail's verify-after (ADR-033) for the [AI SDK](https://ai-sdk.dev/) (`ai`, by Vercel): after each
tool you map, Levyrail reads the source with your org's read-only connector and answers a verdict,
and the run does not end as done without a verified write.

Levyrail is not affiliated with Vercel. Tested in CI with `ai` 7.1.20 and its mock model. The package
itself does not depend on `ai`, but it needs a version whose results have `responseMessages` and
`stoppedBy`: without `stoppedBy`, a run that waits for an approval would look ended.

Not on npm yet: until its first release is approved, build and pack it from this repository together
with [`@levyrail/sdk`](../sdk-ts/README.md), which it needs, then install both files in your project. From the repository root, with Node.js 24 and pnpm 10:

```sh
pnpm install
for p in sdk-ts ai-sdk; do
  (cd packages/$p && pnpm build && pnpm pack --pack-destination <absolute folder outside the repository>)
done
```

Then, in your project, which must use ES modules (`"type": "module"` in its `package.json`):

```sh
npm install <that folder>/levyrail-sdk-*.tgz <that folder>/levyrail-ai-sdk-*.tgz
```

```ts
import { generateText, isStepCount, tool, type ModelMessage } from "ai";
import { z } from "zod";
import { levyrailTools } from "@levyrail/ai-sdk";

const levyrail = levyrailTools({
  apiKey: process.env.LEVYRAIL_API_KEY!, // from your configuration, never from the model
  tools: {
    createNotionPage: {
      type: "notion.create_page",
      expected: (args) => ({ parent: (args as any).parent, title: (args as any).title }),
      // `result` is what your execute returned
      objectId: (_args, result) => (result as any).id,
    },
  },
});

const tools = levyrail.wrap({
  createNotionPage: tool({
    description: "Create a Notion page",
    inputSchema: z.object({ parent: z.object({ page_id: z.string() }), title: z.string() }),
    execute: ({ parent, title }) => notion.pages.create({ parent, title }),
  }),
  webSearch,
});

const { result, gate, messages } = await levyrail.runWithGate(
  (messages: ModelMessage[]) => generateText({ model, tools, messages, stopWhen: isStepCount(20) }),
  "Write the launch notes page",
);
if (gate === null) {
  // not done: the run waits for an approval or for a client-side tool (see Limits)
}
```

[`examples/`](examples/) has this as one script. It runs with no account, against the contract mock and
a fake Notion, or with your own agent key and connector.

## What it does

- **`levyrail.wrap(tools)` wraps each mapped tool.** It records the call, runs your `execute` once and
  sends one verification. The model then gets the tool's result and one more line, such as
  `[levyrail] VERIFIED notion.create_page (verification 3f2c…).` Your own code and your UI get the
  tool's output as it was. A tool that throws is not verified (`tool_failed`), and neither is one of the
  SDK's MCP client that returns `isError: true`.
- **How the line is added:** through the tool's `toModelOutput`. Yours is kept, and the line comes
  after what it returns. A result that would go to the model as JSON goes as the same JSON in a text,
  then the line.
- **A tool that streams its output** (an `execute` that yields) is verified once, on its last value.
- **Refusals** (`unmapped: "block"`, or the same call again while it is not verified) do not run the
  tool. `execute` throws `LevyrailRefusal`, and the SDK gives the model its reason as the tool's
  error.
- **`runWithGate` is the outer loop.** The SDK cannot continue a run from its end, so while a
  `required` gate does not pass, your function runs again with the history and the gate's message as
  a user turn. After `maxGateRounds` (default 2) it throws `LevyrailGateError`. `report` returns the
  gate's result; `off` has no gate. Any error of the SDK is the SDK's, as it was; if you then call
  `runWithGate` again with the messages you had, the SDK may run a tool that has run already. `messages` is the
  whole history, every round included. A `ToolLoopAgent` works the same way:
  `(messages: ModelMessage[]) => agent.generate({ messages })`.

## Limits

- **What the gate checks:** that the writes you mapped landed at the source as your map describes
  them. It does not check that the agent did the whole task, or did it well.
- **Only VERIFIED is a pass.** Every other verdict, and every call that got no verdict, is shown to
  the model as not confirmed, and is never a reason to call the tool again.
- **Set `stopWhen`.** `generateText` stops after one step by default. A run ended by a stop condition
  is not run again: if its gate does not pass, you get `LevyrailGateError` at once.
- **Not under Levyrail, even with `unmapped: "block"`:** tools the provider runs (web search, code
  execution, a hosted MCP tool), and client-side tools with no `execute`. Leave them off a run where
  every write must be verified. Mapping one is an error. So is a local tool caller
  (`experimental_toolCaller`) that is mapped, or that `"block"` would refuse: the SDK swaps its
  `execute`, so it could not be guarded. Under `"block"`, name it in `readOnly` to allow it: the tools it
  calls are still guarded.
- **A refused tool's input hooks still run** (`onInputStart`, `onInputAvailable`): the SDK calls them
  before `execute`.
- **Wrap every tool set.** Levyrail sees only the tools `wrap` returned. A tool added elsewhere, or
  the unwrapped original, runs unverified and is not on the ledger.
- **`gate: null`:** a run that stops for an approval or a client-side tool has not ended. Add the
  approval response or the tool result to `messages`, and call `runWithGate` again with them. A
  write of that run may have failed already: `levyrail.run.calls` shows each one's outcome.
- **Streaming:** with `streamText` the model's last text can reach the user before the gate.
  `runWithGate` refuses a stream. When the stream has ended, call `await levyrail.finish()`, which
  throws `LevyrailGateError` if the gate does not pass. Where "never shown as done" matters, show the
  text only after it.
- **A later request:** the line is added only in the run that made the call. When a UI sends the
  history again with a new handle, those earlier results go to the model without it.
- **Tools called by another tool** (the SDK's experimental tool callers) are verified and count in
  the gate, but the model may not see their line.
- **The repeat guard compares exact arguments.** A model that changes one argument (a title's case)
  gets past it.
- **One handle is one run.** Make a new one, and wrap your tools again, for each run. Once a run has
  ended, `wrap`, `runWithGate` and `finish` throw: its writes must not count for the next one. The run options
  (`runId`, `apiKey`, `context`) are read when you make it. `context` is not copied: give each handle
  its own object, and do not change it during the run.
- **Nothing is guessed from a tool's name:** only the tools you map are verified.
