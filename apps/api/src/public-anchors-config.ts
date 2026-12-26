// The switch of the public roots (ADR-035 §6.1; coordinator 8088722714): `off` by default. The four
// `GET /public/anchors*` routes are mounted only when it is `on`, so a deployment that holds days
// (test-network days on staging, or a first day before the debut) answers 404 until it is turned on by
// hand. The page behind `VITE_PUBLIC_ANCHORS` is the web build's own switch. Any other value stops the
// start-up, naming the variable and never the value.
import { ConnectConfigError } from "./routes/connect-providers.js";

export function publicAnchorsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env.LEVYRAIL_PUBLIC_ANCHORS ?? "off";
  if (value === "off") return false;
  if (value === "on") return true;
  throw new ConnectConfigError("LEVYRAIL_PUBLIC_ANCHORS must be off or on");
}
