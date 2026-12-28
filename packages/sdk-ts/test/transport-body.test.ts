// A body that JSON cannot carry is refused before anything is sent: `JSON.stringify` would write a
// number that is not finite as `null`, so another action than the caller's would be proposed, and an
// error thrown later than here reads as "the outcome is unknown".
import { describe, expect, it } from "vitest";
import { createSender } from "../src/send.js";

const setup = () => {
  const sent: unknown[] = [];
  const { send } = createSender({
    apiKey: `lr_test_abcd1234_${"A".repeat(43)}`,
    baseUrl: "https://api.example.test",
    fetch: (_url, init) => {
      sent.push(init?.body);
      return Promise.resolve(
        new Response("{}", { status: 201, headers: { "Content-Type": "application/json" } }),
      );
    },
  });
  const post = (body: unknown) =>
    send({ method: "POST", path: "/v1/actions", body, creates: true });
  return { post, sent };
};
const deep = (n: number): unknown => JSON.parse("[".repeat(n) + "]".repeat(n));

describe("a body that JSON cannot carry", () => {
  it.each([
    ["Infinity (1e400 in JSON text)", { payload: JSON.parse('{"text":1e400}') as unknown }],
    ["-Infinity in a list", { payload: { list: [1, [-Infinity]] } }],
    ["NaN", { payload: { n: Number.NaN } }],
    ["nesting past what can be written", { payload: { a: deep(200_000) } }],
  ])("%s is a TypeError, and nothing is sent", async (_name, body) => {
    const { post, sent } = setup();
    await expect(post(body)).rejects.toBeInstanceOf(TypeError);
    expect(sent).toEqual([]);
  });

  it("everything else is sent as `JSON.stringify` writes it", async () => {
    const { post, sent } = setup();
    const body = { a: [1.5, -0, 1e21, null, true, "\u2028"], left_out: undefined, b: deep(500) };
    await post(body);
    expect(sent).toEqual([JSON.stringify(body)]);
  });
});
