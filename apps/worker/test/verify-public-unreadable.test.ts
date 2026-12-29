// Whatever the page parser throws, the public check ends `unknown` with its evidence, never as an
// exception and never as a pass (hard rule 6). The page itself holds both markers.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { checkPublicPage } from "../src/verify/index.js";
import { startHttpsSite, testLookup } from "./https-site.js";

vi.mock("parse5", () => ({
  parse: () => {
    throw new Error("the parser stopped");
  },
}));

let pages: Server;
let front: Awaited<ReturnType<typeof startHttpsSite>>;
beforeAll(async () => {
  pages = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end('<body class="postid-1"><h1>Hello</h1>');
  });
  await new Promise<void>((r) => pages.listen(0, "127.0.0.1", r));
  front = await startHttpsSite(
    `http://127.0.0.1:${String((pages.address() as AddressInfo).port)}`,
    {
      "a.example": "a",
      "b.example": "b",
    },
  );
});
afterAll(async () => {
  await front.close();
  await new Promise((r) => pages.close(r));
});

it.each(["a.example", "b.example"])("%s: a page that cannot be read is unknown", async (host) => {
  const r = await checkPublicPage(
    front.url(host, "/page"),
    { postId: "1", title: "Hello" },
    {
      allowedHosts: new Set([host]),
      devPrivateHosts: new Set([host]),
      ca: front.ca,
      lookup: testLookup,
      env: { LEVYRAIL_ENV: "development" },
    },
    () => new Date("2027-03-04T10:00:00Z"),
  );
  expect([r.check, r.result, r.addressClass]).toEqual(["public_url", "unknown", "dev_allowed"]);
  expect(r.evidence).toMatchObject({ error: "page_unreadable", http_status: 200, body_bytes: 37 });
  expect(r.evidence.markers).toBeUndefined();
  expect(JSON.stringify(r.evidence)).not.toContain("the parser stopped"); // a closed reason, never the text
});
