# @levyrail/langchain

Levyrail's verify-after (ADR-033) for [LangChain](https://js.langchain.com/) and LangGraph: after each
tool you map, Levyrail reads the source with your org's read-only connector and answers a verdict,
and the run does not end as done without a verified write.

Levyrail is not affiliated with LangChain. Tested in CI with `@langchain/core` 1.5.7 and
`@langchain/langgraph` 1.8.2 and LangChain's fake chat model. `@langchain/core` is a peer
dependency (^1.5.7); LangGraph is not needed.

Not on npm yet: until its first release is approved, build and pack it from this repository together
with [`@levyrail/sdk`](../sdk-ts/README.md), which it needs, then install both files in your project. From the repository root, with Node.js 24 and pnpm 10:

```sh
pnpm install
for p in sdk-ts langchain; do
  (cd packages/$p && pnpm build && pnpm pack --pack-destination <absolute folder outside the repository>)
done
```

Then, in your project, which must use ES modules (`"type": "module"` in its `package.json`):

```sh
npm install <that folder>/levyrail-sdk-*.tgz <that folder>/levyrail-langchain-*.tgz
```

```ts
import type { BaseMessageLike } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { levyrailTools } from "@levyrail/langchain";

const levyrail = levyrailTools(
  {
    apiKey: process.env.LEVYRAIL_API_KEY!, // from your configuration, never from the model
    tools: {
      create_notion_page: {
        type: "notion.create_page",
        expected: (args) => ({ parent: (args as any).parent, title: (args as any).title }),
        // `result` is what your function returned
        objectId: (_args, result) => (result as any).id,
      },
    },
  },
  { runId: threadId },
);

const createNotionPage = tool(({ parent, title }) => notion.pages.create({ parent, title }), {
  name: "create_notion_page",
  description: "Create a Notion page",
  schema: z.object({ parent: z.object({ page_id: z.string() }), title: z.string() }),
});

// give the agent these, not the originals
const agent = makeAgent(model, levyrail.wrap([createNotionPage, webSearch]));

const { result, gate, messages } = await levyrail.runWithGate(
  (messages: BaseMessageLike[]) => agent.invoke({ messages }),
  "Write the launch notes page",
);
if (gate === null) {
  // not done: the run is paused (see Pauses)
}
```

[`examples/`](examples/) has this as one script. It runs with no account, against the contract mock and
a fake Notion, or with your own agent key and connector.

## What it does

- **`levyrail.wrap(tools)` returns a copy of each mapped tool**, with its class, name and schema. The
  copy records the call, runs your tool once and sends one verification. Your own tool is not changed.
- **The line.** The model gets the tool's result and one more line, such as
  `[levyrail] VERIFIED notion.create_page (verification 3f2c…).` For a `ToolCall` it is added to the
  content of the `ToolMessage`; `artifact` and the rest stay as they were. Called with plain
  arguments, a tool that returns a text gets the line after it.
- **What the map reads:** `args` are the arguments as the model gave them, before your schema fills in
  defaults. `result` is what your function returned, not the text of the message; with
  `responseFormat: "content_and_artifact"` it is the `[content, artifact]` pair, and for an async
  generator the value it returns.
- **A tool that failed is not verified** (`tool_failed`): it threw, its input did not match the schema,
  or it returned a `ToolMessage` with `status: "error"` or an MCP result with `isError: true`.
- **Refusals** (`unmapped: "block"`, or the same call again while it is not verified) do not run the
  tool or any of its code. For a `ToolCall` the model gets the reason in a `ToolMessage` with
  `status: "error"`; a call with plain arguments gets it as a text.
- **`runWithGate` is the outer loop.** Your function runs the agent and returns the whole history, or a
  state with `messages`. While a `required` gate does not pass, it runs again with the history and the
  gate's message as a user turn. After `maxGateRounds` (default 2) it throws `LevyrailGateError`. If
  LangGraph's recursion limit ends the run while the gate does not pass, you get one
  `LevyrailGateError` with LangGraph's error as its `cause`; any other error is as it was. `report`
  returns the gate's result; `off` has no gate.

