// F13-1 (audit round 2): a connection error of a pinned address is an error of the call. The site's
// host resolves to 3fff::1, in the documentation prefix of RFC 9637, so no packet leaves on any
// runner.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", () => ({
  lookup: () => Promise.resolve([{ address: "3fff::1", family: 6 }]),
}));

const { WordPressError, httpsPostEndpoint } = await import("../src/https.js");

let uncaught: unknown[];
const seen = (e: unknown) => uncaught.push(e);
beforeEach(() => {
  uncaught = [];
  process.on("uncaughtException", seen);
});
afterEach(() => {
  process.off("uncaughtException", seen);
});

it("a write to a site that cannot be reached at once fails as transport, and nothing escapes (F13-1)", async () => {
  const options = { allowedHosts: new Set(["site.example"]), developmentHosts: new Set<string>(), ca: undefined }; // prettier-ignore
  const outcome = await httpsPostEndpoint(
    new URL("https://site.example/wp-json/wp/v2/posts/1"),
    "Basic eDp5",
    options,
    "{}",
  ).then(
    () => "answered",
    (e: unknown) => (e instanceof WordPressError ? e.message : "other"),
  );
  // Long enough for the socket's `error` to be emitted, and for the process to see it if unhandled.
  await new Promise((r) => setTimeout(r, 200));
  expect([outcome, uncaught]).toEqual(["transport", []]);
});
