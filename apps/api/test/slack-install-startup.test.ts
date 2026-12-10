// The Slack install routes (api-spec §4.15) need sign-in settings, the Slack app pair and the
// connector key. With the pair set but one of the others missing they are absent; the start-up
// says so in one fixed line (C4 nit 1 of the #1154 review), never with a value of a variable.
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/main.js";
import { slackInstallOffNotice } from "../src/routes/slack-install-provider.js";

const CLIENT = { clientId: "1234567890.0987654321", clientSecret: "slack-secret-never-shown-42" };

describe("slackInstallOffNotice", () => {
  it("nothing to say without the Slack pair, or with everything the routes need", () => {
    expect(slackInstallOffNotice({ client: null, signIn: false, connectorKey: false })).toBeNull();
    expect(slackInstallOffNotice({ client: CLIENT, signIn: true, connectorKey: true })).toBeNull();
  });

  it("names what is missing in a fixed line: sign-in first, then the connector key", () => {
    expect(slackInstallOffNotice({ client: CLIENT, signIn: false, connectorKey: true })).toBe(
      "slack install off: sign-in is off",
    );
    expect(slackInstallOffNotice({ client: CLIENT, signIn: false, connectorKey: false })).toBe(
      "slack install off: sign-in is off",
    );
    expect(slackInstallOffNotice({ client: CLIENT, signIn: true, connectorKey: false })).toBe(
      "slack install off: no connector key",
    );
  });
});

describe("main() logs why the Slack install routes are off", () => {
  const env = {
    LEVYRAIL_ENV: "development",
    DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
    LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
    LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
    LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
    LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
    LEVYRAIL_SIGNUPS_ENABLED: "false",
    PORT: "0",
  };
  const signInOn = {
    LEVYRAIL_SIGNUPS_ENABLED: "true",
    LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
    LEVYRAIL_EMAIL_PROVIDER: "fake",
    LEVYRAIL_HUMAN_CHECK: "fake",
  };
  const slack = {
    LEVYRAIL_SLACK_CLIENT_ID: CLIENT.clientId,
    LEVYRAIL_SLACK_CLIENT_SECRET: CLIENT.clientSecret,
  };
  const KEY = Buffer.alloc(32, 0x3c).toString("base64");
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const lines = async (extra: Record<string, string>): Promise<string[]> => {
    const printed: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      printed.push(a.map(String).join(" "));
    });
    const api = await main({ ...env, ...extra });
    await api.close();
    return printed;
  };

  it("pair set, sign-in off: one fixed line, and no value of a variable", async () => {
    const printed = await lines({ ...slack, LEVYRAIL_CONNECTOR_SECRET_KEY: KEY });
    expect(printed).toEqual(["slack install off: sign-in is off"]);
    expect(printed.join("\n")).not.toContain(CLIENT.clientSecret);
    expect(printed.join("\n")).not.toContain(KEY);
  });

  it("pair set, sign-in on, no connector key: one fixed line", async () => {
    const printed = await lines({ ...slack, ...signInOn, LEVYRAIL_CONNECTOR_SECRET_KEY: "" });
    expect(printed).toEqual(["slack install off: no connector key"]);
  });

  it("nothing is printed with everything set, or without the pair", async () => {
    expect(await lines({ ...slack, ...signInOn, LEVYRAIL_CONNECTOR_SECRET_KEY: KEY })).toEqual([]);
    expect(await lines({ ...signInOn })).toEqual([]);
  });
});
