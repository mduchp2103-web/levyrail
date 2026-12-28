// A 2xx that is a bare null, number, text or boolean is no answer to rely on: a read is refused, and
// a write is unknown (hard rule 5). The same rule as the Python SDK.
import { describe, expect, it } from "vitest";
import { type Call, createTransport } from "../src/transport.js";

const read: Call = { method: "GET", path: "/v1/usage" };
const create: Call = { method: "POST", path: "/v1/actions", body: { a: 1 }, creates: true };
const sent = (call: Call, res: Response): Promise<unknown> =>
  createTransport({
    apiKey: "lr_test_abcd1234_" + "A".repeat(43),
    baseUrl: "https://api.example.test",
    newIdempotencyKey: () => "key-1",
    fetch: () => Promise.resolve(res),
  })
    .send(call)
    .catch((e: unknown) => e);
const code = "invalid_response";

describe("a 2xx and what it holds", () => {
  it.each(["null", "5", '"VERIFIED"', "true"])("%s is no answer", async (body) => {
    expect(await sent(read, new Response(body))).toMatchObject({ code, outcomeUnknown: false });
    expect(await sent(create, new Response(body, { status: 201 }))).toMatchObject({
      code,
      outcomeUnknown: true,
      idempotencyKey: "key-1",
    });
  });

  it("an object, a list and an empty 204 are answers", async () => {
    expect(await sent(create, new Response('{"a":1}'))).toEqual({ a: 1 });
    expect(await sent(create, new Response("[1]"))).toEqual([1]);
    expect(await sent(create, new Response(null, { status: 204 }))).toBeUndefined();
  });
});
