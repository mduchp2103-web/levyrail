// A tool of the AI SDK's MCP client reports its failure as a result (`isError: true`), not by
// throwing: that is `tool_failed` (ADR-033 §2.3, §4 case 9), so nothing is sent.
import { LevyrailGateError } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { handle, pageTool, port, setup, use, v } from "./helpers.js";

const content = [{ type: "text", text: "no such parent" }];
const turns = () => [[use("create_page", { title: "Canary 7781" }, "call_1")]];
/** The same result from a tool that returns it, and from one that yields it last. */
const bodies = (result: unknown): [string, () => unknown][] => [
  ["returned", () => result],
  [
    "yielded last",
    async function* () {
      yield await Promise.resolve("working");
      yield result;
    },
  ],
];

describe.each(bodies({ content, isError: true }))("a failed MCP result, %s", (_how, body) => {
  it("sends nothing, the model reads that the tool failed, and the gate does not pass", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    const lr = handle(p, { gate: "required", maxGateRounds: 0 });
    const { t, ran } = pageTool(body);
    const s = setup(lr, turns(), { create_page: t });
    const e = await lr.runWithGate(s.go, "make a page").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LevyrailGateError);
    expect(ran).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(lr.run.calls[0]?.outcome).toEqual({ state: "NOT_CHECKED", reason: "tool_failed" });
    // the tool's own words stay, and the line follows them
    expect(s.results(1)).toContain("no such parent");
    expect(s.results(1)).toContain("the tool failed, so there is nothing to check");
  });
});

it.each([
  ["a field of that name with no MCP content", { id: "p1", isError: true }],
  ["content that is not a list", { content: "text", isError: true }],
  ["isError that is not true", { content, isError: "yes" }],
  ["an MCP success", { content, isError: false }],
  ["an MCP success that leaves isError out", { content }],
])("%s is the tool's result, and is verified", async (_name, result) => {
  const { p, sent } = port([v("VERIFIED", 1)]);
  const lr = handle(p);
  const { t } = pageTool(() => result);
  const s = setup(lr, turns(), { create_page: t });
  const { gate } = await lr.runWithGate(s.go, "make a page");
  expect(gate?.passed).toBe(true);
  expect(sent).toHaveLength(1);
});
