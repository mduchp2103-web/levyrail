import { BlockList, isIP } from "node:net";

export type AddressClass =
  "public" | "private" | "loopback" | "link_local" | "metadata" | "reserved";

const ranges = (pairs: [string, number, "ipv4" | "ipv6"][]) => {
  const list = new BlockList();
  for (const [net, prefix, type] of pairs) list.addSubnet(net, prefix, type);
  return list;
};
const LOOPBACK = ranges([
  ["127.0.0.0", 8, "ipv4"],
  ["::1", 128, "ipv6"],
]);
const PRIVATE = ranges([
  ["10.0.0.0", 8, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["fc00::", 7, "ipv6"],
]);
const LINK_LOCAL = ranges([
  ["169.254.0.0", 16, "ipv4"],
  ["fe80::", 10, "ipv6"],
]);
const RESERVED = ranges([
  ["0.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"], // shared address space
  ["192.0.0.0", 24, "ipv4"],
  ["192.0.2.0", 24, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"],
  ["224.0.0.0", 3, "ipv4"], // multicast and 240/4
  ["::", 128, "ipv6"],
  ["64:ff9b::", 96, "ipv6"],
  ["2001:db8::", 32, "ipv6"],
  ["ff00::", 8, "ipv6"],
]);

/**
 * Cloud instance-metadata endpoints (AWS/GCP/Azure 169.254.169.254, AWS ECS 169.254.170.2, AWS
 * IPv6 fd00:ec2::254, Alibaba 100.100.100.200). ADR-001c §4: always refused, development hosts
 * included, before any other rule.
 */
const METADATA = new Set(["169.254.169.254", "169.254.170.2", "fd00:ec2::254", "100.100.100.200"]);

/** True for a cloud metadata address (IPv4-mapped forms included). Checked before any allowance. */
export function isMetadataAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return METADATA.has((mapped?.[1] ?? address).toLowerCase());
}

/** Classifies a resolved address; IPv4-mapped IPv6 is judged as its IPv4 address. */
export function classifyAddress(address: string): AddressClass {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const a = mapped?.[1] ?? address;
  const family = isIP(a);
  if (family === 0) return "reserved";
  const type = family === 4 ? "ipv4" : "ipv6";
  if (LINK_LOCAL.check(a, type)) return "link_local";
  if (LOOPBACK.check(a, type)) return "loopback";
  if (PRIVATE.check(a, type)) return "private";
  if (RESERVED.check(a, type)) return "reserved";
  return "public";
}
