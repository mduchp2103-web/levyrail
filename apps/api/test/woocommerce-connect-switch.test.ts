// The switch of the WooCommerce connect (spec docs/connectors/woocommerce.md §5): off by default; any
// value but `off` or `on` stops the start-up; without the dependency the three routes are not there.
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { woocommerceConnectEnabled } from "../src/woocommerce-connect/config.js";
import { ConnectConfigError } from "../src/routes/connect-providers.js";

describe("LEVYRAIL_WOOCOMMERCE_CONNECT", () => {
  it("is off when unset and when `off`, on only for `on`", () => {
    expect(woocommerceConnectEnabled({})).toBe(false);
    expect(woocommerceConnectEnabled({ LEVYRAIL_WOOCOMMERCE_CONNECT: "off" })).toBe(false);
    expect(woocommerceConnectEnabled({ LEVYRAIL_WOOCOMMERCE_CONNECT: "on" })).toBe(true);
  });

  it("stops the start-up on any other value, naming the variable and never the value", () => {
    for (const value of ["ON", "true", "1", "", " on", "enabled"]) {
      let error: unknown;
      try {
        woocommerceConnectEnabled({ LEVYRAIL_WOOCOMMERCE_CONNECT: value });
      } catch (e) {
        error = e;
      }
      expect(error, JSON.stringify(value)).toBeInstanceOf(ConnectConfigError);
      expect((error as Error).message).toContain("LEVYRAIL_WOOCOMMERCE_CONNECT");
      expect((error as Error).message).not.toContain(`"${value}"`);
    }
  });
});

describe("the three routes", () => {
  const paths = [
    ["POST", "/v1/connectors/woocommerce/start"],
    ["POST", "/v1/connectors/woocommerce/callback"],
    ["GET", "/v1/connectors/woocommerce/return"],
  ] as const;
  const routesOf = (app: ReturnType<typeof createApp>) =>
    new Set(app.routes.map((r) => `${r.method} ${r.path}`));

  it("are not registered without the dependency (the switch off)", () => {
    const app = createApp({ db: {} as never, session: { sessionSecret: "s".repeat(32) } });
    const routes = routesOf(app);
    for (const [m, p] of paths) expect(routes.has(`${m} ${p}`), `${m} ${p}`).toBe(false);
  });

  it("are registered with it (the switch on)", () => {
    const app = createApp({
      db: {} as never,
      session: { sessionSecret: "s".repeat(32) },
      woocommerceConnect: { store: {} as never, appOrigin: "https://app.example.test" },
    });
    const routes = routesOf(app);
    for (const [m, p] of paths) expect(routes.has(`${m} ${p}`), `${m} ${p}`).toBe(true);
  });
});
