// The switch of VAT information (ADR-012 §6): `off` by default. Off, a proposal that carries `vat`
// is refused; on, its facts go into the snapshot and the receipt gets its block after settlement.
import { ConnectConfigError } from "./routes/connect-providers.js";

/** Another word stops the start-up, so that a typing error is never read as `off` or `on`. */
export function vatInfoEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env.LEVYRAIL_VAT_INFO ?? "off";
  if (value === "off") return false;
  if (value === "on") return true;
  throw new ConnectConfigError("LEVYRAIL_VAT_INFO must be off or on");
}