## The gate inside a LangGraph graph

Put the gate before the end. It sends the run back to the agent with the gate's message, or throws
`LevyrailGateError` when no round is left. Build the graph for each run, with that run's handle.

```ts
const tools = levyrail.wrap([createNotionPage]);
const graph = new StateGraph(MessagesAnnotation)
  .addNode("agent", callModel)
  .addNode("tools", new ToolNode(tools))
  .addNode("gate", levyrail.gateNode)
  .addEdge(START, "agent")
  .addConditionalEdges("agent", toolsCondition, { tools: "tools", [END]: "gate" })
  .addEdge("tools", "agent")
  .addConditionalEdges("gate", levyrail.gateEdge("agent"), ["agent", END])
  .compile();
```

The node writes to `messages`. For a state with another key, write your own node with
`levyrail.run.gate()`. The recursion limit can still end such a graph before its gate: catch LangGraph's
error and call `levyrail.finish()`, or run the graph through `runWithGate` too.

## Limits

- **What the gate checks:** that the writes you mapped landed at the source as your map describes
  them. It does not check that the agent did the whole task, or did it well.
- **Only VERIFIED is a pass.** Every other verdict, and every call that got no verdict, is shown to
  the model as not confirmed, and is never a reason to call the tool again.
- **Give the agent only the copies.** The original tool, and a direct call of a tool's `func`, run
  unverified and are not on the ledger.
- **Tools that the provider runs** (web search, a hosted MCP tool) and plain tool definitions cannot be
  verified or refused. `wrap` throws for one that you mapped, and under `unmapped: "block"` for one
  that is not in `readOnly`. Tools you never give to `wrap` are not seen. A runnable made a tool with
  `asTool` cannot be mapped: use `tool()`.
- **No room for the line:** a tool that returns a LangGraph `Command`, or an object to a call with plain
  arguments, comes back as it is. The call is verified and counts in the gate, but the model does not
  see the verdict. Callback handlers and traces see the tool's output without the line.
- **Pauses.** `gate: null` means that the run has not ended: an interrupt, a breakpoint, or a tool call
  with no answer. Keep the same handle and call `runWithGate` again, with
  `new Command({ resume: ... })` if your runner takes one:
  `(input) => graph.invoke(Array.isArray(input) ? { messages: input } : input, config)`. A tool that
  calls `interrupt()` runs again from its start when it resumes, so write only after the last interrupt:
  a write before one happens twice and shows as one entry.
  LangGraph also runs again the other tool calls of the same node: one that is not verified is
  refused, but one that is `VERIFIED` would write again.
- **A paused call that never resumes keeps the gate failing.** Only the same call (tool, id and
  arguments) takes the paused one's place. If you cancel it, or edit its arguments before you resume,
  the run cannot pass: finish it as not done and start a new handle.
- **A tool that is aborted** (a signal, a timeout) counts as failed, but its write may still land.
- **Streaming:** the model's last text can reach the user before the gate. `runWithGate` refuses a
  stream. When the stream has ended, call `await levyrail.finish()`, which throws `LevyrailGateError`
  if the gate does not pass; a graph with the gate node ends its stream with that error. Where "never
  shown as done" matters, show the text only after it.
  A stream that stopped at an interrupt has not ended: resume it first, then call `finish()` once.
- **The repeat guard compares exact arguments.** A model that changes one argument (a title's case)
  gets past it.
- **One handle is one run.** Make a new one, and wrap your tools again, for each run. Once a run has
  ended, `wrap`, `runWithGate`, `finish` and the gate node throw: its writes must not count for the next
  one. Its wrapped tools still run if something calls them. The ledger is in
  memory: a run that resumes in another process starts with an empty one. The run options (`runId`,
  `apiKey`, `context`) are read when you make it. `context` is not copied: give each handle its own
  object, and do not change it during the run.
- **Nothing is guessed from a tool's name:** only the tools you map are verified.

To ask for a decision before the write instead, see the propose-first template for LangChain in
[`templates/langchain`](../../templates/langchain).
