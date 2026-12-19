// The switch of the Mailchimp connect (spec §6.6g): off by default; any value but `off` or `on` stops
// the start-up; without the dependency the route is not there; and main.ts never sets the read's
// network (a development port, a private host), so production keeps the defaults.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { mailchimpConnectEnabled } from "../src/mailchimp-connect-config.js";
import { ConnectConfigError } from "../src/routes/connect-providers.js";

describe("LEVYRAIL_MAILCHIMP_CONNECT", () => {
  it("is off when unset and when `off`, on only for `on`", () => {
    expect(mailchimpConnectEnabled({})).toBe(false);
    expect(mailchimpConnectEnabled({ LEVYRAIL_MAILCHIMP_CONNECT: "off" })).toBe(false);
    expect(mailchimpConnectEnabled({ LEVYRAIL_MAILCHIMP_CONNECT: "on" })).toBe(true);
  });

  it("stops the start-up on any other value, naming the variable and never the value", () => {
    for (const value of ["ON", "true", "1", "", " on", "enabled"]) {
      let error: unknown;
      try {
        mailchimpConnectEnabled({ LEVYRAIL_MAILCHIMP_CONNECT: value });
      } catch (e) {
        error = e;
      }
      expect(error, JSON.stringify(value)).toBeInstanceOf(ConnectConfigError);
      expect((error as Error).message).toContain("LEVYRAIL_MAILCHIMP_CONNECT");
      expect((error as Error).message).not.toContain(`"${value}"`);
    }
  });
});

describe("the route", () => {
  const has = (app: ReturnType<typeof createApp>) =>
    app.routes.some((r) => r.method === "POST" && r.path === "/v1/connectors/mailchimp/connect");

  it("is not registered without the dependency (the switch off)", () => {
    expect(has(createApp({ db: {} as never, session: { sessionSecret: "s".repeat(32) } }))).toBe(
      false,
    );
  });

  it("is registered with it (the switch on)", () => {
    const app = createApp({
      db: {} as never,
      session: { sessionSecret: "s".repeat(32) },
      mailchimpConnect: {},
    });
    expect(has(app)).toBe(true);
  });

  it("is given by main.ts with no network of its own", () => {
    const main = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../src/main.ts"),
      "utf8",
    );
    expect(main).toMatch(
      /signIn === null \|\| !mailchimpConnect \? \{\} : \{ mailchimpConnect: \{\} \}/,
    );
    expect(main.match(/mailchimpConnect:/g)).toHaveLength(1);
  });
});
