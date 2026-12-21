// `actions.undo` (spec §4.1b, ADR-020 §3.6; the route is `planned`): it sends a key like propose,
// refuses a person's `user:` key before anything is sent, and surfaces what the API answers today
// for a route that is not there yet (`404 not_found`) as the SDK's normal error, sent once.
import { describe, expect, it } from "vitest";
import { LevyrailError, createClient } from "../src/index.js";

const KEY = "lr_test_abcd1234_" + "A".repeat(43);
const ID = "01900000-0000-7000-8000-000000000000";

function setup(replies: Response[]) {
  const seen: { method: string; url: string; key: string | undefined; body: string | undefined }[] =
    [];
  const queue = [...replies];
  const client = createClient({
    apiKey: KEY,
    baseUrl: "https://api.example.test",
    newIdempotencyKey: () => "made-by-the-sdk",
    fetch: (url, init) => {
      const headers = init?.headers as Record<string, string>;
      seen.push({
        method: init?.method ?? "?",
        url: typeof url === "string" ? url.replace("https://api.example.test", "") : "?",
        key: headers["Idempotency-Key"],
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      const next = queue.shift();
      return next === undefined ? Promise.reject(new Error("no reply")) : Promise.resolve(next);
    },
  });
  return { client, seen };
}
const problem = (status: number, code: string) =>
  new Response(
    JSON.stringify({
      type: `https://levyrail.com/problems/${code}`,
      title: code,
      status,
      code,
      retryable: false,
    }),
    { status, headers: { "Content-Type": "application/problem+json" } },
  );

describe("actions.undo", () => {
  it("sends a key the SDK made, or the caller's, and the summary", async () => {
    const answer = new Response("{}", {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
    const again = new Response("{}", {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
    const { client, seen } = setup([answer, again]);
    await client.actions.undo(ID, { summary: "wrong price" });
    await client.actions.undo(ID, undefined, { idempotencyKey: "mine-1" });
    expect(seen).toEqual([
      {
        method: "POST",
        url: `/v1/actions/${ID}/undo`,
        key: '"made-by-the-sdk"',
        body: '{"summary":"wrong price"}',
      },
      { method: "POST", url: `/v1/actions/${ID}/undo`, key: '"mine-1"', body: undefined },
    ]);
  });

  it("refuses a key that starts with user: before anything is sent (ADR-020 §2.1)", async () => {
    const { client, seen } = setup([]);
    for (const bad of ["user:", "user:x"]) {
      const e = await client.actions.undo(ID, {}, { idempotencyKey: bad }).catch((x: unknown) => x);
      expect(e, bad).toBeInstanceOf(TypeError);
    }
    expect(seen).toEqual([]);
  });

  it("surfaces today's 404 of the planned route as the normal error, sent once", async () => {
    const { client, seen } = setup([problem(404, "not_found")]);
    const e = (await client.actions.undo(ID).catch((x: unknown) => x)) as LevyrailError;
    expect(e).toBeInstanceOf(LevyrailError);
    expect([e.status, e.code, e.retryable, e.attempts]).toEqual([404, "not_found", false, 1]);
    expect(seen).toHaveLength(1);
  });
});
