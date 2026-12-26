// The switch of the public roots (ADR-035 §6.1; coordinator 8088722714): off by default; any value but `off`
// or `on` stops the start-up; without the dependency the four routes are not there; main.ts hands the reader
// over only when the switch is on; and the list's query never selects the token (a `.tst` file's does).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { publicAnchorsQuery } from "../src/db-public-anchors.js";
import { publicAnchorsEnabled } from "../src/public-anchors-config.js";
import { ConnectConfigError } from "../src/routes/connect-providers.js";

describe("LEVYRAIL_PUBLIC_ANCHORS", () => {
  it("is off when unset and when `off`, on only for `on`", () => {
    expect(publicAnchorsEnabled({})).toBe(false);
    expect(publicAnchorsEnabled({ LEVYRAIL_PUBLIC_ANCHORS: "off" })).toBe(false);
    expect(publicAnchorsEnabled({ LEVYRAIL_PUBLIC_ANCHORS: "on" })).toBe(true);
  });

  it("stops the start-up on any other value, naming the variable and never the value", () => {
    for (const value of ["ON", "true", "1", "", " on", "enabled"]) {
      let error: unknown;
      try {
        publicAnchorsEnabled({ LEVYRAIL_PUBLIC_ANCHORS: value });
      } catch (e) {
        error = e;
      }
      expect(error, JSON.stringify(value)).toBeInstanceOf(ConnectConfigError);
      expect((error as Error).message).toContain("LEVYRAIL_PUBLIC_ANCHORS");
      expect((error as Error).message).not.toContain(`"${value}"`);
    }
  });
});

describe("the routes", () => {
  const paths = ["/public/anchors", "/public/anchors/:period"] as const;
  const has = (app: ReturnType<typeof createApp>) =>
    paths.map((p) => app.routes.some((r) => r.method === "GET" && r.path === p));

  it("are not registered without the reader (the switch off) and answer 404", async () => {
    const app = createApp({ db: {} as never });
    expect(has(app)).toEqual([false, false]);
    for (const p of [
      "/public/anchors",
      "/public/anchors/2026-12-24",
      "/public/anchors/2026-12-24.root",
    ])
      expect((await app.request(p)).status).toBe(404);
  });

  it("are registered with it (the switch on)", () => {
    const app = createApp({ db: {} as never, publicAnchors: { days: () => Promise.resolve([]) } });
    expect(app.routes.some((r) => r.method === "GET" && r.path === "/public/anchors")).toBe(true);
    expect(
      app.routes.some((r) => r.method === "GET" && r.path === "/public/anchors/:period.tst"),
    ).toBe(true);
  });

  it("are given by main.ts only when the switch is on", () => {
    const main = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../src/main.ts"),
      "utf8",
    );
    expect(main).toMatch(
      /\.\.\.\(publicAnchors \? \{ publicAnchors: dbPublicAnchors\(db\) \} : \{\}\)/,
    );
    expect(main.match(/publicAnchors:/g)).toHaveLength(1);
    expect(main).toContain("publicAnchorsEnabled(env)");
  });
});

describe("the reader's query", () => {
  const text = (withToken: boolean) =>
    new PgDialect().sqlToQuery(publicAnchorsQuery("2026-12-24", 25, withToken));

  it("does not select the token for the list, the day's JSON or `.root`, and selects it for `.tst`", () => {
    const list = text(false);
    expect(list.sql).toContain("null::bytea as token");
    expect(list.sql).not.toMatch(/stamp,\s*token\s+from/);
    expect(text(true).sql).not.toContain("null::bytea");
    expect(text(true).sql).toMatch(/stamp,\s*token\s+from public_anchor_periods/);
    // the parameters are the date and the limit, nothing else
    expect(list.params).toEqual(["2026-12-24", 25]);
  });
});
