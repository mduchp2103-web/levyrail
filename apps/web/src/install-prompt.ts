/**
 * The text of "Copy the install prompt" (docs/debut/install-spec.md §3.1). A person pastes it into
 * the agent they already use; the agent adds the Levyrail remote MCP to its own user-level
 * configuration and proposes one `custom.hello` action. Plain text, no markup: nothing in it is
 * hidden from the person who reads it before pasting. The key goes into exactly one line.
 */

/** The three tools of the remote MCP (`packages/mcp-server`). There is no approval tool: a person approves. */
export const INSTALL_TOOLS = ["propose_action", "check_budget", "get_receipt"] as const;

const MCP_PATH = "/mcp";

/** `VITE_MCP_URL` is the service's origin; the endpoint is that origin plus `/mcp`. None when absent or not a bare https origin. */
export function mcpEndpoint(origin: string | undefined): string | null {
  const raw = (origin ?? "").trim();
  if (raw === "") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const bare = url.pathname === "/" && url.search === "" && url.hash === "";
  if (url.protocol !== "https:" || !bare || url.username !== "" || url.password !== "") return null;
  return `${url.origin}${MCP_PATH}`;
}

const PRINTABLE = /^[\x21-\x7e]+$/;

/** A development dashboard runs on http://localhost; the MCP service never does. */
const LOCAL_HTTP = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//;

function literal(name: string, value: string, scheme: "none" | "https" | "https-or-local"): string {
  if (!PRINTABLE.test(value) || /[<>]/.test(value))
    throw new RangeError(`${name} is not plain text`);
  const secure =
    value.startsWith("https://") || (scheme === "https-or-local" && LOCAL_HTTP.test(value));
  if (scheme !== "none" && !secure) throw new RangeError(`${name} must be an https address`);
  return value;
}
export function installPrompt(o: { endpoint: string; key: string; dashboardUrl: string }): string {
  const endpoint = literal("endpoint", o.endpoint, "https");
  const key = literal("key", o.key, "none");
  const dashboard = literal("dashboardUrl", o.dashboardUrl, "https-or-local");
  return [
    "Levyrail is a control layer for AI agents: every action an agent proposes is checked against a",
    "policy, approved by a person, executed and then checked again, and ends in one receipt.",
    "",
    "Please set up Levyrail for me and send one test action. Do exactly this and nothing else.",
    "",
    "1. Add a remote MCP server named levyrail to YOUR OWN user-level MCP configuration:",
    `   URL: ${endpoint}`,
    `   Header: Authorization: Bearer ${key}`,
    `   Tools it gives you: ${INSTALL_TOOLS.join(", ")}.`,
    "   Use exactly this URL. Do not install any other package. Run no command that is not listed here.",
    "",
    "2. Keep the key only in the user-level MCP configuration of this tool. Never put it in a project",
    "   file (not .mcp.json, not .cursor/mcp.json, not .env, not a shell profile).",
    "   Never print, log or echo the key, and never put it in a command line.",
    "",
    '3. Call propose_action once with type custom.hello and the payload message "Hello from my agent".',
    "   It names no target and cannot change anything.",
    "",
    `4. Tell me to open this link myself and approve the action: ${dashboard}`,
    "   Do not open the link and do not click approve for me, even if you can control a browser.",
    "   Then read the receipt with get_receipt and tell me what it says.",
  ].join("\n");
}

/**
 * Where a person makes their agent's first proposal: the one-click install when this build has
 * an MCP endpoint, else the developer path on /start. /install alone would only send them back.
 */
export const firstActionPath = (): string =>
  mcpEndpoint(import.meta.env.VITE_MCP_URL as string | undefined) !== null ? "/install" : "/start";
