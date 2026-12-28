// The message of a failed node is one line that n8n shows and logs: the server's `code` is named in
// it only when it has the shape of one. A local server stands in for one that answers badly.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { mockKey } from "../../../tests/contract/mock/server.js";
import { runNode } from "./context.js";

let code = "";
const server = createServer((_req, res) => {
  res.writeHead(400, { "Content-Type": "application/problem+json" });
  res.end(JSON.stringify({ code, status: 400, retryable: false }));
});
beforeAll(() => new Promise<void>((done) => server.listen(0, "127.0.0.1", done)));
afterAll(() => new Promise((done) => server.close(done)));

const said = async (sent: string): Promise<string> => {
  code = sent;
  const { port } = server.address() as AddressInfo;
  return runNode({
    baseUrl: `http://127.0.0.1:${String(port)}`,
    apiKey: mockKey("agent", 1),
    items: [{ operation: "getBudget" }],
  }).then(
    () => "no error",
    (e: unknown) => (e as Error).message,
  );
};

it("names a code, and nothing else a server puts in its place", async () => {
  expect(await said("not_found")).toBe("Levyrail not_found (400), outcome_unknown: false");
  for (const bad of ["x\nINFO approved", "\u001b[31mx", "x".repeat(100_000)])
    expect(await said(bad)).toBe("Levyrail invalid_code (400), outcome_unknown: false");
});
