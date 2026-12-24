# @levyrail/openai-agents

Levyrail's verify-after (ADR-033) for the [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/):
after each function tool you map, Levyrail reads the source with your org's read-only connector and
answers a verdict, and the run does not end as done without a verified write.

Levyrail is not affiliated with OpenAI. Tested with `@openai/agents` 0.25.0.

```ts
import { Agent, run, type AgentInputItem } from "@openai/agents";
import { levyrailAgents } from "@levyrail/openai-agents";

const levyrail = levyrailAgents({
  apiKey: process.env.LEVYRAIL_API_KEY, // from your configuration, never from the model
  tools: {
    create_notion_page: {
      type: "notion.create_page",
      expected: (args) => ({ parent: (args as any).parent, title: (args as any).title }),
      // `result` is what your tool's execute returned
      objectId: (_args, result) => (result as any).id,
    },
  },
});

const agent = new Agent({ name: "writer", tools: levyrail.wrap([createNotionPage]) });
const { result, gate } = await levyrail.runWithGate(
  (input) => run(agent, input as string | AgentInputItem[]),
  "Write the launch notes page",
);
```

## What it does

- **Each function tool is wrapped.** Its `invoke` records the call, runs the tool once, sends one
  verification, and adds one line to the result the model sees, such as
  `[levyrail] VERIFIED notion.create_page (verification 3f2c…).` A tool that throws is not verified
  (`tool_failed`), and its error goes on to the SDK as before.
- **Refusals:** an unmapped function tool under `unmapped: "block"`, or the same call again while it
  is not verified (the repeat guard), does not run; the model gets the reason as the tool's output.
- **`runWithGate` is the outer loop.** The SDK cannot continue a run from its end, so while a
  `required` gate does not pass, it runs again from the result's history with the gate's message as
  a user turn. After `maxGateRounds` (default 2) it throws `LevyrailGateError`. If the SDK's own
  limit (max turns) ends the run while the gate does not pass, you get one `LevyrailGateError`,
  with the SDK's error as its `cause`. `report` returns the gate's result; `off` has no gate.

## Limits

- **Only VERIFIED is a pass.** Every other verdict, and every call that got no verdict, is shown to
  the model as not confirmed, and is never a reason to call the tool again.
- **Hosted tools** (web search, file search, code interpreter, a hosted MCP tool) cannot be wrapped:
  they are unmapped, and `unmapped: "block"` cannot stop them.
- **A tool with an output schema** keeps its structured result: the model does not see the line.
  The verdict is on `levyrail.run` and counts in the gate.
- **Interruptions:** a run that stops for a tool approval is returned with `gate: null`. Resume it
  yourself, then call `runWithGate` again with the resumed state.
- **Streaming:** with `run(agent, input, { stream: true })` the model's last text can reach the user
  before the gate. Call `levyrail.finish()` when the stream ends; where "never shown as done"
  matters, show the text only after it.
- **The repeat guard compares exact arguments.** A model that changes one argument (a title's case)
  gets past it.
- **Handoffs and agents as tools:** every agent that gets the wrapped tools shares this handle's
  run. One handle is one run: open a new one for the next.
- **Nothing is guessed from a tool's name:** only the tools you map are verified.
