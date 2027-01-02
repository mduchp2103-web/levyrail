// `listAll` reads at most `maxPages` pages (1000 by default). Past them it throws and never ends
// quietly: a caller that got no error has the whole list. The same rule as the Python SDK.
// Two-tenant data: N/A (fake server).
import { describe, expect, it } from "vitest";
import { LevyrailError, createClient } from "../src/index.js";

/** A server whose list has `count` pages of one action each, or never ends; `cursor` names the next page. */
function server(count: number, cursor = (page: number) => `c${String(page)}`) {
  let asked = 0;
  const client = createClient({
    apiKey: "lr_test_abcd1234_" + "A".repeat(43),
    baseUrl: "https://api.example.test",
    fetch: () => {
      asked++;
      // ends a loop that has no limit of its own
      if (asked > 1100) return Promise.reject(new Error("too many pages"));
      const body = {
        data: [{ action_id: String(asked) }],
        next_cursor: asked < count ? cursor(asked) : null,
      };
      return Promise.resolve(
        new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }),
      );
    },
  });
  return { client, asked: () => asked };
}
async function read(list: AsyncIterable<{ action_id: string }>) {
  const got: string[] = [];
  try {
    for await (const a of list) got.push(a.action_id);
  } catch (error) {
    return { got, error };
  }
  return { got };
}
const ids = (count: number) => Array.from({ length: count }, (_, i) => String(i + 1));

describe("listAll and its limit of pages", () => {
  it.each([
    ["the default", undefined, 1000],
    ["an option with no value", {}, 1000],
    ["a given limit", { maxPages: 3 }, 3],
  ])("%s: a longer list throws after the data of every page read", async (_n, options, limit) => {
    const s = server(Infinity);
    const { got, error } = await read(s.client.actions.listAll({}, options));
    expect(got).toEqual(ids(limit));
    expect(s.asked()).toBe(limit); // nothing is asked past the limit
    expect(error).toBeInstanceOf(LevyrailError);
    const e = error as LevyrailError;
    const title = `listAll stopped at its limit, maxPages=${String(limit)}, and the list is not complete.`;
    const remediation = "Pass a larger maxPages to read more.";
    expect(e).toMatchObject({
      code: "page_limit_reached",
      status: 200,
      retryable: false,
      outcomeUnknown: false,
      attempts: 1,
      title,
      remediation,
    });
    // it says that it stopped, where, that there is more, and what to do; an uncaught error prints `stack`
    expect(e.message).toBe(`page_limit_reached: ${title} ${remediation}`);
    expect(e.stack).toContain(e.message);
  });

  it.each([
    [undefined, 1000],
    [{ maxPages: 1 }, 1],
  ])("%j: a list that ends on the last page allowed is complete", async (options, limit) => {
    const s = server(limit);
    expect(await read(s.client.actions.listAll({}, options))).toEqual({ got: ids(limit) });
    expect(s.asked()).toBe(limit);
  });

  it("a larger limit reads past the default", async () => {
    const list = server(1001).client.actions.listAll({}, { maxPages: 1001 });
    expect(await read(list)).toEqual({ got: ids(1001) });
  });

  it("a cursor repeated on the last page allowed is the server's fault", async () => {
    const list = server(Infinity, () => "same").client.actions.listAll({}, { maxPages: 2 });
    const { got, error } = await read(list);
    expect(got).toEqual(ids(2));
    expect(error).toMatchObject({ code: "invalid_response" });
  });

  it.each([0, -1, 2.5, NaN, Infinity, "5", null, true])(
    "%j is refused at the call, before any request",
    (bad) => {
      const s = server(1);
      // at the call: nothing is iterated here
      expect(() => s.client.actions.listAll({}, { maxPages: bad as number })).toThrow(
        new TypeError("maxPages must be a whole number, 1 or more"),
      );
      expect(s.asked()).toBe(0);
    },
  );
});
