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

  // C4-ADDR (#1358): every IPv6 form that carries an IPv4 address.
  it("no IPv6 form that embeds an IPv4 address is public, and a metadata address is found in each", () => {
    // Mapped and SIIT forms are judged as their IPv4 address, written dotted or in hex.
    expect(classifyAddress("::ffff:7f00:1")).toBe("loopback");
    expect(classifyAddress("::ffff:0:a00:1")).toBe("private");
    expect(classifyAddress("::ffff:0:127.0.0.1")).toBe("loopback");
    // The other forms are never public, whatever IPv4 address they carry.
    for (const a of [
      "2002:7f00:1::", // 6to4
      "2002:a9fe:a9fe::",
      "2002:5db8:d822::", // 6to4 of a public IPv4 address
      "::7f00:1", // IPv4-compatible
      "::127.0.0.1",
      "::93.184.216.34",
      "2001:0:4136:e378::", // Teredo
      "2001::ffff:ffff",
      "64:ff9b::7f00:1", // NAT64
      "64:ff9b:1::a00:1", // local-use NAT64
    ])
      expect(classifyAddress(a), a).toBe("reserved");
    for (const a of [
      "::ffff:a9fe:a9fe",
      "::ffff:0:169.254.169.254",
      "2002:a9fe:a9fe::",
      "::169.254.169.254",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b:1::a9fe:a9fe",
      "2001:0:4136:e378:8000:63bf:5601:5601", // Teredo: the client address is inverted
    ])
      expect(isMetadataAddress(a), a).toBe(true);
    // Unchanged: plain IPv6 addresses.
    expect(classifyAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe("public");
    expect(classifyAddress("::")).toBe("reserved");
    expect(classifyAddress("::1")).toBe("loopback");
    expect(isMetadataAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
    // The compat boundary: only :: and ::1 are not translation forms.
    expect(classifyAddress("::0.0.0.1")).toBe("loopback");
    expect(classifyAddress("::0.0.0.2")).toBe("reserved");
    // Local-use NAT64 is reserved whatever the prefix length that carries the IPv4 address.
    expect(classifyAddress("64:ff9b:1:a9fe:a9:fe00::")).toBe("reserved");
  });

  // C4-ADDR (#1358), review S1: an address with a zone id is never classified.
  it("an address with a zone id is reserved, and classifying it never throws", () => {
    for (const a of [
      "::ffff:127.0.0.1%1.2.3.4",
      "1:2:3:4:5:6:7:8%x::y",
      "::ffff:169.254.169.254%a",
      "::%eth0",
      "fe80::1%eth0",
    ])
      expect(classifyAddress(a), a).toBe("reserved");
  });

  // C4-ADDR (#1358), review S2: site-local is internal scope.
  it("a site-local address is reserved", () => {
    expect(classifyAddress("fec0::1")).toBe("reserved");
    expect(classifyAddress("feff:ffff::1")).toBe("reserved");
  });

  // C4-ADDR (#1358), review N1: a metadata address is found however its IPv6 text is written.
  it("a metadata IPv6 address is found in any spelling", () => {
    for (const a of [
      "fd00:ec2:0::254",
      "fd00:0ec2::254",
      "fd00:ec2:0:0:0:0:0:254",
      "FD00:EC2::0254",
      "fd00:ec2::254%eth0", // delta review n1: with a zone id
      "::ffff:169.254.169.254%a",
    ])
      expect(isMetadataAddress(a), a).toBe(true);
  });

  // C4-ADDR (#1358), delta review n2: default deny, only global unicast 2000::/3 can be public.
  it("an IPv6 address outside global unicast is never public", () => {
    for (const a of ["fe7f:ffff::1", "1::", "4000::1", "e000::1"])
      expect(classifyAddress(a), a).toBe("reserved");
    expect(classifyAddress("2606:4700:4700::1111")).toBe("public");
    expect(classifyAddress("3fff:ffff::1")).toBe("public");
    expect(classifyAddress("::ffff:8.8.8.8")).toBe("public");
  });

  it("cloud metadata addresses are named, in any letter case", () => {
    for (const a of ["169.254.169.254", "169.254.170.2", "FD00:EC2::254", "100.100.100.200"])
      expect(isMetadataAddress(a)).toBe(true);
    expect(isMetadataAddress("93.184.216.34")).toBe(false);
  });
});
