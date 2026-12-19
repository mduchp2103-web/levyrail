// The switch of the Mailchimp connect (spec docs/api-spec-v1.md §6.6g, docs/connectors/mailchimp.md
// §5): `off` by default. It is turned on by hand only after the runbook's connect with a real key on
// a test account is recorded; until then the route is not registered (404). Any other value stops the
// start-up, naming the variable and never the value.
import { ConnectConfigError } from "../routes/connect-providers.js";

export function mailchimpConnectEnabled(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const value = env.LEVYRAIL_MAILCHIMP_CONNECT ?? "off";
  if (value === "off") return false;
  if (value === "on") return true;
  throw new ConnectConfigError("LEVYRAIL_MAILCHIMP_CONNECT must be off or on");
}
