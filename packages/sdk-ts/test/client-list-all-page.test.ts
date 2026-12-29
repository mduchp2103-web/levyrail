// `listAll` against an answer that is no page: the server's mistake is an SDK error, never a crash
// in the caller's loop, made-up rows or the first page again. The same rule as the Python SDK.
import { describe, expect, it } from "vitest";
import { LevyrailError, createClient } from "../src/index.js";

const good = { data: [{ action_id: "a" }], next_cursor: "c1" };
async function all(...answers: unknown[]) {
  let n = 0;
  const client = createClient({
    apiKey: "lr_test_abcd1234_" + "A".repeat(43),
    baseUrl: "https://api.example.test",
    fetch: () =>
      Promise.resolve(
        new Response(JSON.stringify(answers[Math.min(n++, answers.length - 1)]), {
          headers: { "Content-Type": "application/json" },
        }),
      ),
  });
  const got: unknown[] = [];
  const end = await (async () => {
    for await (const row of client.actions.listAll()) if (got.push(row) > 5) return "too many";
    return "done";
  })().catch((e: unknown) => e);
  return { got, end, n };
}

describe("listAll and an answer that is no page", () => {
  it.each<[string, unknown]>([
    ["no data", { next_cursor: null }],
    ["data that is a text", { data: "abcdef", next_cursor: null }],
    ["data that is an object", { data: {}, next_cursor: null }],
    ["a cursor that is an object", { data: [{ action_id: "b" }], next_cursor: { c: 1 } }],
    ["a cursor that is a number", { data: [{ action_id: "b" }], next_cursor: 2 }],
    ["a list", [1]],
  ])("%s: invalid_response, after what the earlier page held", async (_name, bad) => {
    const { got, end, n } = await all(good, bad);
    expect(end).toBeInstanceOf(LevyrailError);
    expect(end).toMatchObject({ code: "invalid_response", status: 200 });
    expect([got, n]).toEqual([[{ action_id: "a" }], 2]);
  });

  it("a page with a null cursor, or none, is the last", async () => {
    for (const last of [{ data: [], next_cursor: null }, { data: [] }])
      expect(await all(good, last)).toEqual({ got: good.data, end: "done", n: 2 });
  });
});
