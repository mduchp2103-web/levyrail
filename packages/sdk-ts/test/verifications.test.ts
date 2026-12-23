// ADR-032 §5 and ADR-033 §2.1: verify() and getVerification(), and the same two calls as the port
// the verify-after core takes. Both forms send the same method, path and key.
import { describe, expect, it } from "vitest";
import { createClient } from "../src/index.js";

const KEY = "lr_test_abcd1234_" + "A".repeat(43);
const ID = "01900000-0000-7000-8000-000000000000";

function setup() {
  const seen: string[] = [];
  const client = createClient({
    apiKey: KEY,
    baseUrl: "https://api.example.test",
    newIdempotencyKey: () => "made-by-sdk",
    fetch: (url, init) => {
      const key = (init?.headers as Record<string, string>)["Idempotency-Key"];
      seen.push(`${init?.method ?? "?"} ${typeof url === "string" ? url : "?"} ${key ?? "-"}`);
      return Promise.resolve(new Response("{}", { status: 201 }));
    },
  });
  return { client, seen };
}

describe("verify and getVerification", () => {
  it("send the same calls by either name, with a key only on the create", async () => {
    const { client, seen } = setup();
    await client.verify({} as never);
    await client.verifications.create({} as never, { idempotencyKey: "mine" });
    await client.getVerification(ID);
    await client.verifications.get(ID);
    expect(seen).toEqual([
      'POST https://api.example.test/v1/verifications "made-by-sdk"',
      'POST https://api.example.test/v1/verifications "mine"',
      `GET https://api.example.test/v1/verifications/${ID} -`,
      `GET https://api.example.test/v1/verifications/${ID} -`,
    ]);
  });
});
