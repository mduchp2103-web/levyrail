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
  ["192.88.99.0", 24, "ipv4"], // the old 6to4 relays
  ["168.63.129.16", 32, "ipv4"], // Azure's platform address, answered inside its networks only
  ["198.18.0.0", 15, "ipv4"],
  ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"],
  ["224.0.0.0", 3, "ipv4"], // multicast and 240/4
  ["::", 128, "ipv6"],
  ["64:ff9b::", 96, "ipv6"],
  ["fec0::", 10, "ipv6"], // deprecated site-local, still internal scope
  ["2001:2::", 48, "ipv6"], // benchmarking
  ["2001:10::", 28, "ipv6"], // ORCHID: hashes, never routed
  ["2001:20::", 28, "ipv6"], // ORCHIDv2
  ["2001:db8::", 32, "ipv6"],
  ["ff00::", 8, "ipv6"],
]);
/** Global unicast: the only IPv6 space that can be public (default deny, C4-ADDR delta n2). */
const GLOBAL_V6 = ranges([["2000::", 3, "ipv6"]]);

/**
 * Cloud instance-metadata endpoints (AWS/GCP/Azure 169.254.169.254, AWS ECS 169.254.170.2, AWS
 * IPv6 fd00:ec2::254, Alibaba 100.100.100.200). ADR-001c §4: always refused, development hosts
 * included, before any other rule.
 */
const METADATA = new Set(["169.254.169.254", "169.254.170.2", "fd00:ec2::254", "100.100.100.200"]);

/**
 * The eight 16-bit groups of an IPv6 address (a trailing dotted IPv4 part allowed), or null. An
 * address with a zone id (`%…`) is not parsed: it is never classified (C4-ADDR review S1).
 */
function hextets(address: string): number[] | null {
  if (isIP(address) !== 6 || address.includes("%")) return null;
  let text = address;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [b0, b1, b2, b3] = dotted.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted.index)}${((b0 << 8) | b1).toString(16)}:${((b2 << 8) | b3).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length;
  if (zeros < 0) return null;
  const groups = [...left, ...Array<string>(zeros).fill("0"), ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((x) => x >= 0 && x <= 0xffff) ? groups : null;
}

/** One spelling per IPv6 address (the eight groups in hex), so equal addresses compare equal. */
const spelled = (groups: number[]) => groups.map((x) => x.toString(16)).join(":");
const METADATA_V6 = new Set(
  [...METADATA].flatMap((a) => {
    const g = hextets(a);
    return g === null ? [] : [spelled(g)];
  }),
);

const v4 = (hi: number, lo: number) =>
  `${String(hi >> 8)}.${String(hi & 255)}.${String(lo >> 8)}.${String(lo & 255)}`;

/**
 * The IPv4 address an IPv6 address carries, and whether it is only a way of writing that IPv4
 * address (mapped ::ffff:0:0/96, SIIT ::ffff:0:0:0/96) or a translation form (IPv4-compatible
 * ::/96, 6to4 2002::/16, NAT64 64:ff9b::/96 and 64:ff9b:1::/48, Teredo 2001::/32, whose client
 * address is inverted). C4-ADDR (#1358). Null for every other address. For 64:ff9b:1::/48 the IPv4
 * address is read at the /96 position only: the whole /48 is reserved, so other positions are
 * refused anyway, but their metadata address is not named.
 */
function embeddedIPv4(address: string): { v4: string; mapped: boolean } | null {
  const g = hextets(address);
  if (g === null) return null;
  const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = g;
  const zero = (xs: (number | undefined)[]) => xs.every((x) => x === 0);
  if (zero([g0, g1, g2, g3, g4]) && g5 === 0xffff) return { v4: v4(g6, g7), mapped: true };
  if (zero([g0, g1, g2, g3]) && g4 === 0xffff && g5 === 0) return { v4: v4(g6, g7), mapped: true };
  if (zero([g0, g1, g2, g3, g4, g5]) && !(g6 === 0 && g7 <= 1))
    return { v4: v4(g6, g7), mapped: false };
  if (g0 === 0x2002) return { v4: v4(g1 ?? 0, g2 ?? 0), mapped: false };
  if (g0 === 0x64 && g1 === 0xff9b && (zero([g2, g3, g4, g5]) || g2 === 1))
    return { v4: v4(g6, g7), mapped: false };
  if (g0 === 0x2001 && g1 === 0) return { v4: v4(g6 ^ 0xffff, g7 ^ 0xffff), mapped: false };
  return null;
}

/**
 * True for a cloud metadata address, however its IPv6 text is written (a zone id is ignored) and in
 * any IPv6 form that carries one (64:ff9b:1::/48 at /96 only, see `embeddedIPv4`). Checked before any allowance.
 */
export function isMetadataAddress(address: string): boolean {
  const bare = address.split("%")[0] ?? "";
  const embedded = embeddedIPv4(bare);
  if (embedded !== null) return METADATA.has(embedded.v4);
  const g = hextets(bare);
  return g === null ? METADATA.has(bare) : METADATA_V6.has(spelled(g));
}

/**
 * Classifies a resolved address. A mapped or SIIT IPv6 address is judged as its IPv4 address; every
 * other IPv6 form that carries an IPv4 address is "reserved", whatever that address is.
 */
export function classifyAddress(address: string): AddressClass {
  if (address.includes("%")) return "reserved";
  const embedded = embeddedIPv4(address);
  if (embedded !== null && !embedded.mapped) return "reserved";
  const a = embedded?.v4 ?? address;
  const family = isIP(a);
  if (family === 0) return "reserved";
  const type = family === 4 ? "ipv4" : "ipv6";
  if (LINK_LOCAL.check(a, type)) return "link_local";
  if (LOOPBACK.check(a, type)) return "loopback";
  if (PRIVATE.check(a, type)) return "private";
  if (RESERVED.check(a, type)) return "reserved";
  if (type === "ipv6" && !GLOBAL_V6.check(a, type)) return "reserved";
  return "public";
}
