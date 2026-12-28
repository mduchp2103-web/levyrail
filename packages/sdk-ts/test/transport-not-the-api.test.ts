// Hard rule 5: what a write is told by an answer that is not the API's own. A bare 408 or 499 comes
// from a gateway that may have handed the request on, so the write may be done. The same rule as
// the Python SDK.
import { describe, expect, it } from "vitest";
import { LevyrailError, createClient } from "../src/index.js";
import { type Call, createTransport } from "../src/transport.js";

const KEY = "lr_test_abcd1234_" + "A".repeat(43);
const ID = "01900000-0000-7000-8000-000000000000";
const read: Call = { method: "GET", path: "/v1/usage" };
const create: Call = { method: "POST", path: "/v1/actions", body: { a: 1 }, creates: true };
const put: Call = { method: "PUT", path: "/v1/actions/{id}/x", id: ID, body: {} };
/** Sends one call to a server with one answer; returns the error or the value, and the count. */
async function sent(call: Call, res: Response) {
  let n = 0;
  const t = createTransport({
    apiKey: KEY,
    baseUrl: "https://api.example.test",
    newIdempotencyKey: () => "key-1",
    fetch: () => {
      n++;
      return Promise.resolve(res.clone());
    },
  });
  const got: unknown = await t.send(call).catch((e: unknown) => e);
  return { got, n };
}
const BIG = "x".repeat(17 * 1024 * 1024);

describe("a write answered by something that is not the API", () => {
  for (const status of [408, 499])
    for (const [name, call] of [
      ["POST", create],
      ["PUT", put],
    ] as const)
      it(`a bare ${String(status)} to a ${name}: the outcome is unknown, and it is sent once`, async () => {
        for (const body of ["", "<html>timeout</html>", '{"code":"timeout"}', BIG]) {
          const { got, n } = await sent(call, new Response(body, { status }));
          expect(got).toBeInstanceOf(LevyrailError);
          expect(got).toMatchObject({ status, outcomeUnknown: true });
          expect(n).toBe(1);
        }
      });

  it("the client, which can send again, does not: one request, and the key is handed back", async () => {
    let n = 0;
    const client = createClient({
      apiKey: KEY,
      baseUrl: "https://api.example.test",
      newIdempotencyKey: () => "key-1",
      fetch: () => {
        n++;
        return Promise.resolve(new Response("", { status: 408 }));
      },
    });
    const e: unknown = await client.actions.propose({} as never).catch((x: unknown) => x);
    expect(e).toMatchObject({ status: 408, outcomeUnknown: true, idempotencyKey: "key-1" });
    expect(n).toBe(1);
  });

  it("a read, another bare 4xx and the API's own 408 stay as they were", async () => {
    const own = JSON.stringify({ code: "request_timeout", status: 408, retryable: false });
    const problem = { status: 408, headers: { "Content-Type": "application/problem+json" } };
    for (const [call, res] of [
      [read, new Response("", { status: 408 })],
      [create, new Response("", { status: 404 })],
      [create, new Response("", { status: 429 })],
      [create, new Response(own, problem)],
    ] as const)
      expect((await sent(call, res)).got).toMatchObject({ outcomeUnknown: false });
  });
});
