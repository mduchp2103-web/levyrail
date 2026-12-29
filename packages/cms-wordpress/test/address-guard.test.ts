// F13-2 (audit round 2): the WordPress client refuses every address the shared guard of
// bounded-http refuses (ADR-001c §3–§4), development hosts included for a metadata address. The
// site's host is resolved by a mocked lookup; a refused address ends `blocked_address` before any
// connection is made.
import { afterEach, expect, it, vi } from "vitest";

let answer: { address: string; family: number }[] = [];
vi.mock("node:dns/promises", () => ({ lookup: () => Promise.resolve(answer) }));

const { WordPressError, httpsPostEndpoint } = await import("../src/https.js");

afterEach(() => {
  answer = [];
});

const outcome = async (address: string, dev: boolean) => {
  answer = [{ address, family: address.includes(":") ? 6 : 4 }];
  const options = {
    allowedHosts: new Set(["site.example"]),
    developmentHosts: new Set<string>(dev ? ["site.example"] : []),
    ca: undefined,
  };
  return httpsPostEndpoint(
    new URL("https://site.example/wp-json/wp/v2/posts/1"),
    "Basic eDp5",
    options,
    "{}",
  ).then(
    () => "answered",
    (e: unknown) => (e instanceof WordPressError ? e.message : "other"),
  );
};

it.each([
  ["64:ff9b:1::a9fe:a9fe", "local-use NAT64 carrying the metadata address"],
  ["fec0::1", "site-local"],
  ["5f00::1", "not a global unicast assignment"],
  ["169.254.169.254", "metadata"],
])("%s (%s) is refused before any connection", async (address) => {
  expect(await outcome(address, false)).toBe("blocked_address");
});

it("a metadata address is refused for a development host too (ADR-001c §4)", async () => {
  expect(await outcome("fd00:ec2::254", true)).toBe("blocked_address");
  expect(await outcome("169.254.169.254", true)).toBe("blocked_address");
});
