import { describe, expect, it } from "vitest";
import { classifyAddress, isMetadataAddress } from "../src/index.js";

// The reader's HTTPS behaviour is tested where it is used, against real servers
// (apps/worker/test/verify-*.test.ts, connector-read.pg.test.ts). These pin the pure part.
describe("address classes", () => {
  it("only a public address is public", () => {
    expect(classifyAddress("93.184.216.34")).toBe("public");
    expect(classifyAddress("127.0.0.1")).toBe("loopback");
    expect(classifyAddress("::1")).toBe("loopback");
    expect(classifyAddress("10.1.2.3")).toBe("private");
    expect(classifyAddress("192.168.0.1")).toBe("private");
    expect(classifyAddress("169.254.10.10")).toBe("link_local");
    expect(classifyAddress("not an address")).toBe("reserved");
  });

  it("an IPv4-mapped IPv6 address is judged as its IPv4 address", () => {
    expect(classifyAddress("::ffff:127.0.0.1")).toBe("loopback");
    expect(classifyAddress("::ffff:10.0.0.1")).toBe("private");
    expect(isMetadataAddress("::ffff:169.254.169.254")).toBe(true);
  });

  it("cloud metadata addresses are named, in any letter case", () => {
    for (const a of ["169.254.169.254", "169.254.170.2", "FD00:EC2::254", "100.100.100.200"])
      expect(isMetadataAddress(a)).toBe(true);
    expect(isMetadataAddress("93.184.216.34")).toBe(false);
  });
});
