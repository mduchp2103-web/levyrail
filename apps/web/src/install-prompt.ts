/**
 * The text of "Copy the install prompt" (docs/debut/install-spec.md §3.1). A person pastes it into
 * the agent they already use; the agent adds the Levyrail remote MCP to its own user-level
 * configuration, then has Levyrail check one page it makes, or, with nothing connected, proposes one
 * `custom.hello` action. Plain text, no markup: nothing in it is
 * hidden from the person who reads it before pasting. The key goes into exactly one line.
 */

/** The tools of the first check. The server offers them when its API serves verifications. */
export const VERIFY_TOOLS = ["verify", "get_verification"] as const;

/** The tools of the proposal (`packages/mcp-server` has more). There is no approval tool: a person approves. */
export const INSTALL_TOOLS = ["propose_action", "check_budget", "get_receipt"] as const;

const MCP_PATH = "/mcp";
const CONNECTIONS_PATH = "/connections";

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
  const connections = new URL(CONNECTIONS_PATH, dashboard).href;
  const receipt = new URL("/v/ID", dashboard).href;
  return [
    "Levyrail checks at the source that what an AI agent wrote is really there, and gives a receipt.",
    "It can also hold an agent's action until a policy allows it or a person approves it.",
    "",
    "Please set up Levyrail for me and run one check. Do exactly this and nothing else.",
    "",
    "1. Add a remote MCP server named levyrail to YOUR OWN user-level MCP configuration:",
    `   URL: ${endpoint}`,
    `   Header: Authorization: Bearer ${key}`,
    `   Tools it gives you: ${[...VERIFY_TOOLS, ...INSTALL_TOOLS].join(", ")}.`,
    "   Use exactly this URL. Do not install any other package. Run no command that is not listed here.",
    "",
    "2. Keep the key only in the user-level MCP configuration of this tool. Never put it in a project",
    "   file (not .mcp.json, not .cursor/mcp.json, not .env, not a shell profile).",
    "   Never print, log or echo the key, and never put it in a command line.",
    "",
    "3. The first check, with no policy and no approval. You need three things: the tool verify, a tool",
    `   of yours that makes Notion pages, and Notion connected on my Connections page: ${connections}`,
    "   Ask me whether Notion is connected and under which page to make a test page, one that Levyrail's Notion",
    "   connection can read, and wait for my answer.",
    '   Make one page there with the title "Levyrail test". Then call verify once with:',
    "   - type notion.create_page, and the id of the new page as object_id",
    '   - expected {"parent":{"page_id":"the id of my page"},"title":"Levyrail test"}, the id in lower',
    "     case with hyphens",
    "   - since: the time one minute before you made the page",
    "   Tell me the verdict. Only VERIFIED means the page is there as asked. If it is still reading, ask",
    "   get_verification a little later. Whatever it says, do not make the page again.",
    `   Then give me the link to my receipt, with the verification's id in place of ID: ${receipt}`,
    "   Stop here.",
    "",
    "4. Only if you could not do step 3, try a proposal instead.",
    '   Call propose_action once with type custom.hello and the payload message "Hello from my agent".',
    "   It names no target and cannot change anything.",
    `   Tell me to open this link myself and approve the action: ${dashboard}`,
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
