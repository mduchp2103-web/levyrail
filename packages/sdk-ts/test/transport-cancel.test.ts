// An answer over the limit is dropped unread. If its body fails while it is dropped (the connection
// broke), nothing may be left unhandled: that would stop the caller's process.
import { expect, it } from "vitest";
import { createClient } from "../src/index.js";

const ID = "01900000-0000-7000-8000-000000000000";

it("a body that fails while it is dropped leaves no unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const note = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", note);
  try {
    const client = createClient({
      apiKey: "lr_test_abcd1234_" + "A".repeat(43),
      baseUrl: "https://api.example.test",
      maxRetries: 0,
      fetch: () =>
        Promise.resolve(
          new Response(
            new ReadableStream({ cancel: () => Promise.reject(new Error("connection lost")) }),
            { headers: { "Content-Type": "application/json", "Content-Length": "999999999" } },
          ),
        ),
    });
    await expect(client.actions.get(ID)).rejects.toMatchObject({ code: "invalid_response" });
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", note);
  }
});
