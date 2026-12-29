// Special-purpose ranges that no server on the open internet answers from (F13-4): never public, and
// their neighbours stay public.
import { describe, expect, it } from "vitest";
import { classifyAddress } from "../src/address.js";

describe("special-purpose addresses are reserved", () => {
  it.each([
    ["old 6to4 relays", ["192.88.99.0", "192.88.99.255"], ["192.88.98.255", "192.88.100.0"]],
    ["Azure's platform address", ["168.63.129.16"], ["168.63.129.15", "168.63.129.17"]],
    ["IPv6 benchmarking", ["2001:2::", "2001:2:0:ffff::1"], ["2001:2:1::"]],
    ["ORCHID", ["2001:10::", "2001:1f:ffff::1"], ["2001:f:ffff::1"]],
    ["ORCHIDv2", ["2001:20::", "2001:2f:ffff::1"], ["2001:30::"]],
  ])("%s", (_name, inside, outside) => {
    for (const a of inside) expect(classifyAddress(a), a).toBe("reserved");
    for (const a of outside) expect(classifyAddress(a), a).toBe("public");
  });

  it("also when written as a mapped IPv6 address", () => {
    expect(classifyAddress("::ffff:192.88.99.1")).toBe("reserved");
    expect(classifyAddress("::ffff:168.63.129.16")).toBe("reserved");
  });
});
