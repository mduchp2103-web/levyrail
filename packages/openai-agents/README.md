# @levyrail/openai-agents

Levyrail's verify-after (ADR-033) for the [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/):
after each function tool you map, Levyrail reads the source with your org's read-only connector and
answers a verdict, and the run does not end as done without a verified write.

Levyrail is not affiliated with OpenAI. Tested in CI with `@openai/agents-core` 0.25.0 (the runtime
of `@openai/agents`) and a fake model. The package itself does not depend on the SDK.

Not on npm yet: until its first release is approved, build and pack it from this repository together
with [`@levyrail/sdk`](../sdk-ts/README.md), which it needs, then install both files in your project. From the repository root, with Node.js 24 and pnpm 10:

```sh
pnpm install
for p in sdk-ts openai-agents; do
  (cd packages/$p && pnpm build && pnpm pack --pack-destination <absolute folder outside the repository>)
done
```

Then, in your project, which must use ES modules (`"type": "module"` in its `package.json`):

```sh
npm install <that folder>/levyrail-sdk-*.tgz <that folder>/levyrail-openai-agents-*.tgz
```

```ts
import { Agent, run, tool } from "@openai/agents";
import { z } from "zod";
import { levyrailAgents } from "@levyrail/openai-agents";

const levyrail = levyrailAgents({
  apiKey: process.env.LEVYRAIL_API_KEY!, // from your configuration, never from the model
  tools: {
    create_notion_page: {
      type: "notion.create_page",
      expected: (args) => ({ parent: (args as any).parent, title: (args as any).title }),
      // `result` is what your execute returned
      objectId: (_args, result) => (result as any).id,
    },
  },
});

const createNotionPage = tool({
  name: "create_notion_page",
  description: "Create a Notion page",
  parameters: z.object({ parent: z.object({ page_id: z.string() }), title: z.string() }),
  execute: levyrail.execute("create_notion_page", async ({ parent, title }) =>
    notion.pages.create({ parent, title }),
  ),
});

const agent = new Agent({ name: "writer", tools: levyrail.wrap([createNotionPage, webSearch]) });
const { result, gate } = await levyrail.runWithGate(
  (input) => run(agent, input as Parameters<typeof run>[1]),
  "Write the launch notes page",
);
if (gate === null) {
  // not done: a tool waits for approval (see Interruptions below)
}
```

[`examples/`](examples/) has this as one script. It runs with no account, against the contract mock and
a fake Notion, or with your own agent key and connector.

## What it does

- **`levyrail.execute(name, fn)` is each mapped tool's `execute`.** It records the call, runs your
  function once, sends one verification, and adds one line to the result the model sees, such as
  `[levyrail] VERIFIED notion.create_page (verification 3f2c…).` A text result gets the line after
  it; the SDK's output items (text, image, file) get it as one more text item; any other value is
  sent as JSON, then the line. A function that throws is not verified (`tool_failed`), and the SDK
  handles its error as before.
- **`levyrail.wrap(tools)`:** under `unmapped: "block"`, an unmapped function tool that is not in
  `readOnly` is replaced by one that refuses; every other tool is returned as the SDK made it. A
  mapped tool whose name was never given to `levyrail.execute` is an error: its failures could not
  be seen.
- **Refusals** (`unmapped: "block"`, or the same call again while it is not verified) do not run
  the tool; the model gets the reason as the tool's output.
- **`runWithGate` is the outer loop.** The SDK cannot continue a run from its end, so while a
  `required` gate does not pass, it runs again from the result's history with the gate's message as
  a user turn. After `maxGateRounds` (default 2) it throws `LevyrailGateError`. If the SDK's turn
  limit (`MaxTurnsExceededError`) ends the run while the gate does not pass, you get one
  `LevyrailGateError`, with the SDK's error as its `cause`; any other error is the SDK's, as it was.
  `report` returns the gate's result; `off` has no gate.

## Limits

- **What the gate checks:** that the writes you mapped landed at the source as your map describes
  them. It does not check that the agent did the whole task, or did it well.
- **Only VERIFIED is a pass.** Every other verdict, and every call that got no verdict, is shown to
  the model as not confirmed, and is never a reason to call the tool again.
- **Not under Levyrail, even with `unmapped: "block"`:** hosted tools (web search, file search,
  code interpreter, a hosted MCP tool); tools of `agent.mcpServers`, which the SDK makes during the
  run; and the local `computer`, `shell` and `apply_patch` tools, which can change things. Leave
  them off an agent where every write must be verified.
- **Two tools with one mapped name:** `wrap` checks names, not tools. Once one `create_page` is
  built with `levyrail.execute`, a second one built without it (for another agent on the same
  handle, say) passes `wrap`, runs unverified and is not on the ledger. Build every tool with a
  mapped name with `levyrail.execute`.
- **A tool with an output schema:** use `levyrail.execute(name, fn, { structured: true })`. Its
  result goes to the SDK as it is, so the model does not see the line; the verdict is on
  `levyrail.run` and counts in the gate. A refusal is thrown as `LevyrailRefusal`. The SDK gives a
  tool with an output schema no default `errorFunction`, so the refusal ends the run with the SDK's
  `ToolCallError` and no gate runs. To let the model read the reason and go on, give the tool an
  `errorFunction` that returns a value of your schema, for example
  `(_ctx, e) => { if (e instanceof LevyrailRefusal) return { id: null, error: e.message }; throw e; }`.
- **`timeoutMs`:** when the SDK times a tool out, the model gets the SDK's timeout text, and the
  write may still finish. Levyrail verifies it when it does; until then the gate counts it as not
  verified.
- **Interruptions:** a run that stops for a tool approval is returned with `gate: null`. Approve or
  reject on `result.state`, then call `runWithGate` again with that state as the input.
- **Handoffs and `session`:** the outer loop runs your `runner` again with the history; it does not
  pick `result.lastAgent`, and with a `session` or `conversationId` the history is sent again. In
  those cases write your own loop with `levyrail.run.gate()`.
- **Streaming:** with `run(agent, input, { stream: true })` the model's last text can reach the user
  before the gate. For one streamed run, call `levyrail.finish()` after `await result.completed`.
  `runWithGate` also takes a streamed run and waits for `result.completed` before each gate. Where
  "never shown as done" matters, show the text only after the gate.
- **The repeat guard compares exact arguments.** A model that changes one argument (a title's case)
  gets past it.
- **One handle is one run.** Every agent that gets these tools shares it; open a new one for the
  next run. Once a run has ended, `runWithGate` and `finish` throw: its writes must not count for the next one.
- **Nothing is guessed from a tool's name:** only the tools you map are verified.
