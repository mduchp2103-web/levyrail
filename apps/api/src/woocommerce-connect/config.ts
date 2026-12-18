// The switch of the WooCommerce connect (spec docs/connectors/woocommerce.md §5, ADR-011c): `off` by
// default. It is turned on by hand only after the live-store run of docs/runbook/woocommerce.md §3 to §4
// is recorded; until then the three routes are not registered (404).
import { ConnectConfigError } from "../routes/connect-providers.js";

export function woocommerceConnectEnabled(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const value = env.LEVYRAIL_WOOCOMMERCE_CONNECT ?? "off";
  if (value === "off") return false;
  if (value === "on") return true;
  throw new ConnectConfigError("LEVYRAIL_WOOCOMMERCE_CONNECT must be off or on");
}
