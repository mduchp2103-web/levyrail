// F16-25 (ADR-001c §3 to §4): a host that is an address is checked itself. The socket goes to the
// address in the link and asks no lookup for it, so what a lookup says about it must not count.
import { describe, expect, it, vi } from "vitest";
import { boundedGet } from "../src/index.js";

const get = (link: string, env: string, dev: string[] = []) => {
  const lookup = vi.fn(() => Promise.resolve([{ address: "93.184.216.34", family: 4 }]));
  const host = new URL(link).hostname.replace(/^\[|\]$/g, "");
  const read = boundedGet(
    link,
    {
      allowedHosts: new Set([host]),
      devPrivateHosts: new Set(dev),
      lookup,
      env: { LEVYRAIL_ENV: env },
      maxRedirects: 0,
      timeoutMs: 2_000,
    },
    "text/html",
  );
  return { read, lookup };
};

describe("a host that is an address (F16-25)", () => {
  it.each([
    ["https://127.0.0.1:1/", "loopback"],
    ["https://10.0.0.7:1/", "private"],
    ["https://2130706433:1/", "loopback written as one number"],
    ["https://169.254.169.254:1/", "metadata"],
    ["https://[::1]:1/", "loopback, IPv6"],
    ["https://[::ffff:127.0.0.1]:1/", "loopback mapped into IPv6"],
    ["https://[fd00:ec2::254]:1/", "metadata, IPv6"],
  ])("%s (%s) is refused, whatever the lookup says", async (link) => {
    const { read, lookup } = get(link, "production");
    expect(await read).toMatchObject({ kind: "error", error: "blocked_address" });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("the development exception still needs the address on its own list, and never covers metadata", async () => {
    expect(await get("https://127.0.0.1:1/", "development").read).toMatchObject({ error: "blocked_address" }); // prettier-ignore
    expect(await get("https://169.254.169.254:1/", "development", ["169.254.169.254"]).read).toMatchObject({ error: "blocked_address" }); // prettier-ignore
    const dev = await get("https://127.0.0.1:1/", "development", ["127.0.0.1"]).read;
    expect(dev).toMatchObject({ kind: "error", addressClass: "dev_allowed", classified: true });
    expect(dev).not.toMatchObject({ error: "blocked_address" });
  });
});
