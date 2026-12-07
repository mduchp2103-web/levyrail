// Install spec §3.1 and §5 item 1 (docs/debut/install-spec.md): the text a person pastes into the agent
// they already use. These are checks that the TEXT says each thing; whether an agent obeys is not
// testable here, and the page says so.
import { describe, expect, it } from "vitest";
import { INSTALL_TOOLS, installPrompt, mcpEndpoint } from "../src/install-prompt.js";

const KEY = "lr_live_abcd1234_" + "k".repeat(43);
const text = installPrompt({
  endpoint: "https://mcp.example.com/mcp",
  key: KEY,
  dashboardUrl: "https://app.example.com/",
});

describe("the install prompt", () => {
  it("carries the exact URL and the three tool names, and pins them", () => {
    expect(text).toContain("https://mcp.example.com/mcp");
    for (const tool of ["propose_action", "check_budget", "get_receipt"])
      expect(text).toContain(tool);
    expect([...INSTALL_TOOLS]).toEqual(["propose_action", "check_budget", "get_receipt"]);
    expect(text).toMatch(/use exactly this URL/i);
    expect(text).toMatch(/do not install any other package/i);
    expect(text).toMatch(/run no command that is not listed here/i);
  });

  it("carries the key once, in the header line only", () => {
    expect(text.split(KEY)).toHaveLength(2);
    expect(text).toContain(`Authorization: Bearer ${KEY}`);
  });

  it("says where the key may live and that it is never printed", () => {
    expect(text).toMatch(/user-level MCP configuration/i);
    for (const where of [".mcp.json", ".cursor/mcp.json", ".env", "shell profile"])
      expect(text).toContain(where);
    expect(text).toMatch(/never print, log or echo the key/i);
  });

  it("sends one custom.hello proposal and has the person approve it themselves", () => {
    expect(text.match(/custom\.hello/g)).toHaveLength(1);
    expect(text).toContain(
      "open this link myself and approve the action: https://app.example.com/",
    );
    expect(text).toMatch(/do not open the link and do not click approve for me/i);
    expect(text).toMatch(/then read the receipt with get_receipt/i);
  });

  it("is plain text: no markup, nothing but printable ASCII and line breaks (no hidden characters)", () => {
    expect(text).not.toMatch(/[<>]/);
    for (const ch of text) {
      const code = ch.charCodeAt(0);
      expect(code === 10 || (code >= 32 && code <= 126), `U+${code.toString(16)}`).toBe(true);
    }
    expect(text).not.toMatch(/\[[^\]]*\]\([^)]*\)/); // no markdown link that shows one thing and goes elsewhere
  });

  it("refuses a URL or a key it cannot place literally", () => {
    for (const endpoint of ["http://mcp.example.com/mcp", "https://x.example.com/a b", ""])
      expect(() =>
        installPrompt({ endpoint, key: KEY, dashboardUrl: "https://a.example/" }),
      ).toThrow();
    expect(() =>
      installPrompt({
        endpoint: "https://m.example/mcp",
        key: "x y",
        dashboardUrl: "https://a.example/",
      }),
    ).toThrow();
    expect(() =>
      installPrompt({
        endpoint: "https://m.example/mcp",
        key: KEY,
        dashboardUrl: "javascript:alert(1)",
      }),
    ).toThrow();
  });
});

describe("the MCP endpoint of this build", () => {
  it("is the configured origin plus /mcp, https only, otherwise none", () => {
    expect(mcpEndpoint("https://mcp.example.com")).toBe("https://mcp.example.com/mcp");
    expect(mcpEndpoint("https://mcp.example.com/")).toBe("https://mcp.example.com/mcp");
    for (const bad of [
      undefined,
      "",
      "   ",
      "http://mcp.example.com",
      "mcp.example.com",
      "https://m.example.com/x",
      "https://u:p@m.example.com",
    ])
      expect(mcpEndpoint(bad)).toBeNull();
  });
});
