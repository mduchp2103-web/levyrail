import { z } from "zod";

const DnsLabel = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
/** Names that are not on the public internet, whatever their label. */
const LOCAL_TLDS: ReadonlySet<string> = new Set([
  "localhost",
  "local",
  "internal",
  "localdomain",
  "lan",
  "home",
  "corp",
  "intranet",
  "test",
  "invalid",
  "example",
]);
/** An IPv4 address that is not in a private, loopback, link-local, shared, documentation or reserved range. */
const isPublicIpv4 = (host: string): boolean => {
  const octets = host.split(".").map(Number);
  const [a = 0, b = 0, c = 0] = octets;
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
};
/**
 * The public host of the target (spec §6.6): a public IPv4 address in its one dotted-quad spelling,
 * or a name of at least two labels whose last label is not a number (a URL parser would read
 * `127.1`, `0x7f.0.0.1` or `2130706433` as an address) and not a local-only suffix. Anything else
 * is left out of the public receipt, never shown.
 */
export const isPublicHost = (host: string): boolean => {
  if (/^[0-9.]+$/.test(host))
    return (
      /^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$/.test(host) &&
      host.split(".").every((o) => Number(o) <= 255) &&
      isPublicIpv4(host)
    );
  const last = host.slice(host.lastIndexOf(".") + 1);
  return !/^(0x[0-9a-f]*|[0-9]+)$/.test(last) && !LOCAL_TLDS.has(last);
};
/** Exported so that the SDK's copy of the rule is tested against it (issue #1394). */
export const PublicHost = z
  .string()
  .max(253, { abort: true })
  .regex(new RegExp(`^${DnsLabel}(\\.${DnsLabel})+$`))
  .refine(isPublicHost, {
    message: "a public host: a public address or a name that resolves there",
  });
