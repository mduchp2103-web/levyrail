// A 2xx that is a bare null, number, text, boolean or list is no answer to rely on: a read is refused, and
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
  it.each(["null", "5", '"VERIFIED"', "true", "[]", '[{"state":"done"}]'])(
    "%s is no answer",
    async (body) => {
      expect(await sent(read, new Response(body))).toMatchObject({ code, outcomeUnknown: false });
      expect(await sent(create, new Response(body, { status: 201 }))).toMatchObject({
        code,
        outcomeUnknown: true,
        idempotencyKey: "key-1",
      });
    },
  );

  it("a list that answers a create is unknown, keeps its key and is sent once", async () => {
    let calls = 0;
    const error = await createTransport({
      apiKey: "lr_test_abcd1234_" + "A".repeat(43),
      baseUrl: "https://api.example.test",
      newIdempotencyKey: () => "key-1",
      fetch: () => {
        calls += 1;
        return Promise.resolve(
          new Response('[{"authorization_status":"AUTHORIZED"}]', { status: 201 }),
        );
      },
    })
      .send(create)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code, outcomeUnknown: true, idempotencyKey: "key-1" });
    expect(calls).toBe(1);
  });

  it("an object and an empty 204 are answers", async () => {
    expect(await sent(create, new Response('{"a":1}'))).toEqual({ a: 1 });
    expect(await sent(create, new Response(null, { status: 204 }))).toBeUndefined();
  });
});
